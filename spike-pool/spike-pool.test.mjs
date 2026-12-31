// spike pool admission gate + state. run: bun test spike-pool/
// mirrors test_spike_pool.py case for case, plus exec-replacement proof.
import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import * as sp from "./spike-pool.mjs";

const entry = (cap, heavy, since = 0) => ({ cap_mb: cap, heavy, since });

describe("canAdmit", () => {
  test("heavy alone admits", () => {
    expect(sp.canAdmit("renderer", 64, true, {}, {}, 0, 100)[0]).toBe(true);
  });
  test("second heavy queues", () => {
    const [ok, reason] = sp.canAdmit("bgutil", 48, true,
      { renderer: entry(64, true) }, {}, 10, 100);
    expect(ok).toBe(false);
    expect(reason).toContain("heavy");
  });
  test("light beside heavy if pool fits", () => {
    expect(sp.canAdmit("casu-dl", 32, false,
      { renderer: entry(64, true) }, {}, 50, 100)[0]).toBe(true);
  });
  test("light queues when pool full", () => {
    expect(sp.canAdmit("casu-dl", 32, false,
      { renderer: entry(64, true) }, {}, 70, 100)[0]).toBe(false);
  });
  test("heavy queues behind resident lights pss", () => {
    expect(sp.canAdmit("renderer", 64, true,
      { tunes: entry(32, false), kinesys: entry(40, false) },
      {}, 40, 100)[0]).toBe(false);
  });
  test("aged heavy blocks light that would starve it", () => {
    const [ok, reason] = sp.canAdmit("casu-dl", 32, false, {},
      { renderer: entry(64, true, 0) }, 10, 1000);
    expect(ok).toBe(false);
    expect(reason).toContain("aged");
  });
  test("young heavy does not block light", () => {
    expect(sp.canAdmit("casu-dl", 32, false, {},
      { renderer: entry(64, true, 990) }, 10, 1000)[0]).toBe(true);
  });
});

describe("state", () => {
  let tmp;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), "spike-pool-"));
    sp._setStateDir(tmp);
  });
  afterEach(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test("admit then release", () => {
    const e = sp.admit("fixture", 64, true, 5);
    expect(e).not.toBeNull();
    expect(sp._entries("admitted")).toHaveProperty("fixture");
    expect(sp._entries("queue")).toEqual({});
    sp.release("fixture");
    expect(sp._entries("admitted")).toEqual({});
  });

  test("second heavy times out queued", () => {
    sp.admit("heavy-a", 64, true, 5);
    // same pid stands in for both wrappers; admission is by tenant.
    // timeout 1.2s: deadline check runs after a failed attempt + 0.5s sleep.
    expect(sp.admit("heavy-b", 48, true, 1.2)).toBeNull();
    expect(sp._entries("queue")).toEqual({});
  });

  test("dead pid pruned", () => {
    sp._dirs();
    sp._writeJson(path.join(tmp, "admitted", "ghost.json"),
      { pid: 999999, starttime: 1, cap_mb: 64, heavy: true,
        since: Date.now() / 1000 });
    sp._prune();
    expect(sp._entries("admitted")).toEqual({});
  });

  test("status shape", () => {
    sp.admit("fixture", 32, false, 5);
    const st = sp.status({ tenants: [] });
    expect(st.pool_mb).toBe(96);
    expect(st.admitted).toHaveProperty("fixture");
  });

  test("admit exec-replaces: admitted pid is the backend pid", async () => {
    const here = path.dirname(import.meta.path);
    const proc = Bun.spawn(
      [process.execPath, path.join(here, "spike-pool.mjs"), "admit", "execfix",
       "--cap-mb", "32", "--", "/bin/sh", "-c", "echo $$"],
      { env: { ...process.env, SPIKE_POOL_STATE: tmp },
        stdout: "pipe", stderr: "pipe" });
    const out = await new Response(proc.stdout).text();
    await proc.exited;
    const backendPid = parseInt(out.trim().split("\n").pop(), 10);
    const admitted = JSON.parse(fs.readFileSync(
      path.join(tmp, "admitted", "execfix.json"), "utf8"));
    expect(backendPid).toBe(admitted.pid);
    expect(backendPid).toBe(proc.pid); // exec, not spawn: same pid as bun
  });
});

describe("units", () => {
  test("generated units match tenants", () => {
    const here = path.dirname(import.meta.path);
    const config = JSON.parse(
      fs.readFileSync(path.join(here, "tenants.json"), "utf8"));
    for (const tenant of config.tenants) {
      const name = tenant.name;
      const sock = fs.readFileSync(
        path.join(here, "units", `${name}.socket`), "utf8");
      expect(sock).toContain(`ListenStream=127.0.0.1:${tenant.public_port}`);
      const drop = fs.readFileSync(path.join(
        here, "units", `${name}.service.d`, "20-spike-pool.conf"), "utf8");
      expect(drop).toContain(`MemoryMax=${tenant.cap_mb}M`);
      expect(drop).toContain("Slice=spike-pool.slice");
      expect(drop).toContain(`admit ${name} --cap-mb ${tenant.cap_mb}`);
      expect(drop).toContain("spike-pool.mjs");
      if (tenant.heavy) expect(drop).toContain("--heavy");
    }
    const slice = fs.readFileSync(
      path.join(here, "units", "spike-pool.slice"), "utf8");
    expect(slice).toContain(`MemoryMax=${config.pool_mb}M`);
  });
});
