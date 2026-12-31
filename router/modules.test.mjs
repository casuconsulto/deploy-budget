// slice 2 module host tests: enumeration, manifest validation,
// native + vercel-shim dispatch, env partition serialization,
// isolation honored (proxied), accounting, eviction, hot cap,
// router integration. run: bun test router/modules.test.mjs
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { ModuleHost, enumerateModules, validateManifest }
  from './modules.mjs';
import { createRouter } from './host-router-bun.mjs';

let root, modulesDir;
function writeModule(name, manifest, handlerSrc) {
  const dir = path.join(modulesDir, name);
  fs.mkdirSync(dir, { recursive: true });
  const entry = path.join(dir, 'handler.mjs');
  fs.writeFileSync(entry, handlerSrc);
  fs.writeFileSync(path.join(dir, 'manifest.js'),
    `export default ${JSON.stringify({ name, entry,
      envs: { prod: { data_dir: dir, vars: {} },
        preview: { data_dir: dir, vars: {} } }, ...manifest })};\n`);
  return dir;
}

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'modules-test-'));
  modulesDir = path.join(root, 'modules');
  // native handler: ctx vars, no process.env
  const nativeDir = writeModule('native1',
    { isolation: 'in-process', cap_mb: 12, handler_style: 'native' },
    `export default async (req, ctx) => Response.json({
       tenant: ctx.tenant, env: ctx.env, url: new URL(req.url).pathname,
       marker: ctx.vars.MARKER || null });`);
  // shim handler: reads process.env, records concurrency
  writeModule('shim1',
    { isolation: 'in-process', cap_mb: 12, handler_style: 'vercel-shim' },
    `let active = 0, maxActive = 0;
     export default async (req, res) => {
       active += 1; maxActive = Math.max(maxActive, active);
       await new Promise(r => setTimeout(r, 30));
       const seen = { marker: process.env.MARKER || null,
         foreign: process.env.FOREIGN_SECRET || null, maxActive,
         url: req.url, body: req.body || null };
       active -= 1;
       res.status(201).json(seen);
     };`);
  writeModule('shim2',
    { isolation: 'in-process', cap_mb: 12, handler_style: 'vercel-shim' },
    `export default async (req, res) =>
       res.json({ marker: process.env.MARKER || null });`);
  writeModule('pinned1',
    { isolation: 'process', cap_mb: 35, handler_style: 'vercel-shim',
      notes: 'timers/stream' },
    `export default async (req, res) => res.json({ nope: true });`);
  // per-env vars + secret files
  for (const [name, marker, secret] of [
      ['native1', 'native-prod', null],
      ['shim1', 'shim1-prod', null],
      ['shim2', 'shim2-prod', 'shh']]) {
    const dir = path.join(modulesDir, name);
    const m = JSON.parse(fs.readFileSync(
      path.join(dir, 'manifest.js'), 'utf8')
      .replace('export default ', '').replace(/;\n$/, ''));
    m.envs.prod.vars = { MARKER: marker };
    if (secret) {
      const ef = path.join(dir, 'prod.env');
      fs.writeFileSync(ef, `FOREIGN_SECRET=${secret}\n`);
      m.envs.prod.env_file = ef;
    }
    fs.writeFileSync(path.join(dir, 'manifest.js'),
      `export default ${JSON.stringify(m)};\n`);
  }
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const info = (p, extra = {}) => ({ method: 'GET', path: p, search: '',
  headers: {}, body: null, ...extra });

test('enumeration discovers manifests, sorted, validated', async () => {
  const ms = await enumerateModules(modulesDir);
  expect(ms.map(m => m.name)).toEqual(
    ['native1', 'pinned1', 'shim1', 'shim2']);
  expect(ms.find(m => m.name === 'pinned1').isolation).toBe('process');
});

test('manifest validation refuses bad shapes loud', () => {
  expect(() => validateManifest({ name: 'x' }, 'x')).toThrow();
  expect(() => validateManifest({ name: 'y', cap_mb: 1, entry: 'e',
    envs: { prod: {} }, isolation: 'vm' }, 'y')).toThrow(/isolation/);
  expect(() => validateManifest({ name: 'y', cap_mb: 1, entry: 'e',
    envs: { prod: {} } }, 'z')).toThrow(/directory/);
});

test('real manifests enumerate with named isolation', async () => {
  const ms = await enumerateModules(
    path.join(import.meta.dir, 'modules'));
  // subset, not equality: slices 3/4 add native manifests in
  // parallel; each slice's own tests pin its tenants.
  const byName = Object.fromEntries(ms.map(m => [m.name, m]));
  for (const [name, isolation] of Object.entries({
    daily: 'in-process', dashboard: 'in-process', hub: 'in-process',
    music: 'in-process', player: 'in-process', rng: 'in-process',
    themes: 'in-process', // pin/lease + content injection 2026-12-28
    blog: 'in-process', 'blog-web': 'in-process', // cads module removed 2026-12-31 (own bun units)
    discourse: 'in-process', ransom: 'in-process',
    'switch-writer': 'in-process', tasks: 'in-process', // slice 4
  })) expect(byName[name]?.isolation).toBe(isolation);
  const shim = ['daily', 'dashboard', 'hub', 'music', 'rng'];
  for (const m of ms) {
    if (shim.includes(m.name)) {
      expect(m.handler_style).toBe('vercel-shim');
      expect(m.envs.prod.data_dir).toContain(m.name);
    } else if (m.handler_style === 'native') {
      // native modules ship with the router (manifest-relative
      // index.js), except repo-owned modules declared by absolute
      // entry path per env (slice 5: aohell handler.js, casu
      // src/server.js js core).
      const entries = typeof m.entry === 'string'
        ? [m.entry] : Object.values(m.entry);
      for (const e of entries)
        expect(e === path.join(import.meta.dir, 'modules',
          m.name, 'index.js') || (path.isAbsolute(e)
          && e.endsWith('.js'))).toBe(true);
    }
  }
  expect(ms.find(m => m.name === 'player').notes).toContain('stream');
  expect(ms.find(m => m.name === 'themes').notes).toContain('chdir');
});

test('native dispatch: ctx, strip prefix, lazy cold start', async () => {
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {} });
  const r1 = await host.dispatch('native1', 'prod', info('/native1/hello'));
  expect(r1.status).toBe(200);
  expect(await r1.json()).toEqual({ tenant: 'native1', env: 'prod',
    url: '/hello', marker: 'native-prod' });
  await host.dispatch('native1', 'prod', info('/native1/hello'));
  const acct = host.accounting();
  const t = acct.tenants.find(x => x.tenant === 'native1' && x.env === 'prod');
  expect(t.cold_starts).toBe(1);
  expect(t.hits).toBe(2);
  expect(t.resident).toBe(true);
  expect(acct.modules.length).toBe(4);
});

test('shim dispatch: env applied, foreign secret scrubbed, serialized', async () => {
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {} });
  process.env.FOREIGN_SECRET = 'leaked-if-visible';
  const [a, b] = await Promise.all([
    host.dispatch('shim1', 'prod', info('/shim1/x', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: Buffer.from('{"n":1}') })),
    host.dispatch('shim1', 'prod', info('/shim1/y')),
  ]);
  delete process.env.FOREIGN_SECRET;
  const ja = await a.json(), jb = await b.json();
  expect(a.status).toBe(201);
  expect(ja.marker).toBe('shim1-prod');
  expect(ja.foreign).toBeNull(); // shim2's secret scrubbed
  expect(ja.body).toEqual({ n: 1 });
  expect(Math.max(ja.maxActive, jb.maxActive)).toBe(1); // serialized
  expect(process.env.MARKER).toBeUndefined(); // restored
});

test('isolation honored: process module returns null (proxied)', async () => {
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {} });
  expect(host.canServe('pinned1')).toBe(false);
  expect(await host.dispatch('pinned1', 'prod', info('/pinned1/x')))
    .toBeNull();
  expect(await host.dispatch('nope', 'prod', info('/nope/x'))).toBeNull();
});

test('refusals: unknown env, undeclared env', async () => {
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {} });
  expect((await host.dispatch('native1', 'staging', info('/native1/')))
    .status).toBe(403);
  const ms = await enumerateModules(modulesDir);
  ms.find(m => m.name === 'native1').envs = { prod: { vars: {} } };
  const host2 = new ModuleHost(ms, { log: () => {} });
  expect((await host2.dispatch('native1', 'preview', info('/native1/')))
    .status).toBe(403);
});

test('idle evict + hot cap admission', async () => {
  let now = 1000;
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {}, idle_ttl_s: 10, hot_cap_mb: 24,
      now: () => now });
  // consume bodies: refcount holds until stream done (slice 5)
  await (await host.dispatch('native1', 'prod', info('/native1/'))).text();
  await (await host.dispatch('shim1', 'prod', info('/shim1/'))).text();
  expect(host.residentCapMb()).toBe(24);
  // third module: coldest idle evicted to admit
  now += 1;
  await (await host.dispatch('shim2', 'prod', info('/shim2/'))).text();
  expect(host.residentCapMb()).toBe(24);
  const acct = host.accounting();
  expect(acct.tenants.some(t => t.evictions > 0
    && t.last_evict_reason === 'hot_cap')).toBe(true);
  now += 100;
  expect(host.evictIdle().length).toBeGreaterThan(0);
  expect(host.residentCapMb()).toBe(0);
});

test('router integration: in-process vs proxied isolation', async () => {
  const upstreamHits = [];
  const upstream = http.createServer((q, s) => {
    upstreamHits.push(q.url);
    s.writeHead(200, { 'content-type': 'application/json' });
    s.end(JSON.stringify({ via: 'upstream', url: q.url,
      tenant: q.headers['x-casu-tenant'] }));
  });
  await new Promise(r => upstream.listen(0, '127.0.0.1', r));
  const upPort = upstream.address().port;
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {} });
  const cfg = { tenants: [], preview_labels: {}, preview_root: root,
    lazy_routes: [{ prefix: '/lazy-node',
      upstream: `http://127.0.0.1:${upPort}`,
      tenants: ['native1', 'pinned1'] }] };
  const server = createRouter(cfg, 0, host);
  const port = server.port;
  try {
    const r1 = await fetch(`http://127.0.0.1:${port}/lazy-node/native1/hello`);
    expect(r1.headers.get('x-module-host')).toBe('in-process');
    expect(r1.headers.get('x-served-from')).toBe('prod');
    expect((await r1.json()).url).toBe('/hello');
    expect(upstreamHits).toEqual([]);
    const r2 = await fetch(`http://127.0.0.1:${port}/lazy-node/pinned1/radio`);
    expect(r2.headers.get('x-module-host')).toBeNull();
    expect((await r2.json()).via).toBe('upstream');
    expect(upstreamHits).toEqual(['/pinned1/radio']);
    const r3 = await fetch(
      `http://127.0.0.1:${port}/__modules/accounting`);
    expect(r3.status).toBe(200);
    const acct = await r3.json();
    expect(acct.host).toBe('bun-module-host');
    expect(acct.tenants.find(t => t.tenant === 'native1' && t.env === 'prod').hits)
      .toBeGreaterThan(0);
  } finally {
    server.stop(true);
    upstream.close();
  }
});
