#!/usr/bin/env python3
"""one-box wave4 slice K: socket-activated spike pool gate + reaper.

shape per tenant (see README.md):
  <tenant>.socket            public loopback port, systemd socket activation
  <tenant>-spike-proxy       systemd-socket-proxyd, socket-activated service;
                             Requires+BindsTo the backend, ExecStartPre waits
                             for the backend port so queued connections sit
                             in the socket backlog, never refused
  <tenant>.service           the real app on a shifted backend port, in
                             spike-pool.slice (MemoryMax=96M pool wall),
                             ExecStart wrapped by `admit` below, PartOf the
                             proxy so idle-stop propagates

admission (the concurrency gate): one heavy tenant (plan cap >= 48M)
resident at a time; any tenant admitted only if measured pool pss +
its cap fits the 96M pool. a tenant that cannot admit queues in its
wrapper (connection waits in the socket backlog) — that queueing is
the pool contract, not an error. lights may pass a queued heavy only
while the heavy has waited <60s or passing would not break its fit.

state is files under /run/spike-pool (admitted/, queue/), decisions
under an flock. no resident gate daemon: steady-state cost is the
reaper timer (1m) plus the socket units. admitted pids are pruned by
pid+starttime so a crashed backend never wedges the pool.

usage:
  spike_pool.py admit <tenant> --cap-mb N [--heavy] -- <cmd...>
  spike_pool.py release <tenant>
  spike_pool.py wait-port <port> [--timeout-s N]
  spike_pool.py reap [--config tenants.json] [--dry-run]
  spike_pool.py status [--config tenants.json]
"""
import argparse
import fcntl
import json
import os
import socket
import subprocess
import sys
import time
import urllib.request

STATE_DIR = os.environ.get("SPIKE_POOL_STATE", "/run/spike-pool")
POOL_MB = int(os.environ.get("SPIKE_POOL_MB", "96"))
HEAVY_AGING_S = 60


# ---------- state files ----------

def _dirs():
    for sub in ("", "admitted", "queue"):
        os.makedirs(os.path.join(STATE_DIR, sub), exist_ok=True)


def _read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return None


def _write_json(path, obj):
    tmp = path + ".tmp"
    with open(tmp, "w") as f:
        json.dump(obj, f)
    os.replace(tmp, path)


def _proc_starttime(pid):
    try:
        with open(f"/proc/{pid}/stat") as f:
            return int(f.read().rsplit(")", 1)[1].split()[19])
    except (OSError, IndexError, ValueError):
        return None


def _alive(entry):
    pid = entry.get("pid")
    if not pid:
        return False
    try:
        os.kill(pid, 0)
    except OSError:
        return False
    start = _proc_starttime(pid)
    return start is not None and start == entry.get("starttime")


def _entries(sub):
    out = {}
    d = os.path.join(STATE_DIR, sub)
    try:
        names = os.listdir(d)
    except OSError:
        return out
    for name in names:
        if name.endswith(".json"):
            entry = _read_json(os.path.join(d, name))
            if entry:
                out[name[:-5]] = entry
    return out


def _prune():
    for sub in ("admitted", "queue"):
        for tenant, entry in _entries(sub).items():
            if not _alive(entry):
                try:
                    os.unlink(os.path.join(STATE_DIR, sub, tenant + ".json"))
                except OSError:
                    pass


def pss_mb(pid):
    """proportional set size of one pid, mb. 0 if unreadable/gone."""
    try:
        with open(f"/proc/{pid}/smaps_rollup") as f:
            for line in f:
                if line.startswith("Pss:"):
                    return int(line.split()[1]) / 1024.0
    except OSError:
        pass
    return 0.0


def pool_pss_mb(admitted):
    return sum(pss_mb(e["pid"]) for e in admitted.values())


# ---------- admission decision (pure, tested) ----------

def can_admit(tenant, cap_mb, heavy, admitted, queue, pool_pss, now,
              pool_mb=POOL_MB):
    """admitted/queue: {tenant: {cap_mb, heavy, since}} (self excluded).
    returns (ok, reason)."""
    if heavy and any(e["heavy"] for e in admitted.values()):
        return False, "heavy resident"
    if pool_pss + cap_mb > pool_mb:
        return False, f"pool pss {pool_pss:.0f}+cap {cap_mb}>{pool_mb}"
    if not heavy:
        for q_tenant, q in queue.items():
            if q["heavy"] and now - q["since"] > HEAVY_AGING_S:
                if pool_pss + cap_mb + q["cap_mb"] > pool_mb:
                    return False, f"heavy {q_tenant} aged in queue"
    return True, "admit"


def admit(tenant, cap_mb, heavy, timeout_s):
    _dirs()
    me = {"pid": os.getpid(), "starttime": _proc_starttime(os.getpid()),
          "cap_mb": cap_mb, "heavy": heavy, "since": time.time()}
    _write_json(os.path.join(STATE_DIR, "queue", tenant + ".json"), me)
    deadline = time.time() + timeout_s
    lock_path = os.path.join(STATE_DIR, "admission.lock")
    while True:
        with open(lock_path, "w") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX)
            _prune()
            admitted = _entries("admitted")
            admitted.pop(tenant, None)
            queue = _entries("queue")
            queue.pop(tenant, None)
            ok, reason = can_admit(tenant, cap_mb, heavy, admitted, queue,
                                   pool_pss_mb(admitted), time.time())
            if ok:
                entry = dict(me, since=time.time(), queued_s=round(
                    time.time() - me["since"], 2))
                _write_json(os.path.join(
                    STATE_DIR, "admitted", tenant + ".json"), entry)
                try:
                    os.unlink(os.path.join(
                        STATE_DIR, "queue", tenant + ".json"))
                except OSError:
                    pass
                print(f"spike-pool: {tenant} admitted cap={cap_mb}M "
                      f"heavy={heavy} queued={entry['queued_s']}s",
                      flush=True)
                return entry
        if time.time() > deadline:
            try:
                os.unlink(os.path.join(STATE_DIR, "queue", tenant + ".json"))
            except OSError:
                pass
            print(f"spike-pool: {tenant} admission timeout "
                  f"({timeout_s}s): {reason}", flush=True)
            return None
        time.sleep(0.5)


def release(tenant):
    for sub in ("admitted", "queue"):
        try:
            os.unlink(os.path.join(STATE_DIR, sub, tenant + ".json"))
        except OSError:
            pass


# ---------- wait-port (proxy ExecStartPre) ----------

def wait_port(port, timeout_s):
    deadline = time.time() + timeout_s
    while time.time() < deadline:
        try:
            with socket.create_connection(("127.0.0.1", port), timeout=2):
                return True
        except OSError:
            time.sleep(0.2)
    return False


# ---------- reaper ----------

def _established_to(port):
    """count established tcp connections whose local port is `port`,
    from /proc/net/tcp{,6} (state 01). brief health polls are rarely
    sampled; held SSE/job connections are."""
    count = 0
    for path in ("/proc/net/tcp", "/proc/net/tcp6"):
        try:
            lines = open(path).read().splitlines()[1:]
        except OSError:
            continue
        for line in lines:
            parts = line.split()
            local, state = parts[1], parts[3]
            if state == "01" and int(local.rsplit(":", 1)[1], 16) == port:
                count += 1
    return count


def _cgroup_cpu_usec(unit):
    path = ("/sys/fs/cgroup/system.slice/spike-pool.slice/"
            f"{unit}.service/cpu.stat")
    try:
        for line in open(path):
            if line.startswith("usage_usec"):
                return int(line.split()[1])
    except OSError:
        pass
    return None


def _probe_busy(probe):
    if not probe or "busy_json_path" not in probe:
        return False
    try:
        with urllib.request.urlopen(probe["url"], timeout=3) as resp:
            obj = json.load(resp)
        for key in probe["busy_json_path"]:
            obj = obj[key]
        return float(obj) > probe.get("busy_gt", 0)
    except Exception:
        return False  # unreachable backend is not busy; conns/cpu decide


def _unit_active(unit):
    return subprocess.run(["systemctl", "is-active", "--quiet", unit],
                          check=False).returncode == 0


def reap(config, dry_run=False):
    _dirs()
    _prune()
    state_path = os.path.join(STATE_DIR, "reaper.json")
    state = _read_json(state_path) or {}
    now = time.time()
    idle_s = config.get("idle_s", 600)
    admitted = _entries("admitted")
    report = {"at": now, "pool_pss_mb": round(pool_pss_mb(admitted), 1),
              "admitted": sorted(admitted), "queue": sorted(_entries("queue")),
              "stopped": []}
    for tenant in config["tenants"]:
        name = tenant["name"]
        proxy = f"{name}-spike-proxy.service"
        if not _unit_active(proxy):
            state.pop(name, None)
            continue
        entry = admitted.get(name)
        cpu = _cgroup_cpu_usec(name)
        prev = state.get(name, {})
        cpu_delta_s = None
        if cpu is not None and prev.get("cpu_usec") is not None:
            cpu_delta_s = (cpu - prev["cpu_usec"]) / 1e6
        active = (
            _established_to(tenant["backend_port"]) > 0
            or _probe_busy(tenant.get("probe"))
            or (cpu_delta_s is not None and cpu_delta_s > 2)
            or (entry is not None and now - entry["since"] < idle_s)
            or entry is None  # still admitting/cold-starting
        )
        last_active = now if active else prev.get("last_active", now)
        state[name] = {"last_active": last_active, "cpu_usec": cpu}
        if not active and now - last_active >= idle_s:
            report["stopped"].append(name)
            print(f"spike-pool: {name} idle {now - last_active:.0f}s, "
                  f"stopping {proxy}", flush=True)
            if not dry_run:
                subprocess.run(["systemctl", "stop", proxy], check=False)
            state.pop(name, None)
    _write_json(state_path, state)
    _write_json(os.path.join(STATE_DIR, "pool.json"), report)
    return report


def status(config):
    _prune()
    admitted = _entries("admitted")
    return {"pool_mb": POOL_MB,
            "pool_pss_mb": round(pool_pss_mb(admitted), 1),
            "admitted": {k: {"cap_mb": v["cap_mb"], "heavy": v["heavy"],
                             "pid": v["pid"],
                             "pss_mb": round(pss_mb(v["pid"]), 1),
                             "resident_s": round(time.time() - v["since"])}
                         for k, v in admitted.items()},
            "queue": {k: {"cap_mb": v["cap_mb"], "heavy": v["heavy"],
                          "waiting_s": round(time.time() - v["since"])}
                      for k, v in _entries("queue").items()}}


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    exec_cmd = []
    if argv[:1] == ["admit"] and "--" in argv:
        cut = argv.index("--")
        exec_cmd, argv = argv[cut + 1:], argv[:cut]
    parser = argparse.ArgumentParser()
    sub = parser.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("admit")
    p.add_argument("tenant")
    p.add_argument("--cap-mb", type=int, required=True)
    p.add_argument("--heavy", action="store_true")
    p.add_argument("--timeout-s", type=int,
                   default=int(os.environ.get("SPIKE_ADMIT_TIMEOUT_S", "1200")))
    p.add_argument("exec_cmd", nargs="*", default=[])
    p = sub.add_parser("release")
    p.add_argument("tenant")
    p = sub.add_parser("wait-port")
    p.add_argument("port", type=int)
    p.add_argument("--timeout-s", type=int, default=1200)
    for name in ("reap", "status"):
        p = sub.add_parser(name)
        p.add_argument("--config", default=os.path.join(
            os.path.dirname(os.path.abspath(__file__)), "tenants.json"))
        if name == "reap":
            p.add_argument("--dry-run", action="store_true")
    args = parser.parse_args(argv)

    if args.cmd == "admit":
        cmd = exec_cmd or args.exec_cmd
        if not cmd:
            parser.error("admit needs -- <cmd...>")
        if admit(args.tenant, args.cap_mb, args.heavy,
                 args.timeout_s) is None:
            return 75
        os.execvp(cmd[0], cmd)
    elif args.cmd == "release":
        release(args.tenant)
    elif args.cmd == "wait-port":
        return 0 if wait_port(args.port, args.timeout_s) else 1
    elif args.cmd in ("reap", "status"):
        with open(args.config) as f:
            config = json.load(f)
        report = (reap(config, args.dry_run) if args.cmd == "reap"
                  else status(config))
        print(json.dumps(report, indent=1))
    return 0


if __name__ == "__main__":
    sys.exit(main())
