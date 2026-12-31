// slice 6: estate enumeration + doctor rules + watchdog policy.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { doctorEstate, estateEnumeration, normalizeOperation,
  recycleDecision } from './estate.mjs';
import { ModuleHost, enumerateModules } from './modules.mjs';
import { createRouter } from './host-router-bun.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const modulesDir = path.join(here, 'modules');

function fixture(modules) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'estate-'));
  for (const [name, files] of Object.entries(modules)) {
    fs.mkdirSync(path.join(dir, name), { recursive: true });
    for (const [file, text] of Object.entries(files))
      fs.writeFileSync(path.join(dir, name, file), text);
  }
  return dir;
}
const manifest = (name, extra = '') => `export default {
  name: '${name}', isolation: 'in-process', cap_mb: 8,
  strip_prefix: '/${name}', handler_style: 'native',
  entry: new URL('./index.js', import.meta.url).pathname,
  envs: { prod: { data_dir: '/tmp/${name}', vars: {} } },
  hosts: ['${name}.example'], paths: ['/${name}'],
  operations: ['GET /${name}/health'], env_needs: [],
  notes: 'fixture', ${extra} };`;
const handler = `export default async () => new Response('ok');`;

test('real manifests: doctor clean, enumeration complete', async () => {
  expect(await doctorEstate(modulesDir)).toEqual([]);
  const e = await estateEnumeration(modulesDir);
  expect(e.totals.modules).toBe(24); // +admin +store (enricher) +auth (unified auth slice 1)
  const paste = e.modules.find((m) => m.name === 'paste');
  expect(paste.host_dispatch).toBe(true);
  expect(paste.hosts).toEqual(['paste.casuconsulto.click']);
  expect(paste.operations.map((o) => o.name)).toContain('paste.create');
  // secret values never enter the enumeration
  expect(JSON.stringify(e)).not.toContain('PASTE_PASSCODE=');
  const blog = e.modules.find((m) => m.name === 'blog');
  expect(blog.operations[0].api).toEqual(
    { method: 'GET', path: '/blog/health' });
});

test('doctor: process.env ban in native tenant code', async () => {
  const dir = fixture({ alpha: { 'manifest.js': manifest('alpha'),
    'index.js': `export default async (req, ctx) =>
      new Response(process.env.SECRET);` } });
  const flags = await doctorEstate(dir);
  expect(flags.map((f) => f.kind)).toEqual(['estate-process-env']);
});

test('doctor: internals-import ban, _shared contract allowed', async () => {
  const dir = fixture({
    alpha: { 'manifest.js': manifest('alpha'),
      'index.js': `import x from '../beta/index.js';
        import y from '../_shared.mjs';
        export default async () => new Response('ok');` },
    beta: { 'manifest.js': manifest('beta'), 'index.js': handler },
  });
  fs.writeFileSync(path.join(dir, '_shared.mjs'), 'export default 1;');
  const flags = await doctorEstate(dir);
  expect(flags).toHaveLength(1);
  expect(flags[0].kind).toBe('estate-internals');
  expect(flags[0].detail).toContain('beta');
});

test('doctor: manifest completeness names every gap', async () => {
  const dir = fixture({ alpha: {
    'manifest.js': `export default { name: 'alpha',
      isolation: 'in-process', cap_mb: 8, handler_style: 'native',
      entry: '/tmp/x.js', envs: { prod: {} }, hosts: [], paths: [],
      operations: [] };`,
    'index.js': handler } });
  const flags = await doctorEstate(dir);
  expect(flags).toHaveLength(1);
  for (const gap of ['hosts', 'paths', 'operations', 'env_needs',
      'notes', 'envs.prod.data_dir'])
    expect(flags[0].detail).toContain(gap);
});

test('normalizeOperation refuses unknown shapes loud', () => {
  expect(() => normalizeOperation('health', 'x')).toThrow();
  expect(() => normalizeOperation({}, 'x')).toThrow();
  expect(normalizeOperation({ name: 'x.y' }, 'x').tier).toBe('read');
});

test('recycle policy: rss/uptime bounds, never in flight', () => {
  expect(recycleDecision({ rssMb: 200 })).toContain('rss');
  expect(recycleDecision({ rssMb: 200, inFlight: 1 })).toBeNull();
  expect(recycleDecision({ rssMb: 50, uptimeS: 90000 }))
    .toContain('uptime');
  expect(recycleDecision({ rssMb: 50, uptimeS: 10 })).toBeNull();
  expect(recycleDecision({ rssMb: 999, rssLimitMb: 0,
    uptimeS: 999999, uptimeLimitS: 0 })).toBeNull();
});

test('hot cap default is the retired hosts envelope (75+47)', async () => {
  const host = new ModuleHost(await enumerateModules(modulesDir));
  expect(host.hotCapMb).toBe(122);
  // aohell 15 + casu 30 and switch-writer 25 + ransom 20 both fit
  // with room resident — the slice 6 sizing call.
  expect(15 + 30).toBeLessThan(host.hotCapMb);
  expect(25 + 20).toBeLessThan(host.hotCapMb);
});

test('host_dispatch routes declared host, api face never captures',
  async () => {
    const dir = fixture({
      paste: { 'manifest.js': manifest('paste',
          `host_dispatch: true, hosts: ['paste.example'],`),
        'index.js': `export default async (req) =>
          new Response('paste:' + new URL(req.url).pathname);` },
      agenda: { 'manifest.js': manifest('agenda',
          `hosts: ['api.example'],`),
        'index.js': handler },
    });
    // fixture manifest() already sets hosts; later key wins in JS
    const host = new ModuleHost(await enumerateModules(dir));
    expect(host.moduleForHost('paste.example')).toBe('paste');
    expect(host.moduleForHost('api.example')).toBeNull();
    const cfg = { tenants: [], preview_labels: {}, lazy_routes: [],
      host_tenants: [], preview_root: '/tmp', token_file: null };
    const server = createRouter(cfg, 0, host);
    try {
      const r = await fetch(`http://127.0.0.1:${server.port}/abc123`,
        { headers: { host: 'paste.example' } });
      expect(await r.text()).toBe('paste:/abc123');
      expect(r.headers.get('x-module-host')).toBe('in-process');
    } finally { server.stop(true); host.close(); }
  });
