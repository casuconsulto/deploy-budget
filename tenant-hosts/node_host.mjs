// lazy node tenant host (one-box wave 2b): vercel-shim-shaped tenants
// (module.exports = async (req, res) => ...) imported on first hit,
// idle-evicted, env-partitioned. mirror of python_host.py contract:
// - import-on-hit per (tenant, env); idle evict after idle_ttl_s
//   (default 720 = 12m; LAZY_IDLE_TTL_S overrides for eviction proof).
//   eviction drops the handler and every require.cache entry under
//   the tenant dir, then gc (unit runs --expose-gc,
//   --max-old-space-size sized under the 70mb bucket; cgroup
//   MemoryMax is the outer wall).
// - hot cap: sum of resident tenant cap_mb <= hot_cap_mb (40);
//   admission evicts coldest idle first, 503 when all in flight.
// - env partition: router asserts x-casu-tenant / x-casu-env
//   (client copies stripped in host_router.py). missing/mismatched
//   assertion or undeclared env is a 403 refusal, never a fallback.
//   per-instance env vars (data/secret dirs + that env's env_file)
//   are applied to process.env around import and around the
//   handler call, restored after both. ALL tenant calls serialize
//   on one host mutex: process.env is process-global, so two
//   tenants running concurrently would observe each other's vars
//   (wave 2c audit; per-instance queues were not a partition).
//   per-env module/tenant_dir overrides give prod and preview
//   separate require-cache entries and module state. named
//   limit: a tenant that reads process.env outside its handler
//   call (timers) is not partitionable here and stays its own
//   unit.
// - pinned tenants (wave 3b player flip): `pinned_envs` instances
//   preload at host start, never idle/hot-cap evict, and keep
//   their env applied permanently — timers/subscriptions and
//   long-lived streams read process.env outside handler calls,
//   which is exactly the pinned shape. other tenants' calls
//   scrub pinned/other env_file secret keys for the call
//   duration (restored after), so secrets never leak across
//   tenants; pinned non-secret vars stay visible (the stream
//   reads them mid-call) and are named, not secret.
//   `streaming_paths` (inner paths, pinned envs only) bypass
//   the buffered drive + host queue: the real req/res pass
//   through, refcount held for the stream's life. a buffered
//   call to a streaming path still reaches the handler's own
//   refusal. handler.warm() runs once after preload.
// - accounting: GET /__lazy/accounting (loopback peer only).
// - heap bound (2026-12-28 OOM, heap110/112 after 49.7h): cap_mb
//   is admission accounting, not a heap bound — a resident set
//   that fits hot_cap (pinned player 35 + dashboard 12 = 47)
//   never triggers admission eviction, and a polled tenant never
//   goes idle, so heap growth inside resident tenants was
//   unbounded and unlogged. now: load/evict/pressure/recycle
//   events log one json line each (per-tenant heap delta at
//   import, reason + resident age at evict); the reaper enforces
//   resident_cap <= hot_cap, evicts coldest idle non-pinned
//   tenants under heap pressure (heap_evict_mb, default 80 of
//   the 112 wall; gc + remeasure between evictions, per-tenant
//   grace so a just-reloaded tenant is not thrashed), and caps
//   non-pinned resident age (max_resident_s, default 6h — idle
//   eviction already forbids relying on in-memory state).
//   recycle backstop: if heap stays over heap_recycle_mb
//   (default 96) after gc + evicting every idle non-pinned
//   tenant, the growth is pinned/host-side and only a restart
//   sheds it — exit 75 for systemd Restart=always, gated on
//   zero refcounts/streams/http in flight and min uptime
//   (recycle_min_uptime_s, default 1h) so it cannot crash-loop
//   or cut a stream. recycle_max_uptime_s (default 0=off) adds
//   a blind scheduled recycle under the same idle gates.
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ENVS = ['prod', 'preview', 'dev'];

// parsed env files cached by (mtime,size): withEnv/secretKeys
// run per dispatch, and re-reading+re-parsing every instance's
// env file per call is pure allocation churn in a 112mb heap.
// mtime check keeps secret rotation-by-edit working.
const envFileCache = new Map();
export function parseEnvFile(p) {
  let stamp = null;
  try { const st = fs.statSync(p); stamp = `${st.mtimeMs}:${st.size}`; }
  catch { envFileCache.delete(p); return {}; }
  const hit = envFileCache.get(p);
  if (hit && hit.stamp === stamp) return hit.env;
  const out = {};
  let text;
  try { text = fs.readFileSync(p, 'utf8'); } catch { return out; }
  for (const raw of text.split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#') || !line.includes('=')) continue;
    const i = line.indexOf('=');
    let v = line.slice(i + 1).trim();
    if (v.length >= 2 && v[0] === v.at(-1) && (v[0] === '"' || v[0] === "'"))
      v = v.slice(1, -1);
    out[line.slice(0, i).trim()] = v;
  }
  envFileCache.set(p, { stamp, env: out });
  return out;
}

function smapsSelf() {
  const out = {};
  try {
    for (const line of fs.readFileSync('/proc/self/smaps_rollup', 'utf8').split('\n')) {
      const m = line.match(/^(Rss|Pss|SwapPss):\s+(\d+) kB/);
      if (m) out[m[1].toLowerCase() + '_kb'] = Number(m[2]);
    }
  } catch {}
  return out;
}

class Refusal extends Error {
  constructor(status, payload) { super(payload.error); this.status = status; this.payload = payload; }
}

export class LazyNodeHost {
  // opts (tests): {log(line), onRecycle(info), heapUsedBytes()}
  constructor(cfg, nowFn = () => performance.now() / 1000, opts = {}) {
    this.cfg = cfg;
    this.now = nowFn;
    this.startedAt = nowFn();
    this.hotCapMb = cfg.hot_cap_mb ?? 40;
    this.idleTtlS = cfg.idle_ttl_s ?? 720;
    this.heapGcMb = cfg.heap_gc_mb ?? 48;
    this.heapWarnMb = cfg.heap_warn_mb ?? 64;
    this.heapEvictMb = cfg.heap_evict_mb ?? 80;
    this.heapRecycleMb = cfg.heap_recycle_mb ?? 96;
    this.maxResidentS = cfg.max_resident_s ?? 6 * 3600;
    this.pressureGraceS = cfg.pressure_evict_grace_s ?? 600;
    this.recycleMinUptimeS = cfg.recycle_min_uptime_s ?? 3600;
    this.recycleMaxUptimeS = cfg.recycle_max_uptime_s ?? 0;
    this.httpInFlight = 0;
    this.lastHeapLogAt = null;
    this.recycled = null;
    this.logLine = opts.log
      || ((line) => console.log(`lazy-node ${line}`));
    this.onRecycle = opts.onRecycle || null;
    this.heapUsedBytes = opts.heapUsedBytes
      || (() => process.memoryUsage().heapUsed);
    this.instances = new Map();
    this.queue = Promise.resolve(); // global: process.env partition
    for (const [tenant, tcfg] of Object.entries(cfg.tenants)) {
      for (const env of Object.keys(tcfg.envs)) {
        if (!ENVS.includes(env)) throw new Error(`${tenant}: unknown env ${env}`);
        this.instances.set(`${tenant}/${env}`, {
          tenant, env, cfg: tcfg, handler: null, refcount: 0,
          hits: 0, coldStarts: 0, evictions: 0, importMs: null,
          lastHit: null, queue: Promise.resolve(), streams: 0,
          pinned: (tcfg.pinned_envs || []).includes(env),
          loadedAt: null, hitsSinceLoad: 0, heapDeltaKb: null,
          lastEvictReason: null, evictionsByReason: {},
          lastPressureEvictAt: null,
        });
      }
    }
  }

  heapMb() { return this.heapUsedBytes() / 1048576; }

  log(event, fields = {}) {
    if (this.cfg.log_events === false) return;
    try {
      this.logLine(JSON.stringify({ event,
        heap_mb: Math.round(this.heapMb() * 10) / 10,
        resident_cap_mb: this.residentCapMb(), ...fields }));
    } catch { /* logging must never break dispatch */ }
  }

  residentList() {
    return [...this.instances.values()].filter((i) => i.handler)
      .map((i) => `${i.tenant}/${i.env}`);
  }

  instanceEnv(inst) {
    const ecfg = inst.cfg.envs[inst.env];
    const fmt = { tenant: inst.tenant, env: inst.env,
      data_dir: ecfg.data_dir, secret_dir: ecfg.secret_dir || '' };
    const env = { CASU_TENANT: inst.tenant, CASU_ENV: inst.env,
      TENANT_DATA_DIR: ecfg.data_dir, TENANT_SECRET_DIR: fmt.secret_dir };
    if (ecfg.env_file) Object.assign(env, parseEnvFile(ecfg.env_file));
    for (const [k, v] of Object.entries(ecfg.vars || {}))
      env[k] = v.replace(/\{(\w+)\}/g, (_, name) => fmt[name] ?? '');
    return env;
  }

  ensureDirs(inst) {
    const root = this.cfg.root_dir;
    const ecfg = inst.cfg.envs[inst.env];
    for (const key of ['data_dir', 'secret_dir']) {
      const p = ecfg[key];
      if (p && root && p.startsWith(root + path.sep)) {
        fs.mkdirSync(p, { recursive: true });
        if (key === 'secret_dir') fs.chmodSync(p, 0o700);
      }
    }
  }

  modulePath(inst) {
    return inst.cfg.envs[inst.env].module || inst.cfg.module;
  }

  tenantDir(inst) {
    return inst.cfg.envs[inst.env].tenant_dir || inst.cfg.tenant_dir
      || path.dirname(this.modulePath(inst));
  }

  secretKeys(inst) {
    const f = inst.cfg.envs[inst.env].env_file;
    return f ? Object.keys(parseEnvFile(f)) : [];
  }

  withEnv(inst, fn) {
    const env = this.instanceEnv(inst);
    const saved = {};
    for (const [k, v] of Object.entries(env)) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    // scrub other instances' secret keys (pinned env is applied
    // permanently; a foreign handler must not observe it).
    const scrubbed = {};
    for (const other of this.instances.values()) {
      if (other === inst) continue;
      for (const k of this.secretKeys(other)) {
        if (k in env || k in scrubbed) continue;
        scrubbed[k] = process.env[k];
        delete process.env[k];
      }
    }
    const restore = () => {
      for (const k of Object.keys(env)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      for (const [k, v] of Object.entries(scrubbed)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    let out;
    try { out = fn(); } catch (e) { restore(); throw e; }
    if (out && typeof out.then === 'function')
      return out.finally(restore);
    restore();
    return out;
  }

  residentCapMb() {
    let sum = 0;
    for (const inst of this.instances.values())
      if (inst.handler) sum += inst.cfg.cap_mb;
    return sum;
  }

  cacheEntries(inst) {
    const dir = this.tenantDir(inst) + path.sep;
    let n = 0;
    for (const key of Object.keys(require.cache))
      if (key.startsWith(dir)) n += 1;
    return n;
  }

  evict(inst, reason = 'manual') {
    if (!inst.handler || inst.pinned) return false;
    const heapBefore = this.heapMb();
    const dir = this.tenantDir(inst);
    let dropped = 0;
    for (const key of Object.keys(require.cache))
      if (key.startsWith(dir + path.sep)) {
        delete require.cache[key]; dropped += 1;
      }
    const residentS = inst.loadedAt === null ? null
      : Math.round((this.now() - inst.loadedAt) * 10) / 10;
    inst.handler = null;
    inst.loadedAt = null;
    inst.evictions += 1;
    inst.lastEvictReason = reason;
    inst.evictionsByReason[reason]
      = (inst.evictionsByReason[reason] || 0) + 1;
    if (reason === 'heap_pressure')
      inst.lastPressureEvictAt = this.now();
    if (globalThis.gc) globalThis.gc();
    this.log('evict', { tenant: inst.tenant, env: inst.env, reason,
      resident_s: residentS, hits_since_load: inst.hitsSinceLoad,
      import_heap_delta_kb: inst.heapDeltaKb,
      cache_entries_dropped: dropped,
      heap_before_mb: Math.round(heapBefore * 10) / 10 });
    inst.hitsSinceLoad = 0;
    return true;
  }

  // coldest idle non-pinned first (least disruptive); cap as
  // tiebreak so equal-idle eviction frees the most accounting.
  idleCandidates() {
    return [...this.instances.values()]
      .filter((i) => i.handler && i.refcount === 0 && !i.pinned)
      .sort((a, b) => (a.lastHit ?? 0) - (b.lastHit ?? 0)
        || b.cfg.cap_mb - a.cfg.cap_mb);
  }

  // heap over the evict threshold: gc, remeasure, then shed
  // coldest idle tenants one at a time until under threshold
  // or nothing evictable remains. a tenant reloaded after a
  // pressure eviction gets a grace window (else a pinned-side
  // leak thrashes it: evict, poll reloads, evict, ...) unless
  // heap is already at the recycle threshold.
  pressureEvict(except = null) {
    const evicted = [];
    if (this.heapMb() <= this.heapEvictMb) return evicted;
    if (globalThis.gc) globalThis.gc();
    while (this.heapMb() > this.heapEvictMb) {
      const now = this.now();
      const cand = this.idleCandidates().find((i) => i !== except
        && (this.heapMb() > this.heapRecycleMb
          || i.lastPressureEvictAt === null
          || now - i.lastPressureEvictAt >= this.pressureGraceS
          || (i.loadedAt !== null
            && now - i.loadedAt >= this.pressureGraceS)));
      if (!cand) break;
      if (!this.evict(cand, 'heap_pressure')) break;
      evicted.push(`${cand.tenant}/${cand.env}`);
    }
    return evicted;
  }

  // restart backstop, only when provably idle: heap still over
  // the recycle threshold after pressure eviction means the
  // growth is pinned/host-side. never cut a stream or a call,
  // never before min uptime (crash-loop guard).
  maybeRecycle() {
    if (this.recycled) return false;
    const uptimeS = this.now() - this.startedAt;
    const heapReason = this.heapMb() > this.heapRecycleMb;
    const ageReason = this.recycleMaxUptimeS > 0
      && uptimeS >= this.recycleMaxUptimeS;
    if (!heapReason && !ageReason) return false;
    if (uptimeS < this.recycleMinUptimeS) return false;
    if (this.httpInFlight > 0) return false;
    for (const inst of this.instances.values())
      if (inst.refcount > 0 || inst.streams > 0) return false;
    if (heapReason && this.idleCandidates().length) return false;
    const info = { reason: heapReason ? 'heap' : 'max_uptime',
      uptime_s: Math.round(uptimeS), resident: this.residentList() };
    this.recycled = info;
    this.log('recycle', info);
    if (this.onRecycle) this.onRecycle(info);
    else process.exit(75); // systemd Restart=always brings it back
    return true;
  }

  evictIdle() {
    // heap pressure (oz 2026-12-26 dashboard 502): pinned player
    // + polls grew heap to the 64mb wall and OOM-aborted the host,
    // 502ing every tenant. collect on the reaper tick when heap
    // is hot instead of letting allocation failure decide.
    if (globalThis.gc && this.heapMb() > this.heapGcMb)
      globalThis.gc();
    const evicted = [];
    const now = this.now();
    for (const inst of this.instances.values()) {
      if (!inst.handler || inst.refcount !== 0 || inst.pinned)
        continue;
      const idle = inst.lastHit !== null
        && now - inst.lastHit >= this.idleTtlS;
      const aged = this.maxResidentS > 0 && inst.loadedAt !== null
        && now - inst.loadedAt >= this.maxResidentS;
      if (idle || aged) {
        if (this.evict(inst, idle ? 'idle' : 'max_resident'))
          evicted.push(`${inst.tenant}/${inst.env}`);
      }
    }
    // hot cap is a standing bound, not only an admission check:
    // a lowered cap (env override) or pinned preload must not
    // leave resident_cap over it indefinitely.
    while (this.residentCapMb() > this.hotCapMb) {
      const cand = this.idleCandidates()[0];
      if (!cand || !this.evict(cand, 'hot_cap')) break;
      evicted.push(`${cand.tenant}/${cand.env}`);
    }
    evicted.push(...this.pressureEvict());
    if (this.heapMb() > this.heapWarnMb
        && (this.lastHeapLogAt === null
          || now - this.lastHeapLogAt >= 60)) {
      this.lastHeapLogAt = now;
      this.log('heap', { resident: this.residentList(),
        tenants: [...this.instances.values()]
          .filter((i) => i.handler)
          .map((i) => ({ tenant: `${i.tenant}/${i.env}`,
            pinned: i.pinned, cap_mb: i.cfg.cap_mb,
            import_heap_delta_kb: i.heapDeltaKb,
            resident_s: i.loadedAt === null ? null
              : Math.round(now - i.loadedAt),
            hits_since_load: i.hitsSinceLoad })) });
    }
    this.maybeRecycle();
    return evicted;
  }

  acquire(tenant, env) {
    const inst = this.instances.get(`${tenant}/${env}`);
    if (!inst) throw new Refusal(403, { ok: false, error:
      `env '${env}' not declared for tenant '${tenant}'; refusing (no cross-env fallback)` });
    if (!inst.handler) {
      const need = inst.cfg.cap_mb;
      if (need > this.hotCapMb) {
        this.log('admit_refused', { tenant, env,
          reason: 'cap_exceeds_hot_cap', cap_mb: need });
        throw new Refusal(503, { ok: false, error:
          `tenant cap ${need}mb exceeds host hot cap ${this.hotCapMb}mb` });
      }
      // shed heap before importing into a hot heap, even when
      // the accounting cap would admit this tenant as-is.
      this.pressureEvict(inst);
      while (this.residentCapMb() + need > this.hotCapMb) {
        const idle = this.idleCandidates();
        if (!idle.length) {
          this.log('admit_refused', { tenant, env,
            reason: 'hot_cap_all_in_flight', cap_mb: need,
            resident: this.residentList() });
          throw new Refusal(503, { ok: false, error:
            'hot cap reached and every resident tenant is in flight',
            resident_cap_mb: this.residentCapMb(), hot_cap_mb: this.hotCapMb });
        }
        this.evict(idle[0], 'hot_cap');
      }
      const t0 = this.now();
      this.ensureDirs(inst);
      // gc before measuring so the import delta attributes to
      // this tenant, not to whatever garbage was pending.
      if (globalThis.gc) globalThis.gc();
      const heapBeforeKb = Math.round(this.heapUsedBytes() / 1024);
      let handler;
      try {
        handler = this.withEnv(inst, () => require(this.modulePath(inst)));
      } catch (e) {
        this.log('load_failed', { tenant, env,
          error: `${e.name}: ${e.message}` });
        throw new Refusal(502, { ok: false, error:
          `tenant import failed: ${e.name}: ${e.message}` });
      }
      if (typeof handler !== 'function')
        throw new Refusal(502, { ok: false, error:
          'tenant module does not export a handler function' });
      inst.handler = handler;
      inst.coldStarts += 1;
      inst.loadedAt = this.now();
      inst.hitsSinceLoad = 0;
      inst.importMs = Math.round((this.now() - t0) * 1000 * 10) / 10;
      inst.heapDeltaKb = Math.round(this.heapUsedBytes() / 1024)
        - heapBeforeKb;
      this.log('load', { tenant, env, pinned: inst.pinned,
        cap_mb: need, import_ms: inst.importMs,
        heap_delta_kb: inst.heapDeltaKb,
        cache_entries: this.cacheEntries(inst),
        resident: this.residentList() });
    }
    inst.refcount += 1;
    inst.hits += 1;
    inst.hitsSinceLoad += 1;
    inst.lastHit = this.now();
    return inst;
  }

  release(inst) {
    inst.refcount = Math.max(0, inst.refcount - 1);
    inst.lastHit = this.now();
  }

  // pinned instances preload at host start and keep their env
  // applied permanently (timers/subscriptions/streams read
  // process.env outside handler calls). warm() is the tenant's
  // chance to start that background work (player: library
  // subscribe) before the first hit.
  preloadPinned() {
    const loaded = [];
    for (const inst of this.instances.values()) {
      if (!inst.pinned) continue;
      const held = this.acquire(inst.tenant, inst.env);
      this.release(held);
      Object.assign(process.env, this.instanceEnv(inst));
      loaded.push(`${inst.tenant}/${inst.env}`);
      if (typeof inst.handler.warm === 'function') {
        Promise.resolve()
          .then(() => inst.handler.warm())
          .catch((e) => console.error(
            `pinned warm ${inst.tenant}/${inst.env} failed: ${e.message}`));
      }
    }
    return loaded;
  }

  // streaming candidate: declared streaming inner path on a
  // pinned instance, router assertion matching. anything else
  // takes the buffered dispatch (and its refusals).
  streamingInstance(urlPath, headers) {
    const url = new URL(urlPath, 'http://localhost');
    const segment = url.pathname.replace(/^\//, '').split('/')[0];
    const tenant = headers['x-casu-tenant'];
    const env = headers['x-casu-env'];
    if (!tenant || tenant !== segment || !this.cfg.tenants[tenant])
      return null;
    const inst = this.instances.get(`${tenant}/${env}`);
    if (!inst || !inst.pinned) return null;
    const strip = inst.cfg.strip_prefix || `/${tenant}`;
    const inner = url.pathname.startsWith(strip)
      ? url.pathname.slice(strip.length) || '/' : url.pathname;
    if (!(inst.cfg.streaming_paths || []).includes(inner)) return null;
    return inst;
  }

  // long-lived stream: real req/res passthrough, no host queue
  // (a held stream must not block every tenant), refcount held
  // for the stream's life so eviction/admission see it in
  // flight. env is the pinned permanent env, re-asserted here
  // in case a foreign call's restore raced the connect.
  async dispatchStream(inst, req, res) {
    let held;
    try {
      held = this.acquire(inst.tenant, inst.env);
    } catch (e) {
      const payload = e instanceof Refusal ? e.payload
        : { ok: false, error: 'stream admission failed' };
      res.writeHead(e instanceof Refusal ? e.status : 502,
        { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(payload));
    }
    Object.assign(process.env, this.instanceEnv(inst));
    const url = new URL(req.url, 'http://localhost');
    const strip = inst.cfg.strip_prefix || `/${inst.tenant}`;
    const inner = (url.pathname.startsWith(strip)
      ? url.pathname.slice(strip.length) || '/' : url.pathname)
      + url.search;
    const headers = { ...req.headers };
    delete headers['x-casu-tenant'];
    delete headers['x-casu-env'];
    const adapted = { method: req.method, url: inner, headers,
      query: Object.fromEntries(url.searchParams),
      socket: req.socket, body: undefined };
    inst.streams += 1;
    try {
      await inst.handler(adapted, res);
    } catch (e) {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false,
          error: `tenant stream failed: ${e.name}: ${e.message}` }));
      } else {
        try { res.end(); } catch {}
      }
    } finally {
      inst.streams -= 1;
      this.release(held);
    }
  }

  accounting() {
    const now = this.now();
    const mem = process.memoryUsage();
    return { ok: true, host: this.cfg.host || 'lazy-node-host',
      hot_cap_mb: this.hotCapMb, idle_ttl_s: this.idleTtlS,
      resident_cap_mb: this.residentCapMb(),
      uptime_s: Math.round(now - this.startedAt),
      http_in_flight: this.httpInFlight,
      heap_thresholds_mb: { gc: this.heapGcMb, warn: this.heapWarnMb,
        evict: this.heapEvictMb, recycle: this.heapRecycleMb },
      max_resident_s: this.maxResidentS,
      recycle_max_uptime_s: this.recycleMaxUptimeS,
      process: { ...smapsSelf(),
        heap_used_kb: Math.round(mem.heapUsed / 1024),
        heap_total_kb: Math.round(mem.heapTotal / 1024),
        external_kb: Math.round(mem.external / 1024),
        array_buffers_kb: Math.round(mem.arrayBuffers / 1024),
        rss_kb: Math.round(mem.rss / 1024) },
      tenants: [...this.instances.values()]
        .sort((a, b) => `${a.tenant}/${a.env}`.localeCompare(`${b.tenant}/${b.env}`))
        .map((inst) => ({ tenant: inst.tenant, env: inst.env,
          cap_mb: inst.cfg.cap_mb, resident: Boolean(inst.handler),
          pinned: inst.pinned, streams: inst.streams,
          refcount: inst.refcount, hits: inst.hits,
          hits_since_load: inst.hitsSinceLoad,
          cold_starts: inst.coldStarts, evictions: inst.evictions,
          evictions_by_reason: inst.evictionsByReason,
          last_evict_reason: inst.lastEvictReason,
          import_ms: inst.importMs,
          import_heap_delta_kb: inst.heapDeltaKb,
          require_cache_entries: inst.handler
            ? this.cacheEntries(inst) : 0,
          resident_s: inst.loadedAt === null ? null
            : Math.round((now - inst.loadedAt) * 10) / 10,
          idle_s: inst.lastHit === null ? null
            : Math.round((now - inst.lastHit) * 10) / 10,
          data_dir: inst.cfg.envs[inst.env].data_dir })) };
  }

  // returns {status, headers:[[k,v]], body:Buffer} — transport-free
  // core so tests drive it without sockets.
  async dispatch(method, urlPath, headers, body) {
    const url = new URL(urlPath, 'http://localhost');
    if (url.pathname === '/__lazy/health')
      return json(200, { ok: true, service: this.cfg.host || 'lazy-node-host',
        tenants: Object.keys(this.cfg.tenants).sort(),
        resident: [...this.instances.values()].filter((i) => i.handler)
          .map((i) => `${i.tenant}/${i.env}`) });
    if (url.pathname === '/__lazy/accounting')
      return json(200, this.accounting());
    if (url.pathname === '/.deploy-token') {
      try {
        return { status: 200,
          headers: [['Content-Type', 'text/plain'], ['Cache-Control', 'no-store']],
          body: fs.readFileSync(this.cfg.token_file) };
      } catch {
        return json(404, { ok: false, error: 'no deploy token' });
      }
    }
    const segment = url.pathname.replace(/^\//, '').split('/')[0];
    const tenant = headers['x-casu-tenant'];
    const env = headers['x-casu-env'];
    if (!tenant || !env)
      return json(403, { ok: false, error:
        'missing router env assertion (x-casu-tenant/x-casu-env); refusing' });
    if (tenant !== segment || !this.cfg.tenants[tenant])
      return json(403, { ok: false, error:
        `tenant assertion '${tenant}' does not match path tenant '${segment}'; refusing` });
    if (!ENVS.includes(env))
      return json(403, { ok: false, error: `unknown env assertion '${env}'; refusing` });
    let inst;
    try {
      inst = this.acquire(tenant, env);
    } catch (e) {
      if (e instanceof Refusal) return json(e.status, e.payload);
      throw e;
    }
    try {
      // serialize host-wide: process.env partition around the call.
      // sever the chain when it drains: an ever-growing promise
      // chain retains every link's closure (body/headers/result)
      // for the life of the process.
      const run = this.queue.then(() =>
        this.drive(inst, method, url, headers, body));
      const tail = run.catch(() => {});
      this.queue = tail;
      tail.then(() => {
        if (this.queue === tail) this.queue = Promise.resolve();
      });
      return await run;
    } finally {
      this.release(inst);
    }
  }

  async drive(inst, method, url, headers, body) {
    const strip = inst.cfg.strip_prefix || `/${inst.tenant}`;
    const inner = (url.pathname.startsWith(strip)
      ? url.pathname.slice(strip.length) || '/' : url.pathname)
      + url.search;
    const reqHeaders = { ...headers };
    delete reqHeaders['x-casu-tenant'];
    delete reqHeaders['x-casu-env'];
    const req = { method, url: inner, headers: reqHeaders,
      query: Object.fromEntries(url.searchParams) };
    if (body && body.length) {
      req.body = body;
      if ((headers['content-type'] || '').includes('application/json')) {
        try { req.body = JSON.parse(body.toString('utf8')); } catch {}
      }
    }
    const out = { status: 200, headers: [], chunks: [] };
    // internal send: tenant adapters (player adaptRes) overwrite
    // res.status/json/send, so shim methods must never call each
    // other through the overwritten properties.
    const sendImpl = (data) => {
      out.chunks.push(Buffer.isBuffer(data) ? data : Buffer.from(String(data ?? '')));
      return res;
    };
    const res = {
      get statusCode() { return out.status; },
      set statusCode(code) { out.status = code; },
      headersSent: false,
      writableEnded: false,
      setHeader(k, v) { out.headers.push([k, String(v)]); return res; },
      writeHead(code, hdrs) {
        out.status = code;
        for (const [k, v] of Object.entries(hdrs || {}))
          res.setHeader(k, v);
        return res;
      },
      write(data) {
        if (data !== undefined)
          out.chunks.push(Buffer.isBuffer(data)
            ? data : Buffer.from(String(data)));
        return true;
      },
      getHeader(k) {
        const hit = out.headers.find(([h]) => h.toLowerCase() === k.toLowerCase());
        return hit && hit[1];
      },
      hasHeader(k) { return res.getHeader(k) !== undefined; },
      removeHeader(k) {
        out.headers = out.headers.filter(
          ([h]) => h.toLowerCase() !== k.toLowerCase());
      },
      status(code) { out.status = code; return res; },
      json(obj) {
        if (!res.getHeader('Content-Type'))
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return sendImpl(JSON.stringify(obj));
      },
      send: sendImpl,
      end(data) { res.writableEnded = true;
        if (data !== undefined) sendImpl(data); return res; },
    };
    try {
      await this.withEnv(inst, () => inst.handler(req, res));
    } catch (e) {
      return json(502, { ok: false, error:
        `tenant handler failed: ${e.name}: ${e.message}` });
    }
    // chunk passthrough (wave 3, player data.json stream): the
    // server writes chunks as-is; `body` concats only on access
    // (tests), so a streamed 4.2mb response is never duplicated.
    const result = { status: out.status, headers: out.headers,
      chunks: out.chunks };
    Object.defineProperty(result, 'body', {
      enumerable: true,
      get: () => Buffer.concat(out.chunks) });
    return result;
  }
}

function json(status, obj) {
  return { status,
    headers: [['Content-Type', 'application/json'], ['Cache-Control', 'no-store']],
    body: Buffer.from(JSON.stringify(obj, null, 1) + '\n') };
}

export function loadConfig(p) {
  const cfg = JSON.parse(fs.readFileSync(p, 'utf8'));
  if (process.env.LAZY_PORT) cfg.port = Number(process.env.LAZY_PORT);
  if (process.env.LAZY_IDLE_TTL_S) cfg.idle_ttl_s = Number(process.env.LAZY_IDLE_TTL_S);
  if (process.env.LAZY_HOT_CAP_MB) cfg.hot_cap_mb = Number(process.env.LAZY_HOT_CAP_MB);
  if (process.env.LAZY_REAPER_S) cfg.reaper_s = Number(process.env.LAZY_REAPER_S);
  if (process.env.LAZY_HEAP_EVICT_MB) cfg.heap_evict_mb = Number(process.env.LAZY_HEAP_EVICT_MB);
  if (process.env.LAZY_HEAP_RECYCLE_MB) cfg.heap_recycle_mb = Number(process.env.LAZY_HEAP_RECYCLE_MB);
  if (process.env.LAZY_MAX_RESIDENT_S) cfg.max_resident_s = Number(process.env.LAZY_MAX_RESIDENT_S);
  if (process.env.LAZY_RECYCLE_MAX_UPTIME_S) cfg.recycle_max_uptime_s = Number(process.env.LAZY_RECYCLE_MAX_UPTIME_S);
  return cfg;
}

export function makeServer(host) {
  return http.createServer(async (req, res) => {
    host.httpInFlight += 1;
    try {
      const streamInst = host.streamingInstance(req.url, req.headers);
      if (streamInst) return await host.dispatchStream(streamInst, req, res);
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const pathname = new URL(req.url, 'http://localhost').pathname;
      let result;
      if (pathname === '/__lazy/accounting'
          && !['127.0.0.1', '::1'].includes(req.socket.remoteAddress)) {
        result = json(403, { ok: false, error: 'accounting is loopback-only' });
      } else {
        result = await host.dispatch(req.method, req.url, req.headers, body);
      }
      const outChunks = result.chunks || [result.body];
      const length = outChunks.reduce((n, c) => n + c.length, 0);
      res.writeHead(result.status,
        [...result.headers, ['Content-Length', String(length)]]);
      if (req.method === 'HEAD') return res.end();
      for (const chunk of outChunks) res.write(chunk);
      res.end();
    } finally {
      host.httpInFlight -= 1;
    }
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const cfg = loadConfig(process.env.LAZY_CONFIG
    || path.join(here, 'node-tenants.json'));
  const host = new LazyNodeHost(cfg);
  const pinned = host.preloadPinned();
  if (pinned.length) console.log(`pinned tenants: ${pinned.join(',')}`);
  setInterval(() => host.evictIdle(), (cfg.reaper_s ?? 5) * 1000).unref();
  const port = cfg.port ?? 8147;
  makeServer(host).listen(port, '127.0.0.1', () => {
    console.log(`${cfg.host || 'lazy-node-host'} :${port} ` +
      `tenants=${Object.keys(cfg.tenants).sort().join(',')} ` +
      `hot_cap=${host.hotCapMb}mb idle_ttl=${host.idleTtlS}s ` +
      `heap_evict=${host.heapEvictMb}mb ` +
      `heap_recycle=${host.heapRecycleMb}mb ` +
      `max_resident=${host.maxResidentS}s`);
  });
}
