#!/usr/bin/env python3
"""generate systemd units for the spike pool from tenants.json.

per tenant: <name>.socket + <name>-spike-proxy.service +
<name>.service.d/20-spike-pool.conf (backend drop-in: admission
wrapper, shifted backend port, slice, MemoryMax/MemoryHigh, PartOf).
plus spike-pool.slice, spike-reaper.{service,timer}, tmpfiles.
held tenants' units are generated ready but install.sh only installs
flipped=true tenants unless named explicitly.
"""
import json
import os

HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "units")
LIB = "/usr/local/lib/spike-pool"

# backend exec per tenant: (environment lines, argv after admit wrapper)
BACKENDS = {
    "gigglebitch-renderer": (
        ["Environment=GIGGLE_RENDERER_PORT=28081"],
        "/home/ubuntu/gigglebitch-api/bin/gigglebitch-renderer"),
    "bgutil-pot": (
        [],
        "/usr/bin/node build/main.js --host 127.0.0.1 --port 14416"),
    "kinesys": (
        [],
        "/home/ubuntu/kinesys/venv/bin/uvicorn server:app "
        "--host 127.0.0.1 --port 18002"),
    # tunes-add reads PORT only from its .env file (app.py ENV dict),
    # systemd Environment= cannot shift it; held until app reads
    # os.environ PORT. drop-in below is the target shape.
    "tunes-add": (
        ["Environment=PORT=18471"],
        "/home/ubuntu/tunes-add/venv/bin/python /home/ubuntu/tunes-add/app.py"),
    "casu-dl": (
        ["Environment=CASU_DL_PORT=18028"],
        "/home/ubuntu/casu-dl/venv/bin/python service.py"),
}


def write(path, text):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)
    print("wrote", os.path.relpath(path, HERE))


def main():
    with open(os.path.join(HERE, "tenants.json")) as f:
        config = json.load(f)
    pool = config["pool_mb"]

    write(os.path.join(OUT, "spike-pool.slice"), f"""\
[Unit]
Description=one-box socket-activated spike pool (wave4 slice K)
Before=slices.target

[Slice]
MemoryMax={pool}M
""")
    write(os.path.join(OUT, "spike-reaper.service"), f"""\
[Unit]
Description=spike pool idle reaper (wave4 slice K)

[Service]
Type=oneshot
ExecStart=/usr/bin/python3 {LIB}/spike_pool.py reap --config {LIB}/tenants.json
""")
    write(os.path.join(OUT, "spike-reaper.timer"), """\
[Unit]
Description=spike pool idle reaper every minute

[Timer]
OnBootSec=2min
OnUnitActiveSec=1min

[Install]
WantedBy=timers.target
""")
    write(os.path.join(OUT, "spike-pool.tmpfiles"), """\
d /run/spike-pool 2775 root ubuntu -
d /run/spike-pool/admitted 2775 root ubuntu -
d /run/spike-pool/queue 2775 root ubuntu -
""")

    for tenant in config["tenants"]:
        name = tenant["name"]
        cap = tenant["cap_mb"]
        high = max(8, int(cap * 0.75))
        heavy = " --heavy" if tenant["heavy"] else ""
        env_lines, argv = BACKENDS[name]
        write(os.path.join(OUT, f"{name}.socket"), f"""\
[Unit]
Description={name} socket activation (spike pool, wave4 slice K)

[Socket]
ListenStream=127.0.0.1:{tenant["public_port"]}
Service={name}-spike-proxy.service
Accept=no
Backlog=64

[Install]
WantedBy=sockets.target
""")
        write(os.path.join(OUT, f"{name}-spike-proxy.service"), f"""\
[Unit]
Description={name} spike-pool proxy :{tenant["public_port"]} -> :{tenant["backend_port"]}
Requires={name}.service
BindsTo={name}.service
After={name}.service

[Service]
Type=simple
ExecStartPre=/usr/bin/python3 {LIB}/spike_pool.py wait-port {tenant["backend_port"]} --timeout-s 1200
ExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:{tenant["backend_port"]}
TimeoutStartSec=1300
""")
        env = "\n".join(env_lines + ["Environment=MALLOC_ARENA_MAX=2"])
        write(os.path.join(OUT, f"{name}.service.d", "20-spike-pool.conf"),
              f"""\
# spike pool backend (wave4 slice K): admission-gated, shifted port,
# pool slice wall. rollback: remove this drop-in + socket/proxy units,
# systemctl enable --now {name}.service (see spike-pool/README.md).
[Unit]
PartOf={name}-spike-proxy.service
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Slice=spike-pool.slice
{env}
ExecStart=
ExecStart=/usr/bin/python3 {LIB}/spike_pool.py admit {name} --cap-mb {cap}{heavy} -- {argv}
ExecStopPost=/usr/bin/python3 {LIB}/spike_pool.py release {name}
Restart=on-failure
RestartSec=5
TimeoutStartSec=1300
MemoryHigh={high}M
MemoryMax={cap}M
""")


if __name__ == "__main__":
    main()
