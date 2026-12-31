// generic enrollment (oz 2026-12-31): a module with no admin
// extension and no declared store still gets admin overview +
// datastore discovery (sqlite read-only, json view, secret-named
// json withheld, path traversal by id refused).
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { ModuleHost, enumerateModules } from './modules.mjs';
import { discoverStores } from './modules/_shared/discover.js';

const here = path.dirname(new URL(import.meta.url).pathname);
const modulesDir = path.join(here, 'modules');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const TOKEN = 'enroll-test-session';
const cookie = `__Host-estate_admin_session=${TOKEN}`;

async function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enroll-'));
  const data = path.join(dir, 'rng-data');
  fs.mkdirSync(path.join(data, 'sub'), { recursive: true });
  const db = new Database(path.join(data, 'sub', 'rolls.db'));
  db.exec('CREATE TABLE rolls(id INTEGER PRIMARY KEY, v TEXT)');
  db.query("INSERT INTO rolls VALUES (1,'discovered-roll')").run();
  db.close();
  fs.writeFileSync(path.join(data, 'state.json'),
    JSON.stringify({ mode: 'json-state' }));
  fs.writeFileSync(path.join(data, 'api-token.json'),
    JSON.stringify({ token: 'DO-NOT-SHOW' }));
  fs.writeFileSync(path.join(data, 'notes.txt'), 'x');
  const manifests = await enumerateModules(modulesDir);
  for (const m of manifests) {
    if (m.name === 'rng') { m.envs.prod.data_dir = data;
      delete m.admin; delete m.store; }
    if (m.name === 'admin' || m.name === 'store') {
      m.envs.prod.data_dir = dir; m.envs.prod.env_file = null;
      m.envs.prod.vars =
        { AUTH_CLIENT_ESTATE_ADMIN_SECRET: 'test-secret' };
    }
  }
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(dir, 'oidc-sessions.json'),
    JSON.stringify({ [sha(TOKEN)]: { principal_id: 'pr_test',
      username: 'oz', csrf: 'csrf',
      scopes: ['estate:admin:read', 'estate:admin:write',
        'estate:store:read', 'estate:store:write'],
      created_at: now, expires_at: now + 86400,
      introspected_at: now } }));
  return { dir, data, host: new ModuleHost(manifests,
    { log: () => {} }) };
}
const info = (p, extra = {}) => ({ method: 'GET', path: p,
  search: '', headers: { cookie }, body: null,
  modules_dir: modulesDir, property: 'rng', ...extra });

test('discover: sqlite+json found, secret-named withheld', async () => {
  const { data } = await fixture();
  const stores = discoverStores(
    { envs: { prod: { data_dir: data, vars: {} } } }, 'rng');
  expect(stores.map((s) => s.label)).toEqual(
    ['sub/rolls.db', 'api-token.json', 'state.json']);
  expect(stores.find((s) => s.label === 'api-token.json').withheld)
    .toBe(true);
  expect(stores.every((s) => !s.declared)).toBe(true);
});

test('admin+datastore serve undeclared module end to end', async () => {
  const { host } = await fixture();
  // property lists enroll every module
  let res = await host.dispatch('admin', 'prod',
    info('/admin', { property: null }));
  let html = await res.text();
  expect(html).toContain('enrolled');
  expect(html).toContain('rng');
  expect(html).toContain('generic');
  // generic admin overview for rng
  res = await host.dispatch('admin', 'prod', info('/admin'));
  html = await res.text();
  expect(res.status).toBe(200);
  expect(html).toContain('overview');
  expect(html).toContain('rng.casuconsulto.click');
  expect(html).toContain('sub/rolls.db');
  expect(html).not.toContain('DO-NOT-SHOW');
  // datastore landing lists discovered stores
  res = await host.dispatch('store', 'prod', info('/admin/store'));
  html = await res.text();
  expect(html).toContain('sub/rolls.db');
  expect(html).toContain('state.json');
  expect(html).toContain('content withheld');
  // discovered sqlite browsable read-only
  res = await host.dispatch('store', 'prod', info('/admin/store',
    { search: '?property=rng&db=sub%2Frolls.db&table=rolls' }));
  html = await res.text();
  expect(res.status).toBe(200);
  expect(html).toContain('discovered-roll');
  expect(html).toContain('read-only');
  // json view
  res = await host.dispatch('store', 'prod', info('/admin/store',
    { search: '?property=rng&file=state.json' }));
  expect(await res.text()).toContain('json-state');
  // secret-named json withheld
  res = await host.dispatch('store', 'prod', info('/admin/store',
    { search: '?property=rng&file=api-token.json' }));
  expect(res.status).toBe(403);
  expect(await res.text()).not.toContain('DO-NOT-SHOW');
  // id traversal refused (exact-match resolution only)
  res = await host.dispatch('store', 'prod', info('/admin/store',
    { search: '?property=rng&file=..%2Foidc-sessions.json' }));
  expect(res.status).toBe(404);
  host.close();
});
