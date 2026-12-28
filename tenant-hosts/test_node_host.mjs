// lazy node tenant host: import-on-hit, env partition, hot cap,
// idle eviction. run: node --test tenant-hosts/test_node_host.mjs
import test from 'node:test';
import assert from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { LazyNodeHost } from './node_host.mjs';

const TENANT = `
module.exports = async (req, res) => {
  res.status(200).json({ env: process.env.CASU_ENV,
    token: process.env.TENANT_TOKEN || null,
    data: process.env.TENANT_DATA_DIR, url: req.url });
};
`;

function fixture(hotCap = 40, cfgExtra = {}, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lazy-node-'));
  const tenants = {};
  for (const name of ['alpha', 'beta']) {
    const dir = path.join(root, name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'router.js'), TENANT);
    const envs = {};
    for (const env of ['prod', 'preview']) {
      const secret = path.join(root, 'secrets', name, env);
      fs.mkdirSync(secret, { recursive: true });
      fs.writeFileSync(path.join(secret, '.env'),
        `TENANT_TOKEN=${name}-${env}-secret\n`);
      envs[env] = { data_dir: path.join(root, 'data', name, env),
        secret_dir: secret, env_file: path.join(secret, '.env'),
        vars: {} };
    }
    tenants[name] = { module: path.join(dir, 'router.js'),
      tenant_dir: dir, strip_prefix: `/${name}`, cap_mb: 12, envs };
  }
  fs.writeFileSync(path.join(root, '.deploy-token'), 'tok\n');
  const clock = { t: 1000 };
  const host = new LazyNodeHost(
    { host: 'test-host', port: 0, hot_cap_mb: hotCap, idle_ttl_s: 10,
      root_dir: root, token_file: path.join(root, '.deploy-token'),
      tenants, ...cfgExtra },
    () => clock.t, opts);
  return { host, clock, root };
}

const hit = (host, tenant = 'alpha', env = 'prod', url) =>
  host.dispatch('GET', url || `/${tenant}/api/thing?x=1`,
    { 'x-casu-tenant': tenant, 'x-casu-env': env }, Buffer.alloc(0));

test('import-on-hit and env partition', async () => {
  const { host } = fixture();
  let r = await hit(host);
  assert.strictEqual(r.status, 200);
  let got = JSON.parse(r.body);
  assert.strictEqual(got.env, 'prod');
  assert.strictEqual(got.token, 'alpha-prod-secret');
  assert.ok(got.data.endsWith('data/alpha/prod'));
  assert.strictEqual(got.url, '/api/thing?x=1');
  r = await hit(host, 'alpha', 'preview');
  got = JSON.parse(r.body);
  assert.strictEqual(got.token, 'alpha-preview-secret');
  assert.ok(got.data.endsWith('data/alpha/preview'));
  // process.env restored after the call
  assert.strictEqual(process.env.TENANT_TOKEN, undefined);
  const acct = host.accounting();
  assert.strictEqual(acct.resident_cap_mb, 24);
});

test('mismatch refusals import nothing', async () => {
  const { host } = fixture();
  assert.strictEqual(
    (await host.dispatch('GET', '/alpha/x', {}, Buffer.alloc(0))).status,
    403);
  assert.strictEqual((await hit(host, 'alpha', 'prod', '/beta/x')).status,
    403);
  const dev = await hit(host, 'alpha', 'dev');
  assert.strictEqual(dev.status, 403);
  assert.match(dev.body.toString(), /not declared/);
  assert.strictEqual((await hit(host, 'alpha', 'staging')).status, 403);
  assert.strictEqual(host.residentCapMb(), 0);
});

test('idle eviction drops require cache, next hit cold-starts', async () => {
  const { host, clock } = fixture();
  await hit(host);
  clock.t += 9;
  assert.deepStrictEqual(host.evictIdle(), []);
  clock.t += 2;
  assert.deepStrictEqual(host.evictIdle(), ['alpha/prod']);
  await hit(host);
  const alpha = host.accounting().tenants
    .find((t) => t.tenant === 'alpha' && t.env === 'prod');
  assert.strictEqual(alpha.cold_starts, 2);
  assert.strictEqual(alpha.evictions, 1);
});

test('hot cap evicts coldest idle', async () => {
  const { host, clock } = fixture(24);
  await hit(host, 'alpha', 'prod');
  clock.t += 1;
  await hit(host, 'beta', 'prod');
  clock.t += 1;
  await hit(host, 'alpha', 'preview');
  const resident = host.accounting().tenants
    .filter((t) => t.resident).map((t) => `${t.tenant}/${t.env}`).sort();
  assert.deepStrictEqual(resident, ['alpha/preview', 'beta/prod']);
  assert.ok(host.residentCapMb() <= 24);
});

test('concurrent tenants never observe each other env', async () => {
  const { host, root } = fixture();
  // slow tenant: reads env after an await; without host-wide
  // serialization the other tenant call would swap process.env.
  fs.writeFileSync(path.join(root, 'alpha', 'router.js'), `
module.exports = async (req, res) => {
  await new Promise((r) => setTimeout(r, 30));
  res.status(200).json({ token: process.env.TENANT_TOKEN });
};`);
  const [a, b] = await Promise.all([
    hit(host, 'alpha', 'prod'), hit(host, 'beta', 'preview')]);
  assert.strictEqual(JSON.parse(a.body).token, 'alpha-prod-secret');
  assert.strictEqual(JSON.parse(b.body).token, 'beta-preview-secret');
  assert.strictEqual(process.env.TENANT_TOKEN, undefined);
});

test('import sees instance env; per-env module paths separate state', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lazy-node-env-'));
  const envs = {};
  for (const env of ['prod', 'preview']) {
    const dir = path.join(root, 'gamma', env);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'router.js'), `
const atImport = process.env.TENANT_TOKEN;
let calls = 0;
module.exports = async (req, res) => {
  calls += 1;
  res.statusCode = 201;
  res.end(JSON.stringify({ atImport, calls }));
};`);
    const secret = path.join(root, 'secrets', env);
    fs.mkdirSync(secret, { recursive: true });
    fs.writeFileSync(path.join(secret, '.env'),
      `TENANT_TOKEN=gamma-${env}-secret\n`);
    envs[env] = { data_dir: path.join(root, 'data', env),
      secret_dir: secret, env_file: path.join(secret, '.env'),
      module: path.join(dir, 'router.js'), tenant_dir: dir, vars: {} };
  }
  const host = new LazyNodeHost(
    { host: 't', port: 0, hot_cap_mb: 40, idle_ttl_s: 10,
      root_dir: root, token_file: path.join(root, '.deploy-token'),
      tenants: { gamma: { cap_mb: 12, strip_prefix: '/gamma', envs } } },
    () => 1000);
  let r = await hit(host, 'gamma', 'prod');
  assert.strictEqual(r.status, 201);
  assert.deepStrictEqual(JSON.parse(r.body),
    { atImport: 'gamma-prod-secret', calls: 1 });
  r = await hit(host, 'gamma', 'preview');
  assert.deepStrictEqual(JSON.parse(r.body),
    { atImport: 'gamma-preview-secret', calls: 1 });
  r = await hit(host, 'gamma', 'prod');
  assert.strictEqual(JSON.parse(r.body).calls, 2);
});

test('adapter-overwritten res methods + chunk passthrough', async () => {
  // player shape (wave 3): tenant adapter overwrites
  // res.status/json/send and uses res.hasHeader; shim methods
  // must not recurse through the overwritten properties, and
  // streamed writes stay chunks (no whole-body concat).
  const { host, root } = fixture();
  const dir = path.join(root, 'alpha');
  fs.writeFileSync(path.join(dir, 'router.js'), `
module.exports = async (req, res) => {
  res.status = (c) => { res.statusCode = c; return res; };
  res.json = (o) => { if (!res.hasHeader('Content-Type'))
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify(o)); return res; };
  res.send = (b) => { res.end(b); return res; };
  if (req.url.startsWith('/stream')) {
    res.setHeader('Content-Type', 'text/plain');
    res.statusCode = 200;
    for (let i = 0; i < 100; i++) res.write('chunk' + i + ';');
    return res.end();
  }
  return res.status(200).json({ ok: true });
};`);
  let r = await hit(host);
  assert.strictEqual(r.status, 200);
  assert.deepStrictEqual(JSON.parse(r.body), { ok: true });
  r = await hit(host, 'alpha', 'prod', '/alpha/stream');
  assert.strictEqual(r.status, 200);
  assert.strictEqual(r.chunks.length, 100);
  assert.ok(r.body.toString().startsWith('chunk0;chunk1;'));
});

test('pinned tenant: preload, no eviction, secret scrub, stream', async () => {
  // wave 3b player shape: pinned prod preloads + warms, keeps
  // env permanently, streams long-lived without blocking the
  // host queue, and its secrets are scrubbed from foreign
  // tenant calls.
  const { host, root, clock } = fixture(47);
  const alpha = host.cfg.tenants.alpha;
  alpha.cap_mb = 35;
  alpha.pinned_envs = ['prod'];
  alpha.streaming_paths = ['/radio.mp3'];
  // rebuild instances with pinned config
  const { LazyNodeHost: H, makeServer } = await import('./node_host.mjs');
  fs.writeFileSync(path.join(root, 'alpha', 'router.js'), `
let warmed = false;
const handler = async (req, res) => {
  if (req.url.startsWith('/radio.mp3')) {
    res.setHeader('Content-Type', 'audio/mpeg');
    res.statusCode = 200;
    if (res.flushHeaders) res.flushHeaders();
    res.write('frame1;');
    await new Promise((r) => setTimeout(r, 60));
    res.write('frame2;');
    return res.end();
  }
  res.status(200).json({ warmed,
    token: process.env.TENANT_TOKEN || null });
};
handler.warm = async () => { warmed = true; };
module.exports = handler;`);
  fs.writeFileSync(path.join(root, 'beta', 'router.js'), `
module.exports = async (req, res) => {
  res.status(200).json({ own: process.env.TENANT_TOKEN || null,
    alphaSecret: process.env.ALPHA_ONLY || null });
};`);
  fs.writeFileSync(path.join(root, 'secrets', 'alpha', 'prod', '.env'),
    'TENANT_TOKEN=alpha-prod-secret\nALPHA_ONLY=pinned-secret\n');
  const host2 = new H(host.cfg, () => clock.t);
  assert.deepStrictEqual(host2.preloadPinned(), ['alpha/prod']);
  await new Promise((r) => setTimeout(r, 10));
  // pinned env applied permanently, warm ran
  assert.strictEqual(process.env.ALPHA_ONLY, 'pinned-secret');
  let r = await hit(host2, 'alpha', 'prod', '/alpha/health');
  assert.deepStrictEqual(JSON.parse(r.body),
    { warmed: true, token: 'alpha-prod-secret' });
  // foreign tenant: own secret present, pinned secret scrubbed,
  // restored after the call
  r = await hit(host2, 'beta', 'prod', '/beta/health');
  assert.deepStrictEqual(JSON.parse(r.body),
    { own: 'beta-prod-secret', alphaSecret: null });
  assert.strictEqual(process.env.ALPHA_ONLY, 'pinned-secret');
  // idle eviction never takes the pinned instance
  clock.t += 10000;
  assert.ok(!host2.evictIdle().includes('alpha/prod'));
  const acct = host2.accounting().tenants
    .find((t) => t.tenant === 'alpha' && t.env === 'prod');
  assert.strictEqual(acct.pinned, true);
  assert.strictEqual(acct.resident, true);
  // streaming passthrough over real http, concurrent foreign
  // call completes while the stream is held open
  const server = makeServer(host2);
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const port = server.address().port;
  try {
    const streamP = fetch(`http://127.0.0.1:${port}/alpha/radio.mp3`,
      { headers: { 'x-casu-tenant': 'alpha', 'x-casu-env': 'prod' } })
      .then(async (resp) => ({ status: resp.status,
        type: resp.headers.get('content-type'),
        body: await resp.text() }));
    await new Promise((res) => setTimeout(res, 20));
    const during = host2.accounting().tenants
      .find((t) => t.tenant === 'alpha' && t.env === 'prod');
    assert.strictEqual(during.streams, 1);
    r = await hit(host2, 'beta', 'prod', '/beta/health');
    assert.strictEqual(r.status, 200);
    const stream = await streamP;
    assert.strictEqual(stream.status, 200);
    assert.strictEqual(stream.type, 'audio/mpeg');
    assert.strictEqual(stream.body, 'frame1;frame2;');
    // non-pinned env streaming path takes buffered drive
    assert.strictEqual(host2.streamingInstance('/alpha/radio.mp3',
      { 'x-casu-tenant': 'alpha', 'x-casu-env': 'preview' }), null);
  } finally {
    server.close();
    delete process.env.ALPHA_ONLY;
    delete process.env.TENANT_TOKEN;
    delete process.env.CASU_TENANT;
    delete process.env.CASU_ENV;
    delete process.env.TENANT_DATA_DIR;
    delete process.env.TENANT_SECRET_DIR;
  }
});

test('load/evict logging + accounting fields', async () => {
  const lines = [];
  const { host, clock } = fixture(40, {}, { log: (l) => lines.push(JSON.parse(l)) });
  await hit(host);
  await hit(host);
  clock.t += 11;
  assert.deepStrictEqual(host.evictIdle(), ['alpha/prod']);
  const load = lines.find((l) => l.event === 'load');
  assert.strictEqual(load.tenant, 'alpha');
  assert.strictEqual(typeof load.heap_delta_kb, 'number');
  assert.strictEqual(typeof load.heap_mb, 'number');
  assert.deepStrictEqual(load.resident, ['alpha/prod']);
  const evict = lines.find((l) => l.event === 'evict');
  assert.strictEqual(evict.reason, 'idle');
  assert.strictEqual(evict.hits_since_load, 2);
  assert.ok(evict.cache_entries_dropped >= 1);
  const acct = host.accounting();
  assert.strictEqual(typeof acct.uptime_s, 'number');
  assert.strictEqual(acct.heap_thresholds_mb.evict, 80);
  assert.strictEqual(acct.heap_thresholds_mb.recycle, 96);
  assert.ok(acct.process.heap_total_kb > 0);
  const alpha = acct.tenants.find((t) => t.tenant === 'alpha' && t.env === 'prod');
  assert.strictEqual(alpha.last_evict_reason, 'idle');
  assert.deepStrictEqual(alpha.evictions_by_reason, { idle: 1 });
  assert.strictEqual(alpha.resident_s, null);
  assert.strictEqual(typeof alpha.import_heap_delta_kb, 'number');
});

test('heap pressure evicts idle non-pinned, grace stops thrash', async () => {
  // fake heap: 90mb while anything resident, 10mb empty —
  // pressure eviction must shed residents even though hot cap
  // (47) and idle ttl both say keep them (2026-12-28 shape).
  const lines = [];
  let hostRef;
  const heapUsedBytes = () => (hostRef && hostRef.residentCapMb() > 0
    ? 90 : 10) * 1048576;
  const { host, clock } = fixture(47,
    { idle_ttl_s: 100000 },
    { log: (l) => lines.push(JSON.parse(l)), heapUsedBytes });
  hostRef = host;
  await hit(host, 'alpha', 'prod');
  clock.t += 1;
  await hit(host, 'beta', 'prod');
  // admission into a hot heap already shed alpha (pressure),
  // even though cap 47 admits 12+12 without eviction.
  assert.deepStrictEqual(host.residentList(), ['beta/prod']);
  clock.t += 1;
  const evicted = host.evictIdle();
  assert.deepStrictEqual(evicted, ['beta/prod']);
  assert.strictEqual(host.residentCapMb(), 0);
  assert.ok(lines.some((l) => l.event === 'evict'
    && l.reason === 'heap_pressure'));
  // reload alpha inside the grace window: heap hot again, but
  // pressure eviction must not immediately thrash it back out.
  await hit(host, 'alpha', 'prod');
  clock.t += 5;
  assert.deepStrictEqual(host.evictIdle(), []);
  assert.strictEqual(host.residentCapMb(), 12);
  // after grace, pressure evicts again.
  clock.t += 601;
  assert.deepStrictEqual(host.evictIdle(), ['alpha/prod']);
});

test('max resident age evicts a continuously polled tenant', async () => {
  const { host, clock } = fixture(40,
    { idle_ttl_s: 100000, max_resident_s: 100 },
    { log: () => {} });
  await hit(host);
  clock.t += 50;
  await hit(host); // poll keeps idle fresh
  clock.t += 49;
  assert.deepStrictEqual(host.evictIdle(), []);
  clock.t += 2; // resident 101s, idle 51s
  assert.deepStrictEqual(host.evictIdle(), ['alpha/prod']);
  const alpha = host.accounting().tenants
    .find((t) => t.tenant === 'alpha' && t.env === 'prod');
  assert.strictEqual(alpha.last_evict_reason, 'max_resident');
});

test('reaper enforces hot cap as standing bound', async () => {
  const { host, clock } = fixture(40, { idle_ttl_s: 100000 },
    { log: () => {} });
  await hit(host, 'alpha', 'prod');
  clock.t += 1;
  await hit(host, 'beta', 'prod');
  assert.strictEqual(host.residentCapMb(), 24);
  host.hotCapMb = 12; // cap lowered under resident set
  assert.deepStrictEqual(host.evictIdle(), ['alpha/prod']);
  assert.strictEqual(host.residentCapMb(), 12);
});

test('recycle backstop: gated on idle, uptime, evictable tenants', async () => {
  const lines = [];
  const recycled = [];
  let hostRef;
  // heap stuck at 100mb no matter what evicts (pinned/host leak)
  const heapUsedBytes = () => 100 * 1048576;
  const { host, clock } = fixture(47,
    { idle_ttl_s: 100000, recycle_min_uptime_s: 3600 },
    { log: (l) => lines.push(JSON.parse(l)), heapUsedBytes,
      onRecycle: (info) => recycled.push(info) });
  hostRef = host;
  await hit(host, 'alpha', 'prod');
  // young process: no recycle even over threshold
  host.evictIdle();
  assert.deepStrictEqual(recycled, []);
  // old + idle + nothing left evictable: recycle fires once
  clock.t += 3601;
  host.evictIdle();
  assert.strictEqual(recycled.length, 1);
  assert.strictEqual(recycled[0].reason, 'heap');
  assert.ok(lines.some((l) => l.event === 'recycle'));
  host.evictIdle();
  assert.strictEqual(recycled.length, 1);
});

test('recycle never cuts in-flight work', async () => {
  const recycled = [];
  const { host, clock } = fixture(47,
    { idle_ttl_s: 100000, recycle_min_uptime_s: 10 },
    { log: () => {}, heapUsedBytes: () => 100 * 1048576,
      onRecycle: (info) => recycled.push(info) });
  await hit(host, 'alpha', 'prod');
  clock.t += 100;
  host.httpInFlight = 1;
  assert.strictEqual(host.maybeRecycle(), false);
  host.httpInFlight = 0;
  const inst = host.instances.get('alpha/prod');
  inst.refcount = 1;
  assert.strictEqual(host.maybeRecycle(), false);
  inst.refcount = 0;
  inst.streams = 1;
  assert.strictEqual(host.maybeRecycle(), false);
  inst.streams = 0;
  // alpha still resident+evictable: pressure path owns it first
  assert.strictEqual(host.maybeRecycle(), false);
  host.evictIdle(); // pressure-evicts alpha, then recycle gate opens
  assert.strictEqual(recycled.length, 1);
});
