// pin/lease + player/themes adapter tests (oz 2026-12-28).
// run: bun test router/pin-lease.test.mjs
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ModuleHost, enumerateModules } from './modules.mjs';

let root;
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'pin-test-'));
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

const info = (p, extra = {}) => ({ method: 'GET', path: p, search: '',
  headers: {}, body: null, ...extra });

function manifest(name, entry, extra = {}) {
  return { name, isolation: 'in-process', cap_mb: 10,
    handler_style: 'native', strip_prefix: `/${name}`, entry,
    envs: { prod: { data_dir: root, vars: {} } }, ...extra };
}

test('pin blocks idle + hot-cap evict, release allows, accounting shows', async () => {
  const entry = path.join(root, 'pinner.mjs');
  fs.writeFileSync(entry, `
    let handle = null;
    const handler = async (req, ctx) => {
      const p = new URL(req.url).pathname;
      if (p === '/pin') { handle = ctx.pin('radio-stream', { ttl_s: 60 });
        return Response.json({ pinned: true }); }
      if (p === '/release') { handle?.release(); handle = null;
        return Response.json({ released: true }); }
      return Response.json({ ok: true });
    };
    handler.dispose = () => { globalThis.__pinDisposed = true; };
    export default handler;`);
  let clock = 1000;
  const host = new ModuleHost([manifest('pinner', entry)],
    { idle_ttl_s: 10, now: () => clock, log: () => {} });
  let res = await host.dispatch('pinner', 'prod', info('/pinner/pin'));
  expect(res.status).toBe(200);
  await res.text();
  const acct = host.accounting();
  const tenant = acct.tenants.find((t) => t.tenant === 'pinner');
  expect(tenant.pins.length).toBe(1);
  expect(tenant.pins[0].reason).toBe('radio-stream');
  expect(host.inFlight()).toBeGreaterThan(0); // watchdog not-idle
  clock += 30; // idle ttl past, lease (60s) still live
  expect(host.evictIdle()).toEqual([]);
  expect(host.idleCandidates()).toEqual([]);
  res = await host.dispatch('pinner', 'prod', info('/pinner/release'));
  await res.text();
  clock += 100;
  expect(host.evictIdle()).toEqual(['pinner/prod']);
  expect(globalThis.__pinDisposed).toBe(true);
  host.close();
});

test('lease expiry frees eviction, renew extends', async () => {
  const entry = path.join(root, 'expirer.mjs');
  fs.writeFileSync(entry, `
    let handle = null;
    export default async (req, ctx) => {
      const p = new URL(req.url).pathname;
      if (p === '/pin') handle = ctx.pin('short', { ttl_s: 5 });
      if (p === '/renew') return Response.json({ ok: handle.renew() });
      return Response.json({ ok: true });
    };`);
  let clock = 2000;
  const host = new ModuleHost([manifest('expirer', entry)],
    { idle_ttl_s: 1, now: () => clock, log: () => {} });
  await (await host.dispatch('expirer', 'prod', info('/expirer/pin'))).text();
  clock += 4;
  const renew = await (await host.dispatch(
    'expirer', 'prod', info('/expirer/renew'))).json();
  expect(renew.ok).toBe(true);
  clock += 4; // past original expiry, inside renewed
  expect(host.evictIdle()).toEqual([]);
  clock += 10; // lease expired, crash guard
  expect(host.accounting().tenants[0].pins).toEqual([]);
  expect(host.evictIdle()).toEqual(['expirer/prod']);
  host.close();
});

test('hot cap: pinned never candidate, 503 when all pinned/in flight', async () => {
  const mk = (name) => {
    const entry = path.join(root, `${name}.mjs`);
    fs.writeFileSync(entry, `
      export default async (req, ctx) => {
        if (new URL(req.url).pathname === '/pin')
          ctx.pin('hold', { ttl_s: 600 });
        return Response.json({ ok: true });
      };`);
    return manifest(name, entry, { cap_mb: 10 });
  };
  const host = new ModuleHost([mk('aaa'), mk('bbb')],
    { hot_cap_mb: 15, log: () => {} });
  await (await host.dispatch('aaa', 'prod', info('/aaa/pin'))).text();
  const res = await host.dispatch('bbb', 'prod', info('/bbb/'));
  expect(res.status).toBe(503);
  host.close();
});

test('player adapter: radio pin lifecycle with fake tenant tree', async () => {
  const content = path.join(root, 'player-tenant');
  fs.mkdirSync(path.join(content, 'service'), { recursive: true });
  fs.mkdirSync(path.join(content, 'api', 'player'), { recursive: true });
  fs.writeFileSync(path.join(content, 'api', 'player', '_ssr.js'),
    'module.exports = { getLibrary: async () => ({}) };');
  fs.writeFileSync(path.join(content, 'service', 'player-api.js'), `
    exports.route = async (req, res) => {
      if (req.url.startsWith('/player/radio.mp3')) {
        res.setHeader('Content-Type', 'audio/mpeg');
        res.statusCode = 200;
        res.flushHeaders();
        res.write(Buffer.from('chunk1'));
        await new Promise((r) => res.once('close', r));
        return;
      }
      res.setHeader('Content-Type', 'application/json');
      res.status(200).send(JSON.stringify({ ok: true, url: req.url }));
    };`);
  const entry = new URL('./modules/player/index.js', import.meta.url).pathname;
  const m = manifest('player', entry, { cap_mb: 35 });
  m.envs.prod.content_dir = content;
  const host = new ModuleHost([m], { idle_ttl_s: 1, log: () => {} });
  const health = await host.dispatch('player', 'prod', info('/player/health'));
  expect(health.status).toBe(200);
  expect((await health.json()).ok).toBe(true);
  const radio = await host.dispatch('player', 'prod',
    info('/player/radio.mp3'));
  expect(radio.status).toBe(200);
  expect(radio.headers.get('content-type')).toBe('audio/mpeg');
  const reader = radio.body.getReader();
  const first = await reader.read();
  expect(new TextDecoder().decode(first.value)).toBe('chunk1');
  const pins = host.accounting().tenants[0].pins;
  expect(pins.length).toBe(1);
  expect(pins[0].reason).toBe('radio-stream');
  expect(host.evictIdle()).toEqual([]);
  await reader.cancel(); // listener leaves -> pin released
  await new Promise((r) => setTimeout(r, 20));
  expect(host.accounting().tenants[0].pins).toEqual([]);
  host.close();
});

test('themes adapter: content injection, no chdir, parity shape', async () => {
  const content = path.join(root, 'themes-tenant');
  fs.mkdirSync(path.join(content, 'api'), { recursive: true });
  fs.writeFileSync(path.join(content, 'api', 'router.js'), `
    export function route(pathname, root) {
      if (pathname === '/healthz')
        return { status: 200, contentType: 'application/json',
          body: JSON.stringify({ ok: true, root }) + '\\n', headers: {} };
      if (pathname === '/catalogue.json')
        return { status: 200, contentType: 'application/json',
          body: '{"themes":[]}\\n',
          headers: { 'Access-Control-Allow-Origin': '*' } };
      return { status: 404, contentType: 'text/plain',
        body: 'nope\\n', headers: {} };
    }
    export default () => {};`);
  const entry = new URL('./modules/themes/index.js', import.meta.url).pathname;
  const m = manifest('themes', entry, { cap_mb: 12 });
  m.envs.prod.content_dir = content;
  const host = new ModuleHost([m], { log: () => {} });
  const cwdBefore = process.cwd();
  const health = await host.dispatch('themes', 'prod', info('/themes/healthz'));
  expect(health.status).toBe(200);
  const body = await health.json();
  expect(body.ok).toBe(true);
  expect(body.root).toBe(content);
  const cat = await host.dispatch(
    'themes', 'prod', info('/themes/catalogue.json'));
  expect(cat.headers.get('access-control-allow-origin')).toBe('*');
  await cat.text();
  expect(process.cwd()).toBe(cwdBefore);
  host.close();
});

test('real manifests: player + themes in-process native', async () => {
  const dir = new URL('./modules', import.meta.url).pathname;
  const manifests = await enumerateModules(dir);
  for (const name of ['player', 'themes']) {
    const m = manifests.find((x) => x.name === name);
    expect(m.isolation).toBe('in-process');
    expect(m.handler_style).toBe('native');
    expect(m.envs.prod.content_dir).toContain(`/tenants/${name}/prod`);
    expect(m.pinned_envs).toEqual([]);
  }
});
