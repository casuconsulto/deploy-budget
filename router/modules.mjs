// module host (one-process bun estate slices 2+5,
// specs/one-process-bun-estate.md): tenants as modules inside
// the bun router process. modules/<name>/manifest.js enumerated
// at boot; dispatch table discovered, never hand-maintained.
//
// manifest shape:
//   export default {
//     name, isolation: 'in-process'|'worker'|'process',
//     cap_mb, strip_prefix, handler_style: 'native'|'vercel-shim',
//     entry: path | {prod: path, preview: path},
//     envs: {prod: {data_dir, secret_dir, env_file, vars}, ...},
//     hosts: [], paths: [], operations: [],   // tri-surface decl
//     pinned_envs: [], streaming_paths: [], notes: '',
//     timeouts: {header_s, body_s, preview_header_s},  // optional
//   }
//
// native handler: async (req: Request, ctx) => Response,
// ctx = {tenant, env, vars, dataDir, secretDir, log, accounting}.
// secrets live in ctx.vars, never process.env.
//
// vercel-shim handler: legacy node-host contract,
// module.exports = async (req, res). env partition parity with
// node_host.mjs: per-instance vars applied to process.env around
// import + call, other instances' secret keys scrubbed, ALL
// shim calls serialize on one mutex (process.env is global).
// named limit, same as node host: a shim tenant reading
// process.env outside its handler (timers) is not partitionable
// and must declare isolation worker/process instead.
//
// isolation honored, never downgraded: 'in-process' serves on
// the router loop; 'worker' + native serves in a bun Worker
// thread per (name, env) via worker-entry.mjs (slice 5: own
// event loop + heap, ctx.vars posted at init, response streamed
// back chunk by chunk, client cancel drains in the worker so
// generation can still canonize); 'worker' + vercel-shim and
// 'process' return null and the router proxies them to their
// existing host until a shim-in-worker / process runner exists.
//
// timeouts parity with the proxy path: manifest timeouts (or
// router-passed header/body overrides, e.g. preview header
// budget before prod fallback) bound head wait and body
// inactivity. header timeout -> 502 (router fallback can fire);
// body inactivity -> stream errors mid-body, truncation visible.
//
// lazy: dynamic import() on first hit per (name, env); idle
// evict drops handler + require.cache under the entry dir
// (esm graph may linger in loader cache; parity with node
// host). hot cap admission evicts coldest idle, 503 when every
// resident module is in flight. accounting mirrors lazy hosts.
//
// pin/lease (oz 2026-12-28): ctx.pin(reason, {ttl_s}) returns
// {release, renew}; eviction (idle + hot-cap) only when idle
// expired AND refcount 0 AND no active leases. leases expire
// (default 900s) unless renewed, so a crashed handler cannot
// pin forever; expiry + active pins are accounting-visible.
// pinned counts as not-idle for watchdog/recycle (inFlight).
// optional handler.dispose() runs on evict (fire-and-log).
// ctx.contentDir = manifest env content_dir (content
// injection: catalogue/content root declared per env, handler
// resolves absolute paths under it, never chdir).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { createLogger } from './log-producer.mjs';

// central logging (spec central-logging slice 3): estate module
// name -> enrolled property name (casu logs enroll). modules not
// listed log local only until enrolled; never invent a token.
export const LOG_PROPERTY = {
  admin: 'estate-admin',
  affect: 'affect-api', agenda: 'agenda', aohell: 'aohell',
  blog: 'blog', 'blog-web': 'blog-shell',
  casu: 'casu', daily: 'daily', dashboard: 'dashboard',
  digest: 'digest-api', discourse: 'discourse', hub: 'projects-hub',
  music: 'music', paste: 'paste', player: 'player-prod',
  ransom: 'ransom', registry: 'registry', rng: 'rng',
  store: 'estate-store', 'switch-writer': 'switch-writer',
  tasks: 'tasks', themes: 'themes',
  // producer sweep 2026-12-31: auth property is its registry
  // slug; secrets maps to secret-registry (the registry slug
  // for that project), not an invented estate-secrets.
  auth: 'auth', secrets: 'secret-registry', polybius: 'polybius',
};
// host events forwarded central per tenant; unlisted stay local.
const LOG_LEVEL = {
  load_failed: 'error', worker_error: 'error',
  enricher_failed: 'error', dispose_failed: 'error',
  header_timeout: 'warning', pin_expired: 'warning',
  load: 'info',
};

const require = createRequire(import.meta.url);
const ISOLATIONS = ['in-process', 'worker', 'process'];
// enricher contract (specs/enricher-modules.md): core-owned
// injection points; route owners may declare more via manifest
// injection_points. enrichers fill points, precedence later
// wins, broken enricher degrades never breaks (enrich()).
export const CORE_INJECTION_POINTS = ['catalogue', 'sidebar',
  'infra', 'og', 'help', 'static-overlay', 'headers', 'admin',
  'admin/store'];
const ENVS = ['prod', 'preview', 'dev'];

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

export function validateManifest(m, dirName) {
  const bad = (msg) => { throw new Error(`manifest ${dirName}: ${msg}`); };
  if (!m || typeof m !== 'object') bad('default export must be an object');
  if (!m.name || typeof m.name !== 'string') bad('name required');
  if (dirName && m.name !== dirName)
    bad(`name '${m.name}' != directory '${dirName}'`);
  if (!ISOLATIONS.includes(m.isolation ?? 'in-process'))
    bad(`isolation must be one of ${ISOLATIONS.join('|')}`);
  if (!['native', 'vercel-shim'].includes(m.handler_style ?? 'native'))
    bad('handler_style must be native|vercel-shim');
  if (!m.entry) bad('entry required');
  if (!m.envs || !Object.keys(m.envs).length) bad('envs required');
  for (const env of Object.keys(m.envs))
    if (!ENVS.includes(env)) bad(`unknown env ${env}`);
  if (!(m.cap_mb > 0)) bad('cap_mb must be positive');
  if (m.timeouts !== undefined) {
    if (!m.timeouts || typeof m.timeouts !== 'object')
      bad('timeouts must be an object');
    for (const k of ['header_s', 'body_s', 'preview_header_s'])
      if (m.timeouts[k] !== undefined && !(m.timeouts[k] > 0))
        bad(`timeouts.${k} must be positive`);
  }
  for (const e of m.enriches || []) {
    if (!e || typeof e.point !== 'string' || !e.point)
      bad('enriches[] needs point');
    if (e.precedence !== undefined && typeof e.precedence !== 'number')
      bad('enriches[].precedence must be a number');
  }
  for (const pt of m.injection_points || [])
    if (!pt || typeof pt.name !== 'string' || !pt.name)
      bad('injection_points[] needs name');
  if (m.store !== undefined) {
    // store.db names the sqlite file; tables are discovered live
    // from its schema (phpmyadmin prior art, oz 2026-12-30).
    // store.tables[] is only the writable opt-in overlay; authed
    // admin sees all tables/columns/rows as stored, nothing hidden.
    if (!m.store || typeof m.store !== 'object')
      bad('store must be an object');
    if (m.store.tables !== undefined
        && !Array.isArray(m.store.tables))
      bad('store.tables overlay must be an array');
    for (const t of m.store.tables || [])
      if (!t || typeof t.name !== 'string') bad('store.tables[] needs name');
  }
  if (m.admin !== undefined && (!m.admin
      || typeof m.admin.extension !== 'string'))
    bad('admin.extension required');
  return { isolation: 'in-process', handler_style: 'native',
    strip_prefix: `/${m.name}`, hosts: [], paths: [], operations: [],
    pinned_envs: [], streaming_paths: [], enriches: [],
    injection_points: [], ...m };
}

export async function enumerateModules(dir) {
  const manifests = [];
  if (!fs.existsSync(dir)) return manifests;
  for (const name of fs.readdirSync(dir).sort()) {
    const manifestPath = path.join(dir, name, 'manifest.js');
    if (!fs.existsSync(manifestPath)) continue;
    const mod = await import(pathToFileURL(manifestPath).href);
    const m = validateManifest(mod.default, name);
    if (manifests.some((x) => x.name === m.name))
      throw new Error(`duplicate module name ${m.name}`);
    manifests.push(m);
  }
  return manifests;
}

function jsonResponse(status, obj) {
  return new Response(JSON.stringify(obj, null, 1) + '\n', { status,
    headers: { 'content-type': 'application/json',
      'cache-control': 'no-store' } });
}

export class ModuleHost {
  constructor(manifests, opts = {}) {
    this.manifests = new Map(manifests.map((m) => [m.name, m]));
    // hot cap 122 = python host 75 + node host 47, the admission
    // envelope the two retired hosts carried between them (slice
    // 6 sizing: default 47 could not hold aohell 15 + casu 30, or
    // switch-writer 25 + ransom 20, plus anything else resident).
    this.hotCapMb = opts.hot_cap_mb ?? 122;
    this.idleTtlS = opts.idle_ttl_s ?? 720;
    this.pinTtlS = opts.pin_ttl_s ?? 900;
    this.now = opts.now || (() => performance.now() / 1000);
    this.startedAt = this.now();
    this.logLine = opts.log || ((l) => console.log(`modules ${l}`));
    // per-property producer tokens (map property->bearer) + url;
    // absent = local-only logging, dispatch unaffected.
    this.logsTokens = opts.logs_tokens || {};
    this.logsUrl = opts.logs_url || undefined;
    this.logsFetch = opts.logs_fetch || undefined;
    this.loggers = new Map();
    this.tenantErrorWindow = new Map(); // rate bound, see below
    this.queue = Promise.resolve(); // shim process.env partition
    this.instances = new Map();
    for (const m of manifests)
      for (const env of Object.keys(m.envs))
        this.instances.set(`${m.name}/${env}`, {
          name: m.name, env, manifest: m, handler: null, worker: null,
          pending: new Map(), nextId: 1, refcount: 0,
          hits: 0, coldStarts: 0, evictions: 0, importMs: null,
          lastHit: null, loadedAt: null, hitsSinceLoad: 0,
          pinned: (m.pinned_envs || []).includes(env),
          pins: new Map(), nextPinId: 1,
          lastEvictReason: null,
        });
  }

  canServe(name) {
    const m = this.manifests.get(name);
    if (!m) return false;
    if (m.isolation === 'in-process') return true;
    // worker runner speaks native (req, ctx); shim-in-worker owed
    return m.isolation === 'worker' && m.handler_style === 'native';
  }

  /** module declaring this host, if any (enumeration dispatch:
   * paste.casuconsulto.click routes by manifest hosts +
   * host_dispatch:true (api-face modules declare api host for
   * enumeration only and must never capture it), no
   * router.json host_tenant entry to hand-maintain). */
  moduleForHost(host) {
    for (const m of this.manifests.values())
      if (m.host_dispatch && (m.hosts || []).includes(host)
          && this.canServe(m.name))
        return m.name;
    return null;
  }

  injectionPoints() {
    const pts = new Map(CORE_INJECTION_POINTS.map(
      (name) => [name, { name, owner: 'core', required: false }]));
    for (const m of this.manifests.values())
      for (const pt of m.injection_points || [])
        pts.set(pt.name, { name: pt.name, owner: m.name,
          required: Boolean(pt.required) });
    return pts;
  }

  /** point -> enrichers, highest precedence first (later wins). */
  enrichments(point) {
    const out = [];
    for (const m of this.manifests.values())
      for (const e of m.enriches || [])
        if (e.point === point)
          out.push({ module: m.name, precedence: e.precedence || 0,
            targets: e.targets || [] });
    return out.sort((a, b) => b.precedence - a.precedence
      || a.module.localeCompare(b.module));
  }

  /** run enrichers for a point: fn(enricher) may return a value;
   * first non-null wins; an erroring enricher is logged and
   * skipped — enrichment degrades, never breaks the route. */
  async enrich(point, fn, fallback = null) {
    for (const e of this.enrichments(point)) {
      try {
        const v = await fn(e);
        if (v !== null && v !== undefined) return v;
      } catch (err) {
        this.log('enricher_failed', { point, module: e.module,
          error: `${err.name}: ${err.message}` });
      }
    }
    return fallback;
  }

  manifestOf(name) { return this.manifests.get(name) || null; }

  /** host-mediated vendored extension load (admin): extension
   * path declared in the property manifest, resolved relative
   * to the modules dir; admin module never imports another
   * module's internals directly. */
  async loadExtension(name, modulesDir) {
    const m = this.manifests.get(name);
    if (!m?.admin?.extension) return null;
    const p = path.isAbsolute(m.admin.extension)
      ? m.admin.extension
      : path.join(modulesDir, m.admin.extension);
    const mod = await import(pathToFileURL(p).href);
    return mod.default ?? mod;
  }

  inFlight() {
    let n = 0;
    for (const inst of this.instances.values())
      n += inst.refcount + this.activePins(inst).length;
    return n;
  }

  // prune expired leases; returns live ones. expiry is the
  // crash guard: a handler that dies holding a pin loses it
  // at ttl unless it renews (heartbeat).
  activePins(inst) {
    const now = this.now();
    for (const [id, pin] of inst.pins)
      if (now >= pin.expiresAt) {
        inst.pins.delete(id);
        this.log('pin_expired', { tenant: inst.name, env: inst.env,
          reason: pin.reason });
      }
    return [...inst.pins.values()];
  }

  pin(inst, reason, opts = {}) {
    const ttlS = opts.ttl_s > 0 ? opts.ttl_s : this.pinTtlS;
    const id = inst.nextPinId++;
    const lease = { id, reason: String(reason || 'unspecified'),
      acquiredAt: this.now(), expiresAt: this.now() + ttlS, ttlS };
    inst.pins.set(id, lease);
    this.log('pin', { tenant: inst.name, env: inst.env,
      reason: lease.reason, ttl_s: ttlS });
    let released = false;
    return {
      reason: lease.reason,
      get expiresAt() { return lease.expiresAt; },
      renew: () => {
        if (released || !inst.pins.has(id)) return false;
        lease.expiresAt = this.now() + ttlS;
        return true;
      },
      release: () => {
        if (released) return false;
        released = true;
        const had = inst.pins.delete(id);
        if (had) {
          inst.lastHit = this.now();
          this.log('pin_release', { tenant: inst.name,
            env: inst.env, reason: lease.reason });
        }
        return had;
      },
    };
  }

  isolationOf(name) {
    return this.manifests.get(name)?.isolation || null;
  }

  timeoutsFor(name) {
    return this.manifests.get(name)?.timeouts || {};
  }

  resident(inst) { return Boolean(inst.handler || inst.worker); }

  loggerFor(moduleName) {
    const property = LOG_PROPERTY[moduleName];
    const token = property && this.logsTokens[property];
    if (!token) return null;
    if (!this.loggers.has(property)) {
      try {
        this.loggers.set(property, createLogger({ property, token,
          ...(this.logsUrl ? { url: this.logsUrl } : {}),
          ...(this.logsFetch ? { fetchFn: this.logsFetch } : {}) }));
      } catch { return null; }
    }
    return this.loggers.get(property);
  }

  // secrets kinds-only boundary (oz 2026-12-31): the secrets
  // module's code lives in the secret-registry repo, so the
  // scrub seam is here, host-side, where no tenant message can
  // bypass it. msg never passes through: it is replaced by a
  // fixed template per kind, and fields are allowlisted to
  // outcome/actor/count (+env/module). a secret value planted
  // in msg or fields cannot reach central (canary test in
  // logs-wiring.test.mjs). estate.* host events keep their
  // kind but lose the error field the same way.
  scrubSecrets(level, kind, msg, fields) {
    const text = String(msg ?? '');
    let k = kind, lvl = level;
    if ((!/^secrets\./.test(k) || k === 'secrets.log')
        && !/^estate\./.test(k)) {
      if (/scope-denied/.test(text)) { k = 'secrets.denied'; lvl = 'warning'; }
      else if (/cold start/.test(text)) { k = 'secrets.load'; lvl = 'info'; }
      else if (/\b(failed|error)\b/i.test(text)) { k = 'secrets.error'; lvl = 'error'; }
      else { k = 'secrets.event'; lvl = 'info'; }
    }
    const out = {};
    for (const key of ['outcome', 'actor', 'count', 'env'])
      if (fields[key] !== undefined) out[key] = fields[key];
    if (out.actor === undefined) {
      const m = text.match(/principal_id=([A-Za-z0-9_-]+)/);
      if (m) out.actor = m[1];
    }
    if (out.count === undefined) {
      const m = text.match(/entries=(\d+)/);
      if (m) out.count = Number(m[1]);
    }
    if (out.outcome === undefined && k === 'secrets.denied')
      out.outcome = 'scope-denied';
    // msg is the event word only: a msg containing the bare
    // word 'secrets' is mangled by producer redaction.
    return { level: lvl, kind: k,
      msg: k.replace(/^secrets\./, '').replace('.', ' '),
      fields: out };
  }

  // central forward, fire-and-forget; producer buffers/redacts and
  // never throws at the log site. local line always kept.
  forwardLog(moduleName, level, kind, msg, fields = {}) {
    try {
      let lvl = level, k = kind, m = String(msg), f = fields;
      if (moduleName === 'secrets')
        ({ level: lvl, kind: k, msg: m, fields: f } =
          this.scrubSecrets(level, kind, msg, fields));
      // secrets: no module field — the vendored producer's
      // redactor mangles the bare word 'secrets' as a
      // credential value; property+kind already attribute it.
      this.loggerFor(moduleName)?.log(lvl, k, m,
        moduleName === 'secrets' ? { ...f }
          : { module: moduleName, ...f });
    } catch { /* logging must never break dispatch */ }
  }

  // host-mediated tenant error capture (producer sweep
  // 2026-12-31): proxied python tenants have no ctx.log; the
  // router forwards their upstream failure as tenant.error /
  // tenant.warning under the tenant property, fields.module
  // naming the tenant. rate-bounded per (module, kind):
  // 10/min, excess dropped (counted on the next admitted
  // line), so a failing tenant cannot flood central.
  tenantError(moduleName, level, msg, fields = {}) {
    const kind = level === 'warning' ? 'tenant.warning' : 'tenant.error';
    const key = `${moduleName}/${kind}`;
    const now = Date.now();
    let w = this.tenantErrorWindow.get(key);
    if (!w || now - w.start >= 60000) {
      w = { start: now, sent: 0, dropped: 0 };
      this.tenantErrorWindow.set(key, w);
    }
    if (w.sent >= 10) { w.dropped += 1; return false; }
    w.sent += 1;
    this.forwardLog(moduleName, level, kind, msg,
      { ...fields, ...(w.dropped ? { dropped: w.dropped } : {}) });
    w.dropped = 0;
    return true;
  }

  log(event, fields = {}) {
    try {
      this.logLine(JSON.stringify({ event,
        resident_cap_mb: this.residentCapMb(), ...fields }));
    } catch { /* logging must never break dispatch */ }
    const level = LOG_LEVEL[event];
    const tenant = fields.tenant || fields.module;
    if (level && tenant)
      this.forwardLog(tenant, level, `estate.${event}`,
        fields.msg || event, { env: fields.env || null,
          ...(fields.error ? { error: String(fields.error) } : {}) });
  }

  residentCapMb() {
    let sum = 0;
    for (const inst of this.instances.values())
      if (this.resident(inst)) sum += inst.manifest.cap_mb;
    return sum;
  }

  instanceVars(inst) {
    const ecfg = inst.manifest.envs[inst.env] || {};
    const fmt = { tenant: inst.name, env: inst.env,
      data_dir: ecfg.data_dir || '', secret_dir: ecfg.secret_dir || '' };
    const vars = { CASU_TENANT: inst.name, CASU_ENV: inst.env,
      TENANT_DATA_DIR: fmt.data_dir, TENANT_SECRET_DIR: fmt.secret_dir };
    if (ecfg.env_file) Object.assign(vars, parseEnvFile(ecfg.env_file));
    for (const [k, v] of Object.entries(ecfg.vars || {}))
      vars[k] = String(v).replace(/\{(\w+)\}/g, (_, n) => fmt[n] ?? '');
    return vars;
  }

  secretKeys(inst) {
    const f = (inst.manifest.envs[inst.env] || {}).env_file;
    return f ? Object.keys(parseEnvFile(f)) : [];
  }

  entryPath(inst) {
    const e = inst.manifest.entry;
    return typeof e === 'string' ? e : e[inst.env];
  }

  // shim parity: apply instance vars, scrub foreign secret keys,
  // restore after. only ever called under this.queue.
  async withEnv(inst, fn) {
    const vars = this.instanceVars(inst);
    const saved = {}, scrubbed = {};
    for (const [k, v] of Object.entries(vars)) {
      saved[k] = process.env[k]; process.env[k] = v;
    }
    for (const other of this.instances.values()) {
      if (other === inst) continue;
      for (const k of this.secretKeys(other)) {
        if (k in vars || k in scrubbed) continue;
        scrubbed[k] = process.env[k]; delete process.env[k];
      }
    }
    try { return await fn(); }
    finally {
      for (const k of Object.keys(vars)) {
        if (saved[k] === undefined) delete process.env[k];
        else process.env[k] = saved[k];
      }
      for (const [k, v] of Object.entries(scrubbed)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  idleCandidates() {
    // a loading instance is resident (worker spawned / import in
    // flight) with refcount still 0: evicting it mid-load kills
    // the worker while acquire() waits on the init handshake,
    // which then hangs to the 30s init timeout (aohell preview
    // 2026-12-31: hot_cap evict at spawn, load_failed 30s later,
    // canonical hit waited the full budget before prod fallback).
    return [...this.instances.values()]
      .filter((i) => this.resident(i) && i.refcount === 0 && !i.pinned
        && !i.loading && this.activePins(i).length === 0)
      .sort((a, b) => (a.lastHit ?? 0) - (b.lastHit ?? 0)
        || b.manifest.cap_mb - a.manifest.cap_mb);
  }

  evict(inst, reason = 'manual') {
    if (!this.resident(inst) || inst.pinned) return false;
    if (this.activePins(inst).length) return false;
    if (inst.handler && typeof inst.handler.dispose === 'function') {
      try {
        const r = inst.handler.dispose();
        if (r && r.catch) r.catch((e) => this.log('dispose_failed',
          { tenant: inst.name, env: inst.env,
            error: `${e.name}: ${e.message}` }));
      } catch (e) {
        this.log('dispose_failed', { tenant: inst.name,
          env: inst.env, error: `${e.name}: ${e.message}` });
      }
    }
    const dir = path.dirname(this.entryPath(inst) || '') + path.sep;
    let dropped = 0;
    for (const key of Object.keys(require.cache || {}))
      if (key.startsWith(dir)) { delete require.cache[key]; dropped += 1; }
    if (inst.worker) {
      // manual evict mid-init: refuse the waiting acquire now,
      // never leave it on the 30s init timeout.
      if (inst.initReject) {
        inst.initReject(new Error(`module evicted (${reason}) during load`));
        inst.initReject = null;
      }
      for (const pend of inst.pending.values())
        pend.fail(new Error(`module evicted (${reason})`));
      inst.pending.clear();
      try { inst.worker.terminate(); } catch { /* already gone */ }
      inst.worker = null;
    }
    inst.handler = null; inst.loadedAt = null;
    inst.evictions += 1; inst.lastEvictReason = reason;
    inst.hitsSinceLoad = 0;
    this.log('evict', { tenant: inst.name, env: inst.env, reason,
      cache_entries_dropped: dropped });
    return true;
  }

  evictIdle() {
    const now = this.now(), evicted = [];
    for (const inst of this.instances.values()) {
      if (!this.resident(inst) || inst.refcount !== 0 || inst.pinned
        || inst.loading) continue;
      if (this.activePins(inst).length) continue;
      if (inst.lastHit !== null && now - inst.lastHit >= this.idleTtlS)
        if (this.evict(inst, 'idle')) evicted.push(`${inst.name}/${inst.env}`);
    }
    while (this.residentCapMb() > this.hotCapMb) {
      const cand = this.idleCandidates()[0];
      if (!cand || !this.evict(cand, 'hot_cap')) break;
      evicted.push(`${cand.name}/${cand.env}`);
    }
    return evicted;
  }

  // worker spawn + init handshake (slice 5). vars posted once at
  // init and re-posted when the env file / vars change, so secret
  // rotation lands without an eviction. entry import failure or
  // init timeout terminates the worker and refuses the hit.
  async spawnWorker(inst, entry) {
    const worker = new Worker(
      new URL('./worker-entry.mjs', import.meta.url).href);
    inst.worker = worker;
    const vars = this.instanceVars(inst);
    inst.varsJson = JSON.stringify(vars);
    const ready = new Promise((resolve, reject) => {
      inst.initResolve = resolve;
      inst.initReject = reject;
    });
    worker.onmessage = (e) => this.workerMessage(inst, e.data);
    worker.onerror = (e) => {
      const err = new Error(e.message || 'worker error');
      this.log('worker_error', { tenant: inst.name, env: inst.env,
        error: err.message });
      if (inst.initReject) { inst.initReject(err); inst.initReject = null; }
      for (const pend of inst.pending.values()) pend.fail(err);
      inst.pending.clear();
      if (inst.worker === worker) {
        inst.worker = null; inst.loadedAt = null;
      }
    };
    const ecfg = inst.manifest.envs[inst.env] || {};
    worker.postMessage({ type: 'init',
      entry: pathToFileURL(entry).href,
      tenant: inst.name, env: inst.env, vars,
      dataDir: ecfg.data_dir || null,
      secretDir: ecfg.secret_dir || null });
    let timer = null;
    try {
      await Promise.race([ready, new Promise((_, rej) => {
        timer = setTimeout(
          () => rej(new Error('worker init timeout (30s)')), 30000);
      })]);
    } catch (e) {
      try { worker.terminate(); } catch { /* gone */ }
      if (inst.worker === worker) inst.worker = null;
      throw e;
    } finally {
      if (timer) clearTimeout(timer);
      inst.initResolve = null; inst.initReject = null;
    }
  }

  workerMessage(inst, msg) {
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'ready') { inst.initResolve?.(); return; }
    if (msg.type === 'init_error') {
      inst.initReject?.(new Error(msg.error || 'worker init failed'));
      return;
    }
    if (msg.type === 'log') {
      // worker ctx.log forwards central like in-process
      // (was local-only: worker tenants were silent central).
      this.log('tenant', { tenant: inst.name, env: inst.env,
        msg: msg.msg });
      this.forwardLog(inst.name,
        msg.level || (/\b(failed|error)\b/i.test(String(msg.msg))
          ? 'error' : 'info'),
        msg.kind || `${inst.name}.log`, msg.msg,
        { env: inst.env, ...(msg.fields || {}) });
      return;
    }
    const pend = inst.pending.get(msg.id);
    if (!pend) return;
    if (msg.type === 'head') pend.head(msg);
    else if (msg.type === 'chunk') pend.chunk(msg.data);
    else if (msg.type === 'end') { pend.end(); inst.pending.delete(msg.id); }
    else if (msg.type === 'error') {
      pend.fail(new Error(msg.error || 'worker handler failed'));
      inst.pending.delete(msg.id);
    }
  }

  // one request into the worker; resolves at head with a streamed
  // body. cancel() tells the worker the client left; the worker
  // drains the handler stream (canonize-on-disconnect parity)
  // and stops posting chunks.
  dispatchWorker(inst, inner, info) {
    const vars = this.instanceVars(inst);
    const varsJson = JSON.stringify(vars);
    if (varsJson !== inst.varsJson) {
      inst.varsJson = varsJson;
      inst.worker.postMessage({ type: 'vars', vars });
    }
    const id = inst.nextId++;
    let headResolve, headReject;
    const headPromise = new Promise((res, rej) => {
      headResolve = res; headReject = rej;
    });
    const queue = [];
    let notify = null, done = false, failure = null, cancelled = false;
    const wake = () => { if (notify) { const n = notify; notify = null; n(); } };
    const pend = {
      head: (msg) => headResolve(msg),
      chunk: (data) => { if (!cancelled) queue.push(data); wake(); },
      end: () => { done = true; wake(); },
      fail: (err) => {
        failure = err; done = true; wake();
        headReject(err);
      },
    };
    inst.pending.set(id, pend);
    const headers = { ...info.headers };
    delete headers['x-casu-tenant']; delete headers['x-casu-env'];
    inst.worker.postMessage({ type: 'request', id,
      method: info.method, path: inner, headers,
      body: info.body && info.body.length
        && info.method !== 'GET' && info.method !== 'HEAD'
        ? new Uint8Array(info.body) : null,
      clientIp: info.client_ip || null,
      accounting: this.accounting() });
    const cancel = () => {
      if (cancelled) return;
      cancelled = true;
      try { inst.worker?.postMessage({ type: 'cancel', id }); }
      catch { /* worker gone */ }
      wake();
    };
    const body = new ReadableStream({
      async pull(controller) {
        for (;;) {
          if (queue.length) {
            controller.enqueue(queue.shift());
            return;
          }
          if (failure) {
            inst.pending.delete(id);
            controller.error(failure);
            return;
          }
          if (done || cancelled) {
            inst.pending.delete(id);
            controller.close();
            return;
          }
          await new Promise((r) => { notify = r; });
        }
      },
      cancel,
    });
    return { headPromise, body, cancel,
      cleanup: () => inst.pending.delete(id) };
  }

  async acquire(name, env) {
    const inst = this.instances.get(`${name}/${env}`);
    if (!inst) return { refusal: jsonResponse(403, { ok: false, error:
      `env '${env}' not declared for module '${name}'; refusing (no cross-env fallback)` }) };
    if (!this.resident(inst)) {
      if (inst.loading) {
        const refusal = await inst.loading;
        if (refusal) return { refusal };
        return this.acquire(name, env);
      }
      const need = inst.manifest.cap_mb;
      if (need > this.hotCapMb)
        return { refusal: jsonResponse(503, { ok: false, error:
          `module cap ${need}mb exceeds host hot cap ${this.hotCapMb}mb` }) };
      while (this.residentCapMb() + need > this.hotCapMb) {
        const idle = this.idleCandidates();
        if (!idle.length)
          return { refusal: jsonResponse(503, { ok: false, error:
            'hot cap reached and every resident module is in flight',
            resident_cap_mb: this.residentCapMb(),
            hot_cap_mb: this.hotCapMb }) };
        this.evict(idle[0], 'hot_cap');
      }
      const entry = this.entryPath(inst);
      if (!entry)
        return { refusal: jsonResponse(502, { ok: false, error:
          `module '${name}' has no entry for env '${env}'` }) };
      const t0 = this.now();
      const loadPromise = (async () => {
        try {
          if (inst.manifest.isolation === 'worker') {
            await this.spawnWorker(inst, entry);
          } else {
            const load = async () => {
              const mod = await import(pathToFileURL(entry).href);
              return mod.default ?? mod;
            };
            const handler = inst.manifest.handler_style === 'vercel-shim'
              ? await this.serialized(() => this.withEnv(inst, load))
              : await load();
            if (typeof handler !== 'function')
              return jsonResponse(502, { ok: false, error:
                'module does not export a handler function' });
            inst.handler = handler;
          }
        } catch (e) {
          this.log('load_failed', { tenant: name, env,
            error: `${e.name}: ${e.message}` });
          return jsonResponse(502, { ok: false, error:
            `module import failed: ${e.name}: ${e.message}` });
        }
        inst.coldStarts += 1;
        inst.loadedAt = this.now();
        inst.hitsSinceLoad = 0;
        inst.importMs = Math.round((this.now() - t0) * 10000) / 10;
        this.log('load', { tenant: name, env, cap_mb: need,
          isolation: inst.manifest.isolation,
          import_ms: inst.importMs });
        return null;
      })();
      inst.loading = loadPromise;
      const refusal = await loadPromise;
      inst.loading = null;
      if (refusal) return { refusal };
    }
    inst.refcount += 1;
    inst.hits += 1;
    inst.hitsSinceLoad += 1;
    inst.lastHit = this.now();
    return { inst };
  }

  release(inst) {
    inst.refcount = Math.max(0, inst.refcount - 1);
    inst.lastHit = this.now();
  }

  serialized(fn) {
    const run = this.queue.then(fn);
    const tail = run.catch(() => {});
    this.queue = tail;
    tail.then(() => { if (this.queue === tail) this.queue = Promise.resolve(); });
    return run;
  }

  ctxFor(inst, info = {}) {
    const ecfg = inst.manifest.envs[inst.env] || {};
    return { tenant: inst.name, env: inst.env,
      clientIp: info.client_ip || null,
      vars: this.instanceVars(inst),
      dataDir: ecfg.data_dir || null, secretDir: ecfg.secret_dir || null,
      contentDir: ecfg.content_dir || null,
      pin: (reason, opts) => this.pin(inst, reason, opts),
      property: info.property || null,
      modulesDir: info.modules_dir || null,
      manifests: () => [...this.manifests.values()],
      manifestOf: (n) => this.manifestOf(n),
      enrichments: (pt) => this.enrichments(pt),
      enrich: (pt, fn, fb) => this.enrich(pt, fn, fb),
      loadExtension: (n) => this.loadExtension(n, info.modules_dir),
      dispatchModule: (n, env2, info2) => this.dispatch(n, env2, info2),
      // ctx.log(msg[, level[, kind[, fields]]]): local line +
      // central producer; failure-shaped messages default
      // error, rest info. unkinded lines default to
      // <module>.log (tenant.log retired 2026-12-31); call
      // sites name a real <module>.<event> kind.
      log: (msg, level, kind, fields = {}) => {
        this.log('tenant', { tenant: inst.name, env: inst.env, msg });
        this.forwardLog(inst.name,
          level || (/\b(failed|error)\b/i.test(String(msg))
            ? 'error' : 'info'),
          kind || `${inst.name}.log`, msg,
          { env: inst.env, ...fields });
      },
      accounting: () => this.accounting() };
  }

  // info: {method, path (with tenant prefix), search, headers
  // (plain object, lowercase), body: Buffer|null, client_ip,
  // header_timeout_s, body_timeout_s}
  // returns Response, or null when isolation cannot serve here
  // (caller proxies to the module's existing host).
  async dispatch(name, env, info) {
    const manifest = this.manifests.get(name);
    if (!manifest || !this.canServe(name)) return null;
    if (!ENVS.includes(env))
      return jsonResponse(403, { ok: false, error:
        `unknown env assertion '${env}'; refusing` });
    const { inst, refusal } = await this.acquire(name, env);
    if (refusal) return refusal;
    let released = false;
    const releaseOnce = () => {
      if (!released) { released = true; this.release(inst); }
    };
    try {
      const strip = manifest.strip_prefix ?? `/${name}`;
      const inner = (strip && info.path.startsWith(strip)
        ? info.path.slice(strip.length) || '/' : info.path)
        + (info.search || '');
      const headerTimeoutS = info.header_timeout_s
        ?? manifest.timeouts?.header_s ?? null;
      const bodyTimeoutS = info.body_timeout_s
        ?? manifest.timeouts?.body_s ?? null;
      let cancelFn = null;
      const produce = async () => {
        if (manifest.isolation === 'worker') {
          const w = this.dispatchWorker(inst, inner, info);
          cancelFn = w.cancel;
          let head;
          try {
            head = await w.headPromise;
          } catch (e) {
            w.cleanup();
            throw e;
          }
          const hdrs = new Headers();
          for (const [k, v] of head.headers) hdrs.append(k, v);
          return new Response(
            info.method === 'HEAD' ? null : w.body,
            { status: head.status, headers: hdrs });
        }
        if (manifest.handler_style === 'vercel-shim')
          return this.serialized(() =>
            this.withEnv(inst, () => this.driveShim(inst, inner, info)));
        const headers = { ...info.headers };
        delete headers['x-casu-tenant']; delete headers['x-casu-env'];
        const req = new Request(`http://modules.local${inner}`, {
          method: info.method, headers,
          body: info.body && info.body.length
            && info.method !== 'GET' && info.method !== 'HEAD'
            ? info.body : undefined });
        const res = await inst.handler(req, this.ctxFor(inst, info));
        if (!(res instanceof Response))
          return jsonResponse(502, { ok: false, error:
            'native module handler did not return a Response' });
        return res;
      };
      let res;
      if (headerTimeoutS) {
        let timer = null;
        const timedOut = Symbol('header-timeout');
        res = await Promise.race([produce(), new Promise((r) => {
          timer = setTimeout(() => r(timedOut), headerTimeoutS * 1000);
        })]).finally(() => clearTimeout(timer));
        if (res === timedOut) {
          // worker: tell it the client left (drain parity).
          // in-process: handler keeps running orphaned, named.
          cancelFn?.();
          this.log('header_timeout', { tenant: name, env,
            header_timeout_s: headerTimeoutS });
          releaseOnce();
          return jsonResponse(502, { ok: false, error:
            `module header timeout after ${headerTimeoutS}s` });
        }
      } else {
        res = await produce();
      }
      // secrets read/denied seam (kinds-only): the registry
      // handler has no read ctx.log and its code is another
      // repo; host dispatch status is the safe seam. outcome
      // only — no path, query, name, or value ever leaves.
      if (name === 'secrets' && info.method === 'GET'
          && !/\/(healthz|\.deploy-token|robots\.txt|og\.png)$/
            .test(info.path)) {
        if (res.status === 200)
          this.forwardLog('secrets', 'info', 'secrets.read',
            'secrets read', { env, outcome: 'ok' });
        else if (res.status === 401 || res.status === 403)
          this.forwardLog('secrets', 'warning', 'secrets.denied',
            'secrets denied',
            { env, outcome: `status-${res.status}` });
      }
      if (!res.body) { releaseOnce(); return res; }
      // hold the refcount until the body finishes/cancels/errors
      // (streaming generation outlives dispatch), and bound body
      // inactivity when declared: truncation stays visible.
      const reader = res.body.getReader();
      const wrapped = new ReadableStream({
        async pull(controller) {
          let timer = null;
          try {
            const read = reader.read();
            const { done, value } = bodyTimeoutS
              ? await Promise.race([read, new Promise((_, rej) => {
                  timer = setTimeout(() => {
                    cancelFn?.();
                    rej(new Error('body inactivity timeout'));
                  }, bodyTimeoutS * 1000);
                })])
              : await read;
            if (done) { controller.close(); releaseOnce(); }
            else controller.enqueue(value);
          } catch (e) {
            controller.error(e);
            releaseOnce();
          } finally {
            if (timer) clearTimeout(timer);
          }
        },
        cancel() {
          cancelFn?.();
          reader.cancel().catch(() => {});
          releaseOnce();
        },
      });
      return new Response(wrapped,
        { status: res.status, headers: res.headers });
    } catch (e) {
      releaseOnce();
      // handler-failure seam: a tenant handler throw was a
      // silent 502 central-side before 2026-12-31.
      this.forwardLog(name, 'error', `${name}.handler_failed`,
        `${name} handler failed: ${e.name}: ${e.message}`,
        { env, error: `${e.name}: ${e.message}` });
      return jsonResponse(502, { ok: false, error:
        `module handler failed: ${e.name}: ${e.message}` });
    }
  }

  close() {
    for (const inst of this.instances.values()) {
      if (inst.worker) {
        try { inst.worker.terminate(); } catch { /* gone */ }
        inst.worker = null;
      }
      inst.handler = null;
    }
  }

  // buffered vercel-shim drive, node_host.mjs parity.
  async driveShim(inst, inner, info) {
    const headers = { ...info.headers };
    delete headers['x-casu-tenant']; delete headers['x-casu-env'];
    const url = new URL(inner, 'http://localhost');
    const req = { method: info.method, url: inner, headers,
      query: Object.fromEntries(url.searchParams) };
    if (info.body && info.body.length) {
      req.body = info.body;
      if ((headers['content-type'] || '').includes('application/json')) {
        try { req.body = JSON.parse(info.body.toString('utf8')); } catch {}
      }
    }
    const out = { status: 200, headers: [], chunks: [] };
    const sendImpl = (data) => {
      out.chunks.push(Buffer.isBuffer(data)
        ? data : Buffer.from(String(data ?? '')));
      return res;
    };
    const res = {
      get statusCode() { return out.status; },
      set statusCode(code) { out.status = code; },
      headersSent: false, writableEnded: false,
      setHeader(k, v) { out.headers.push([k, String(v)]); return res; },
      writeHead(code, hdrs) {
        out.status = code;
        for (const [k, v] of Object.entries(hdrs || {})) res.setHeader(k, v);
        return res;
      },
      write(data) {
        if (data !== undefined)
          out.chunks.push(Buffer.isBuffer(data)
            ? data : Buffer.from(String(data)));
        return true;
      },
      getHeader(k) {
        const hit = out.headers.find(
          ([h]) => h.toLowerCase() === k.toLowerCase());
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
    await inst.handler(req, res);
    const hdrs = new Headers();
    for (const [k, v] of out.headers) hdrs.append(k, v);
    return new Response(
      info.method === 'HEAD' ? null : Buffer.concat(out.chunks),
      { status: out.status, headers: hdrs });
  }

  accounting() {
    const now = this.now();
    const mem = process.memoryUsage();
    return { ok: true, host: 'bun-module-host',
      hot_cap_mb: this.hotCapMb, idle_ttl_s: this.idleTtlS,
      resident_cap_mb: this.residentCapMb(),
      uptime_s: Math.round(now - this.startedAt),
      process: { rss_kb: Math.round(mem.rss / 1024),
        heap_used_kb: Math.round(mem.heapUsed / 1024) },
      modules: [...this.manifests.values()]
        .sort((a, b) => a.name.localeCompare(b.name))
        .map((m) => ({ name: m.name, isolation: m.isolation,
          cap_mb: m.cap_mb, handler_style: m.handler_style })),
      tenants: [...this.instances.values()]
        .sort((a, b) => `${a.name}/${a.env}`.localeCompare(`${b.name}/${b.env}`))
        .map((inst) => ({ tenant: inst.name, env: inst.env,
          cap_mb: inst.manifest.cap_mb, resident: this.resident(inst),
          worker: Boolean(inst.worker),
          pinned: inst.pinned, refcount: inst.refcount,
          pins: this.activePins(inst).map((pin) => ({
            reason: pin.reason,
            acquired_s_ago: Math.round((now - pin.acquiredAt) * 10) / 10,
            expires_in_s: Math.round((pin.expiresAt - now) * 10) / 10 })),
          hits: inst.hits, hits_since_load: inst.hitsSinceLoad,
          cold_starts: inst.coldStarts, evictions: inst.evictions,
          last_evict_reason: inst.lastEvictReason,
          import_ms: inst.importMs,
          resident_s: inst.loadedAt === null ? null
            : Math.round((now - inst.loadedAt) * 10) / 10,
          idle_s: inst.lastHit === null ? null
            : Math.round((now - inst.lastHit) * 10) / 10,
          data_dir: (inst.manifest.envs[inst.env] || {}).data_dir || null })) };
  }
}
