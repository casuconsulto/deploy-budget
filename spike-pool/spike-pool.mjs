#!/usr/bin/env bun
// one-box wave4 slice K: socket-activated spike pool gate + reaper.
// javascript/bun port of spike_pool.py (2026-12-31, oz port-everything-python).
// state file format, admission rules, cli and log lines are unchanged so the
// python copy stays a drop-in rollback.
//
// shape per tenant (see README.md):
//   <tenant>.socket            public loopback port, systemd socket activation
//   <tenant>-spike-proxy       systemd-socket-proxyd, socket-activated service
//   <tenant>.service           real app on shifted backend port, in
//                              spike-pool.slice, ExecStart wrapped by `admit`
//
// admission: one heavy tenant (plan cap >= 48M) resident at a time; any
// tenant admitted only if measured pool pss + its cap fits the 96M pool.
// a tenant that cannot admit queues in its wrapper (connection waits in the
// socket backlog) — that queueing is the pool contract, not an error.
// lights may pass a queued heavy only while the heavy has waited <60s or
// passing would not break its fit.
//
// `admit` execvp()s the backend (ffi libc), replacing this process: the
// admitted pid is the backend pid, pss accounting is the backend's, and no
// bun runtime stays resident inside the tenant memory cap.
//
// usage:
//   spike-pool.mjs admit <tenant> --cap-mb N [--heavy] -- <cmd...>
//   spike-pool.mjs release <tenant>
//   spike-pool.mjs wait-port <port> [--timeout-s N]
//   spike-pool.mjs reap [--config tenants.json] [--dry-run]
//   spike-pool.mjs status [--config tenants.json]
import { dlopen, FFIType, ptr } from "bun:ffi";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";

export const STATE_DIR = process.env.SPIKE_POOL_STATE || "/run/spike-pool";
export const POOL_MB = parseInt(process.env.SPIKE_POOL_MB || "96", 10);
const HEAVY_AGING_S = 60;

const libc = dlopen("libc.so.6", {
  flock: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
  execvp: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
  kill: { args: [FFIType.i32, FFIType.i32], returns: FFIType.i32 },
});

// test seam: state dir override (python tests mutated sp.STATE_DIR)
let stateDir = STATE_DIR;
export function _setStateDir(d) { stateDir = d; }

// ---------- state files ----------

function dirs() {
  for (const sub of ["", "admitted", "queue"])
    fs.mkdirSync(path.join(stateDir, sub), { recursive: true });
}

function readJson(p) {
  try { return JSON.parse(fs.readFileSync(p, "utf8")); }
  catch { return null; }
}

function writeJson(p, obj) {
  const tmp = p + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(obj));
  fs.renameSync(tmp, p);
}

function procStarttime(pid) {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    return parseInt(stat.slice(stat.lastIndexOf(")") + 1)
      .trim().split(/\s+/)[19], 10);
  } catch { return null; }
}

function alive(entry) {
  const pid = entry.pid;
  if (!pid) return false;
  if (libc.symbols.kill(pid, 0) !== 0) return false;
  const start = procStarttime(pid);
  return start !== null && start === entry.starttime;
}

function entries(sub) {
  const out = {};
  let names;
  try { names = fs.readdirSync(path.join(stateDir, sub)); }
  catch { return out; }
  for (const name of names) {
    if (name.endsWith(".json")) {
      const entry = readJson(path.join(stateDir, sub, name));
      if (entry) out[name.slice(0, -5)] = entry;
    }
  }
  return out;
}

function prune() {
  for (const sub of ["admitted", "queue"]) {
    for (const [tenant, entry] of Object.entries(entries(sub))) {
      if (!alive(entry)) {
        try { fs.unlinkSync(path.join(stateDir, sub, tenant + ".json")); }
        catch {}
      }
    }
  }
}

export function pssMb(pid) {
  try {
    for (const line of fs.readFileSync(`/proc/${pid}/smaps_rollup`, "utf8")
      .split("\n")) {
      if (line.startsWith("Pss:"))
        return parseInt(line.split(/\s+/)[1], 10) / 1024.0;
    }
  } catch {}
  return 0.0;
}

function poolPssMb(admitted) {
  return Object.values(admitted).reduce((s, e) => s + pssMb(e.pid), 0);
}

const nowS = () => Date.now() / 1000;
const sleepSync = (ms) =>
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// ---------- admission decision (pure, tested) ----------

export function canAdmit(tenant, capMb, heavy, admitted, queue, poolPss, now,
                         poolMb = POOL_MB) {
  if (heavy && Object.values(admitted).some((e) => e.heavy))
    return [false, "heavy resident"];
  if (poolPss + capMb > poolMb)
    return [false, `pool pss ${poolPss.toFixed(0)}+cap ${capMb}>${poolMb}`];
  if (!heavy) {
    for (const [qTenant, q] of Object.entries(queue)) {
      if (q.heavy && now - q.since > HEAVY_AGING_S) {
        if (poolPss + capMb + q.cap_mb > poolMb)
          return [false, `heavy ${qTenant} aged in queue`];
      }
    }
  }
  return [true, "admit"];
}

export function admit(tenant, capMb, heavy, timeoutS) {
  dirs();
  const me = { pid: process.pid, starttime: procStarttime(process.pid),
               cap_mb: capMb, heavy, since: nowS() };
  writeJson(path.join(stateDir, "queue", tenant + ".json"), me);
  const deadline = nowS() + timeoutS;
  const lockPath = path.join(stateDir, "admission.lock");
  let reason = "";
  while (true) {
    const fd = fs.openSync(lockPath, "w");
    try {
      libc.symbols.flock(fd, 2); // LOCK_EX
      prune();
      const admitted = entries("admitted");
      delete admitted[tenant];
      const queue = entries("queue");
      delete queue[tenant];
      const [ok, why] = canAdmit(tenant, capMb, heavy, admitted, queue,
                                 poolPssMb(admitted), nowS());
      reason = why;
      if (ok) {
        const entry = { ...me, since: nowS(),
                        queued_s: Math.round((nowS() - me.since) * 100) / 100 };
        writeJson(path.join(stateDir, "admitted", tenant + ".json"), entry);
        try { fs.unlinkSync(path.join(stateDir, "queue", tenant + ".json")); }
        catch {}
        console.log(`spike-pool: ${tenant} admitted cap=${capMb}M ` +
                    `heavy=${heavy ? "True" : "False"} queued=${entry.queued_s}s`);
        return entry;
      }
    } finally {
      fs.closeSync(fd); // releases flock
    }
    if (nowS() > deadline) {
      try { fs.unlinkSync(path.join(stateDir, "queue", tenant + ".json")); }
      catch {}
      console.log(`spike-pool: ${tenant} admission timeout ` +
                  `(${timeoutS}s): ${reason}`);
      return null;
    }
    sleepSync(500);
  }
}

export function release(tenant) {
  for (const sub of ["admitted", "queue"]) {
    try { fs.unlinkSync(path.join(stateDir, sub, tenant + ".json")); }
    catch {}
  }
}

// execvp replacement: same pid, no resident runtime. only returns on error.
function execvp(cmd) {
  const bufs = cmd.map((a) => Buffer.from(a + "\0", "utf8"));
  const argv = new ArrayBuffer(8 * (cmd.length + 1));
  const view = new DataView(argv);
  bufs.forEach((b, i) => view.setBigUint64(i * 8, BigInt(ptr(b)), true));
  view.setBigUint64(cmd.length * 8, 0n, true);
  libc.symbols.execvp(ptr(bufs[0]), ptr(new Uint8Array(argv)));
  console.error(`spike-pool: execvp ${cmd[0]} failed`);
  process.exit(127);
}

// ---------- wait-port (proxy ExecStartPre) ----------

async function waitPort(port, timeoutS) {
  const deadline = nowS() + timeoutS;
  while (nowS() < deadline) {
    const ok = await new Promise((resolve) => {
      const sock = net.connect({ host: "127.0.0.1", port });
      sock.setTimeout(2000);
      sock.once("connect", () => { sock.destroy(); resolve(true); });
      sock.once("error", () => resolve(false));
      sock.once("timeout", () => { sock.destroy(); resolve(false); });
    });
    if (ok) return true;
    await new Promise((r) => setTimeout(r, 200));
  }
  return false;
}

// ---------- reaper ----------

function establishedTo(port) {
  let count = 0;
  for (const p of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    let lines;
    try { lines = fs.readFileSync(p, "utf8").split("\n").slice(1); }
    catch { continue; }
    for (const line of lines) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 4) continue;
      const [local, state] = [parts[1], parts[3]];
      if (state === "01" &&
          parseInt(local.slice(local.lastIndexOf(":") + 1), 16) === port)
        count += 1;
    }
  }
  return count;
}

function cgroupCpuUsec(unit) {
  const p = "/sys/fs/cgroup/system.slice/spike-pool.slice/" +
            `${unit}.service/cpu.stat`;
  try {
    for (const line of fs.readFileSync(p, "utf8").split("\n"))
      if (line.startsWith("usage_usec"))
        return parseInt(line.split(/\s+/)[1], 10);
  } catch {}
  return null;
}

async function probeBusy(probe) {
  if (!probe || !("busy_json_path" in probe)) return false;
  try {
    const resp = await fetch(probe.url,
                             { signal: AbortSignal.timeout(3000) });
    let obj = await resp.json();
    for (const key of probe.busy_json_path) obj = obj[key];
    return Number(obj) > (probe.busy_gt ?? 0);
  } catch { return false; }
}

function unitActive(unit) {
  return spawnSync("systemctl", ["is-active", "--quiet", unit]).status === 0;
}

export async function reap(config, dryRun = false) {
  dirs();
  prune();
  const statePath = path.join(stateDir, "reaper.json");
  const state = readJson(statePath) || {};
  const now = nowS();
  const idleS = config.idle_s ?? 600;
  const admitted = entries("admitted");
  const report = { at: now,
                   pool_pss_mb: Math.round(poolPssMb(admitted) * 10) / 10,
                   admitted: Object.keys(admitted).sort(),
                   queue: Object.keys(entries("queue")).sort(),
                   stopped: [] };
  for (const tenant of config.tenants) {
    const name = tenant.name;
    const proxy = `${name}-spike-proxy.service`;
    if (!unitActive(proxy)) { delete state[name]; continue; }
    const entry = admitted[name];
    const cpu = cgroupCpuUsec(name);
    const prev = state[name] || {};
    let cpuDeltaS = null;
    if (cpu !== null && prev.cpu_usec != null)
      cpuDeltaS = (cpu - prev.cpu_usec) / 1e6;
    const active = establishedTo(tenant.backend_port) > 0
      || await probeBusy(tenant.probe)
      || (cpuDeltaS !== null && cpuDeltaS > 2)
      || (entry !== undefined && now - entry.since < idleS)
      || entry === undefined; // still admitting/cold-starting
    const lastActive = active ? now : (prev.last_active ?? now);
    state[name] = { last_active: lastActive, cpu_usec: cpu };
    if (!active && now - lastActive >= idleS) {
      report.stopped.push(name);
      console.log(`spike-pool: ${name} idle ${(now - lastActive).toFixed(0)}s, ` +
                  `stopping ${proxy}`);
      if (!dryRun) spawnSync("systemctl", ["stop", proxy]);
      delete state[name];
    }
  }
  writeJson(statePath, state);
  writeJson(path.join(stateDir, "pool.json"), report);
  return report;
}

export function status(config) {
  prune();
  const admitted = entries("admitted");
  return {
    pool_mb: POOL_MB,
    pool_pss_mb: Math.round(poolPssMb(admitted) * 10) / 10,
    admitted: Object.fromEntries(Object.entries(admitted).map(([k, v]) => [k, {
      cap_mb: v.cap_mb, heavy: v.heavy, pid: v.pid,
      pss_mb: Math.round(pssMb(v.pid) * 10) / 10,
      resident_s: Math.round(nowS() - v.since),
    }])),
    queue: Object.fromEntries(Object.entries(entries("queue")).map(([k, v]) => [k, {
      cap_mb: v.cap_mb, heavy: v.heavy,
      waiting_s: Math.round(nowS() - v.since),
    }])),
  };
}

export { entries as _entries, dirs as _dirs, writeJson as _writeJson,
         prune as _prune };

// ---------- cli ----------

function parseArgs(argv) {
  const opts = { positional: [], flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--heavy" || a === "--dry-run") opts.flags[a.slice(2)] = true;
    else if (a.startsWith("--")) opts.flags[a.slice(2)] = argv[++i];
    else opts.positional.push(a);
  }
  return opts;
}

async function main() {
  let argv = process.argv.slice(2);
  let execCmd = [];
  if (argv[0] === "admit" && argv.includes("--")) {
    const cut = argv.indexOf("--");
    execCmd = argv.slice(cut + 1);
    argv = argv.slice(0, cut);
  }
  const [cmd, ...rest] = argv;
  const { positional, flags } = parseArgs(rest);
  const defaultConfig = path.join(path.dirname(path.resolve(import.meta.path)),
                                  "tenants.json");
  if (cmd === "admit") {
    const tenant = positional[0];
    const capMb = parseInt(flags["cap-mb"], 10);
    if (!tenant || Number.isNaN(capMb) || execCmd.length === 0) {
      console.error("usage: admit <tenant> --cap-mb N [--heavy] -- <cmd...>");
      process.exit(2);
    }
    const timeoutS = parseInt(flags["timeout-s"] ??
      process.env.SPIKE_ADMIT_TIMEOUT_S ?? "1200", 10);
    if (admit(tenant, capMb, !!flags.heavy, timeoutS) === null)
      process.exit(75);
    execvp(execCmd);
  } else if (cmd === "release") {
    release(positional[0]);
  } else if (cmd === "wait-port") {
    const ok = await waitPort(parseInt(positional[0], 10),
                              parseInt(flags["timeout-s"] ?? "1200", 10));
    process.exit(ok ? 0 : 1);
  } else if (cmd === "reap" || cmd === "status") {
    const config = JSON.parse(
      fs.readFileSync(flags.config || defaultConfig, "utf8"));
    const report = cmd === "reap"
      ? await reap(config, !!flags["dry-run"]) : status(config);
    console.log(JSON.stringify(report, null, 1));
  } else {
    console.error("usage: spike-pool.mjs admit|release|wait-port|reap|status");
    process.exit(2);
  }
}

if (import.meta.main) await main();
