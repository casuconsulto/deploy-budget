// slice 5 module tests: worker runner (streaming, header/body
// timeouts, cancel-drain, evict/restart, vars rotation,
// worker+shim proxied), real aohell (worker) + casu (in-process
// js core) manifests and dispatch through host + router with
// local entry overrides. run: bun test router/slice5-modules.test.mjs
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModuleHost, enumerateModules } from './modules.mjs';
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
const info = (p, extra = {}) => ({ method: 'GET', path: p, search: '',
  headers: {}, body: null, ...extra });

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'slice5-test-'));
  modulesDir = path.join(root, 'modules');
  const workerDir = writeModule('worker1',
    { isolation: 'worker', cap_mb: 15, handler_style: 'native',
      timeouts: { header_s: 5, body_s: 5, preview_header_s: 1 } },
    `import fs from 'node:fs';
     export default async (req, ctx) => {
       const url = new URL(req.url);
       if (url.pathname === '/slow-head') {
         if (ctx.env === 'preview')
           await new Promise(r => setTimeout(r, 2000));
         return Response.json({ env: ctx.env,
           marker: ctx.vars.MARKER || null });
       }
       if (url.pathname === '/stall-body') {
         return new Response(new ReadableStream({
           async start(c) {
             c.enqueue(new TextEncoder().encode('first'));
             await new Promise(r => setTimeout(r, 3000));
             c.enqueue(new TextEncoder().encode('late'));
             c.close();
           } }), { headers: { 'content-type': 'text/plain' } });
       }
       if (url.pathname === '/drain') {
         return new Response(new ReadableStream({
           async start(c) {
             c.enqueue(new TextEncoder().encode('chunk1-'));
             await new Promise(r => setTimeout(r, 200));
             c.enqueue(new TextEncoder().encode('chunk2'));
             if (ctx.vars.MARKER_FILE)
               fs.writeFileSync(ctx.vars.MARKER_FILE, 'drained-complete');
             c.close();
           } }), { headers: { 'content-type': 'text/plain' } });
       }
       return new Response(new ReadableStream({
         async start(c) {
           c.enqueue(new TextEncoder().encode(
             'w:' + ctx.tenant + '/' + ctx.env + ':'
             + (ctx.vars.MARKER || '-') + ':' + (ctx.clientIp || '-')));
           await new Promise(r => setTimeout(r, 60));
           c.enqueue(new TextEncoder().encode(':done'));
           c.close();
         } }), { headers: { 'content-type': 'text/plain',
           'x-worker': '1' } });
     };`);
  // marker from env_file (secret rotation seam), marker file var
  const m = JSON.parse(fs.readFileSync(
    path.join(workerDir, 'manifest.js'), 'utf8')
    .replace('export default ', '').replace(/;\n$/, ''));
  const ef = path.join(workerDir, 'prod.env');
  fs.writeFileSync(ef, 'MARKER=worker-secret-1\n');
  m.envs.prod.env_file = ef;
  m.envs.prod.vars = { MARKER_FILE: path.join(root, 'drained.txt') };
  m.envs.preview.vars = { MARKER: 'worker-preview' };
  fs.writeFileSync(path.join(workerDir, 'manifest.js'),
    `export default ${JSON.stringify(m)};\n`);
  writeModule('workershim',
    { isolation: 'worker', cap_mb: 12, handler_style: 'vercel-shim',
      notes: 'chdir wrapper' },
    `export default async (req, res) => res.json({ nope: true });`);
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

test('real slice5 manifests: aohell worker justified, casu js core', async () => {
  const ms = await enumerateModules(path.join(import.meta.dir, 'modules'));
  const byName = Object.fromEntries(ms.map((m) => [m.name, m]));
  const aohell = byName.aohell, casu = byName.casu;
  expect(aohell.isolation).toBe('worker');
  expect(aohell.handler_style).toBe('native');
  expect(aohell.cap_mb).toBe(15);
  expect(aohell.timeouts).toEqual(
    { header_s: 240, body_s: 240, preview_header_s: 30 });
  expect(aohell.notes).toContain('worker');
  expect(aohell.operations.length).toBeGreaterThan(0);
  expect(aohell.env_needs.some((n) => n.name === 'GROQ_API_KEY'
    && n.secret)).toBe(true);
  expect(casu.isolation).toBe('in-process');
  expect(casu.handler_style).toBe('native');
  expect(casu.cap_mb).toBe(30);
  expect(casu.strip_prefix).toBe('');
  expect(casu.entry.prod).toContain('src/server.js');
  expect(casu.envs.prod.vars.CASU_BASE).toBe('/casu');
  expect(casu.operations.length).toBeGreaterThan(0);
  const host = new ModuleHost(ms, { log: () => {} });
  expect(host.canServe('aohell')).toBe(true);
  expect(host.canServe('casu')).toBe(true);
  expect(host.canServe('themes')).toBe(true); // content injection in-process
  expect(host.canServe('player')).toBe(true); // pin/lease in-process
  host.close();
});

test('worker dispatch: streaming, ctx vars from env_file, client ip', async () => {
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {} });
  try {
    const res = await host.dispatch('worker1', 'prod',
      info('/worker1/hello', { client_ip: '9.9.9.9' }));
    expect(res.status).toBe(200);
    expect(res.headers.get('x-worker')).toBe('1');
    const reader = res.body.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value))
      .toBe('w:worker1/prod:worker-secret-1:9.9.9.9');
    let rest = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += new TextDecoder().decode(value);
    }
    expect(rest).toBe(':done');
    const acct = host.accounting();
    const t = acct.tenants.find(
      (x) => x.tenant === 'worker1' && x.env === 'prod');
    expect(t.resident).toBe(true);
    expect(t.worker).toBe(true);
    expect(t.cold_starts).toBe(1);
    // secret never landed in process env
    expect(process.env.MARKER).toBeUndefined();
  } finally { host.close(); }
});

test('worker+shim isolation honored: dispatch null (proxied)', async () => {
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {} });
  try {
    expect(host.canServe('workershim')).toBe(false);
    expect(await host.dispatch('workershim', 'prod',
      info('/workershim/x'))).toBeNull();
  } finally { host.close(); }
});

test('worker timeouts: header 502, body inactivity errors stream', async () => {
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {} });
  try {
    const slow = await host.dispatch('worker1', 'preview',
      info('/worker1/slow-head', { header_timeout_s: 0.2 }));
    expect(slow.status).toBe(502);
    expect((await slow.json()).error).toContain('header timeout');
    const stall = await host.dispatch('worker1', 'prod',
      info('/worker1/stall-body', { body_timeout_s: 0.2 }));
    expect(stall.status).toBe(200);
    let err = null, got = '';
    try {
      const reader = stall.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        got += new TextDecoder().decode(value);
      }
    } catch (e) { err = e; }
    expect(got).toBe('first');
    expect(err?.message).toContain('body inactivity timeout');
  } finally { host.close(); }
});

test('worker cancel drains handler to completion (canonize parity)', async () => {
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {} });
  try {
    const res = await host.dispatch('worker1', 'prod',
      info('/worker1/drain'));
    const reader = res.body.getReader();
    const first = await reader.read();
    expect(new TextDecoder().decode(first.value)).toBe('chunk1-');
    await reader.cancel();
    // worker keeps draining; marker lands after generation ends
    const marker = path.join(root, 'drained.txt');
    for (let i = 0; i < 50 && !fs.existsSync(marker); i++)
      await new Promise((r) => setTimeout(r, 50));
    expect(fs.readFileSync(marker, 'utf8')).toBe('drained-complete');
  } finally { host.close(); }
});

test('worker evict terminates, next hit cold-starts; vars rotation', async () => {
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {}, idle_ttl_s: 0.01 });
  try {
    let res = await host.dispatch('worker1', 'prod', info('/worker1/'));
    expect(await res.text()).toContain('worker-secret-1');
    await new Promise((r) => setTimeout(r, 30));
    expect(host.evictIdle()).toContain('worker1/prod');
    expect(host.residentCapMb()).toBe(0);
    // rotate secret in env_file; respawned worker sees new value
    const ef = path.join(modulesDir, 'worker1', 'prod.env');
    fs.writeFileSync(ef, 'MARKER=worker-secret-2-rotated\n');
    res = await host.dispatch('worker1', 'prod', info('/worker1/'));
    expect(await res.text()).toContain('worker-secret-2-rotated');
    const t = host.accounting().tenants.find(
      (x) => x.tenant === 'worker1' && x.env === 'prod');
    expect(t.cold_starts).toBe(2);
    expect(t.evictions).toBe(1);
    // rotation without eviction: vars re-posted to live worker
    fs.writeFileSync(ef, 'MARKER=worker-secret-3-live-rotation\n');
    res = await host.dispatch('worker1', 'prod', info('/worker1/'));
    expect(await res.text()).toContain('worker-secret-3-live-rotation');
  } finally { host.close(); }
});

// real aohell + casu entries from their repos, envs pointed at tmp
async function realSlice5Host() {
  const ms = await enumerateModules(path.join(import.meta.dir, 'modules'));
  const home = os.homedir();
  const aohell = structuredClone(ms.find((m) => m.name === 'aohell'));
  aohell.entry = {
    prod: path.join(home, 'workspace/aohell/aohell/handler.js'),
    preview: path.join(home, 'workspace/aohell/aohell/handler.js') };
  for (const env of ['prod', 'preview']) {
    aohell.envs[env] = {
      data_dir: path.join(root, `aohell-${env}`),
      secret_dir: path.join(root, `aohell-${env}-secrets`),
      vars: { AOHELL_DB: path.join(root, `aohell-${env}`, 'aohell.db'),
        AOHELL_ENV: env, AOHELL_FAKE_MODEL: '1',
        AOHELL_TOKEN_FILE: path.join(root, 'aohell-token') } };
  }
  const casu = structuredClone(ms.find((m) => m.name === 'casu'));
  casu.entry = {
    prod: path.join(home, 'workspace/casu/src/server.js'),
    preview: path.join(home, 'workspace/casu/src/server.js') };
  for (const env of ['prod', 'preview']) {
    casu.envs[env] = {
      data_dir: path.join(root, `casu-${env}`),
      secret_dir: path.join(root, `casu-${env}`),
      vars: { CASU_BASE: '/casu', CASU_HOST_LABEL: 'ec2',
        CASU_ENV: env, CASU_SCAN_ROOT: root,
        CASU_AUDIT_STORE: path.join(root, `casu-${env}-audit.jsonl`),
        CASU_REGISTRY_DOCTOR_FILE: path.join(root, 'rd.json'),
        CASU_DEPLOY_TOKEN_FILE: path.join(root, 'casu-token') } };
  }
  return new ModuleHost([aohell, casu],
    { log: () => {}, hot_cap_mb: 100 });
}

test('real aohell worker + casu in-process dispatch parity', async () => {
  const host = await realSlice5Host();
  try {
    let res = await host.dispatch('aohell', 'preview',
      info('/aohell/health'));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(
      { ok: true, env: 'preview', service: 'aohell' });
    res = await host.dispatch('aohell', 'preview',
      info('/aohell/_aohell/connect', { method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: Buffer.from(JSON.stringify(
          { target: 'zones', era: '1999' })) }));
    const fork = await res.json();
    expect(fork.url).toContain('/f/');
    res = await host.dispatch('aohell', 'preview',
      info(`/aohell${fork.url}`));
    expect(res.status).toBe(200);
    // depth-1 generation may era-leak (deterministic per key,
    // random fork): miss or leak, revisit is hit or leak redirect
    expect(['miss', 'leak']).toContain(res.headers.get('x-aohell-canon'));
    const body = await res.text();
    expect(body).toContain('dreamed by the fake model');
    res = await host.dispatch('aohell', 'preview',
      info(`/aohell${fork.url}`));
    if (res.status === 302) {
      res = await host.dispatch('aohell', 'preview',
        info(`/aohell${res.headers.get('location')}`));
    }
    expect(res.headers.get('x-aohell-canon')).toBe('hit');
    expect(await res.text()).toBe(body);
    // prod canon is a different db: same fork unknown there
    res = await host.dispatch('aohell', 'prod',
      info(`/aohell${fork.url}`));
    expect(res.status).toBe(404);
    await res.text();

    res = await host.dispatch('casu', 'prod', info('/casu/health'));
    expect(res.status).toBe(200);
    expect((await res.json()).env).toBe('prod');
    res = await host.dispatch('casu', 'preview',
      info('/casu/status.json'));
    const status = await res.json();
    expect(status.ok).toBe(true);
    expect(status.env).toBe('preview');
    expect(status.endpoints[0]).toBe('/casu/health');
    res = await host.dispatch('casu', 'prod',
      info('/casu/audit/run.json', { search: '?collectors=load' }));
    expect((await res.json()).results.load.ok).toBe(true);
  } finally { host.close(); }
});

test('router integration: worker header, casu strip, preview fallback', async () => {
  const host = await realSlice5Host();
  const cfg = { tenants: [], preview_labels: {}, preview_root: root,
    lazy_routes: [{ prefix: '/lazy-py',
      upstream: 'http://127.0.0.1:9', tenants: ['aohell', 'casu'],
      timeouts: { aohell: 240 }, strip_env_query: ['aohell'] }] };
  const server = createRouter(cfg, 0, host);
  try {
    let res = await fetch(
      `http://127.0.0.1:${server.port}/lazy-py/aohell/health`);
    expect(res.headers.get('x-module-host')).toBe('worker');
    expect((await res.json()).service).toBe('aohell');
    res = await fetch(
      `http://127.0.0.1:${server.port}/lazy-py/casu/health`);
    expect(res.headers.get('x-module-host')).toBe('in-process');
    expect((await res.json()).service).toBe('casu-server');
  } finally {
    server.stop(true);
    host.close();
  }

  // canonical-preview header budget: slow preview worker falls
  // back to prod instead of hanging (proxy parity, 30s on box)
  const slowHost = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {} });
  const cfg2 = { tenants: [], preview_labels: {}, preview_root: root,
    lazy_routes: [],
    host_tenants: [{ host: 'worker1.test', tenant: 'worker1',
      slug: 'worker1', lazy_shell: true, canonical_preview: true,
      no_store: true, timeout_s: 5, preview_timeout_s: 0.2,
      lazy_upstream: 'http://127.0.0.1:9' }] };
  const server2 = createRouter(cfg2, 0, slowHost);
  try {
    const res = await fetch(
      `http://127.0.0.1:${server2.port}/slow-head?env=preview`,
      { headers: { host: 'worker1.test' } });
    expect(res.headers.get('x-served-from')).toBe('prod-fallback');
    expect(res.headers.get('x-module-host')).toBe('worker');
    expect((await res.json()).env).toBe('prod');
  } finally {
    server2.stop(true);
    slowHost.close();
  }
});

test('loading worker is not hot-cap evicted mid-init', async () => {
  // regression 2026-12-31 aohell: worker resident at spawn with
  // refcount 0, another tenant's hot-cap admission evicted it,
  // init handshake hung to the 30s timeout before prod fallback.
  writeModule('slowworker',
    { isolation: 'worker', cap_mb: 15, handler_style: 'native' },
    `await new Promise(r => setTimeout(r, 400));
     export default async () => Response.json({ ok: 'slow' });`);
  writeModule('filler1',
    { isolation: 'in-process', cap_mb: 15, handler_style: 'native' },
    `export default async () => Response.json({ ok: 'filler' });`);
  const host = new ModuleHost(await enumerateModules(modulesDir),
    { log: () => {}, hot_cap_mb: 15 });
  try {
    const t0 = Date.now();
    const slow = host.dispatch('slowworker', 'prod',
      info('/slowworker/'));
    await new Promise(r => setTimeout(r, 50)); // init in flight
    const filler = await host.dispatch('filler1', 'prod',
      info('/filler1/'));
    // refused fast (hot cap, only resident is loading), not by
    // evicting the loading worker out from under its acquire.
    expect(filler.status).toBe(503);
    const res = await slow;
    expect(res.status).toBe(200);
    expect((await res.json()).ok).toBe('slow');
    expect(Date.now() - t0).toBeLessThan(5000);
  } finally {
    host.close();
  }
});
