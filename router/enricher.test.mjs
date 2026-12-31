// enricher contract + admin/store modules (specs/enricher-modules.md)
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { createHash } from 'node:crypto';
import { ModuleHost, enumerateModules, validateManifest }
  from './modules.mjs';
import { doctorEstate, estateEnumeration } from './estate.mjs';

const here = path.dirname(new URL(import.meta.url).pathname);
const modulesDir = path.join(here, 'modules');
const sha = (s) => createHash('sha256').update(s).digest('hex');
const SESSION_TOKEN = 'test-property-session-token';
const CSRF = 'test-csrf-token';
const cookie = `__Host-estate_admin_session=${SESSION_TOKEN}`;
const oldCookie = `admin_session=${sha('session:' + sha('test-passcode'))}`;

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'enricher-'));
  const dbPath = path.join(dir, 'paste.db');
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE pastes(id TEXT PRIMARY KEY, slug TEXT, title TEXT,
    language TEXT, body TEXT, created_at INTEGER, expires_at INTEGER,
    burn INTEGER, disabled_at INTEGER, deleted_at INTEGER, creator TEXT,
    view_count INTEGER, last_viewed_at INTEGER, secret_flag TEXT);
    CREATE TABLE api_tokens(name TEXT PRIMARY KEY, hash TEXT, scopes TEXT,
    created_at INTEGER, expires_at INTEGER, revoked_at INTEGER);
    CREATE TABLE undeclared_notes(id INTEGER PRIMARY KEY, note TEXT);
    CREATE VIEW paste_titles AS SELECT id, title FROM pastes;`);
  db.query('INSERT INTO undeclared_notes VALUES (?,?)')
    .run(1, 'discovered-row');
  db.query('INSERT INTO pastes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run('abc12345', null, 'hello', 'text', 'SECRET-BODY', 1, null, 0,
      null, null, 'test', 3, null, null);
  db.query('INSERT INTO api_tokens VALUES (?,?,?,?,?,?)')
    .run('tcpbot', 'TOKEN-HASH-VALUE', 'create', 1, null, null);
  db.close();
  return { dir, dbPath };
}

async function hostWith(fx) {
  const manifests = await enumerateModules(modulesDir);
  for (const m of manifests) {
    if (m.name === 'paste') m.envs.prod.data_dir = fx.dir;
    if (m.name === 'admin' || m.name === 'store') {
      m.envs.prod.data_dir = fx.dir;
      m.envs.prod.env_file = null;
      m.envs.prod.vars = {
        AUTH_CLIENT_ESTATE_ADMIN_SECRET: 'test-secret' };
    }
  }
  // seed a property session as the oidc callback would
  const now = Math.floor(Date.now() / 1000);
  fs.writeFileSync(path.join(fx.dir, 'oidc-sessions.json'),
    JSON.stringify({ [sha(SESSION_TOKEN)]: {
      principal_id: 'pr_test', username: 'oz',
      scopes: ['estate:admin:read', 'estate:admin:write',
        'estate:store:read', 'estate:store:write'],
      csrf: CSRF, created_at: now, expires_at: now + 86400,
      introspected_at: now } }));
  return new ModuleHost(manifests, { log: () => {} });
}
const info = (p, extra = {}) => ({ method: 'GET', path: p, search: '',
  headers: { cookie }, body: null, modules_dir: modulesDir,
  property: 'paste', ...extra });

test('enricher contract: precedence, fallback, broken degrades', async () => {
  const host = new ModuleHost([
    validateManifest({ name: 'a', entry: 'x', cap_mb: 1,
      envs: { prod: {} }, enriches: [{ point: 'og', precedence: 1 }] }, 'a'),
    validateManifest({ name: 'b', entry: 'x', cap_mb: 1,
      envs: { prod: {} }, enriches: [{ point: 'og', precedence: 5 }] }, 'b'),
  ], { log: () => {} });
  expect(host.enrichments('og').map((e) => e.module)).toEqual(['b', 'a']);
  expect(await host.enrich('og', async (e) => {
    if (e.module === 'b') throw new Error('broken');
    return e.module;
  }, 'fallback')).toBe('a');
  expect(await host.enrich('og', async () => null, 'fallback'))
    .toBe('fallback');
});

test('doctor: nonexistent point, conflict, unfilled required', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'doctor-'));
  const mk = (name, extra) => {
    fs.mkdirSync(path.join(dir, name));
    fs.writeFileSync(path.join(dir, name, 'manifest.js'),
      `export default ${JSON.stringify({ name, entry: 'x.js',
        cap_mb: 1, hosts: ['h'], paths: ['/'], operations: ['GET /'],
        env_needs: [], notes: 'n',
        envs: { prod: { data_dir: '/tmp' } }, ...extra })};`);
  };
  mk('one', { enriches: [{ point: 'nope' }],
    injection_points: [{ name: 'mine', required: true }] });
  mk('two', { enriches: [{ point: 'og', precedence: 0 }] });
  mk('three', { enriches: [{ point: 'og', precedence: 0 }] });
  const flags = await doctorEstate(dir);
  const details = flags.filter((f) => f.kind === 'estate-enricher')
    .map((f) => f.detail).join(' | ');
  expect(details).toContain('nonexistent injection point');
  expect(details).toContain('precedence conflict');
  expect(details).toContain('unfilled');
});

test('real tree: doctor clean, themes enricher, enumeration', async () => {
  expect(await doctorEstate(modulesDir)).toEqual([]);
  const en = await estateEnumeration(modulesDir);
  const themes = en.modules.find((m) => m.name === 'themes');
  expect(themes.enriches[0].point).toBe('catalogue');
  const paste = en.modules.find((m) => m.name === 'paste');
  expect(paste.store.tables.map((t) => t.name))
    .toEqual(['pastes', 'api_tokens']);
  expect(paste.admin.extension).toBe('paste/admin.js');
  expect(en.modules.some((m) => m.name === 'admin')).toBe(true);
  expect(en.modules.some((m) => m.name === 'store')).toBe(true);
});

test('store: auth, browse all columns/rows as stored, writable audit', async () => {
  const fx = fixture();
  const host = await hostWith(fx);
  let res = await host.dispatch('store', 'prod',
    info('/admin/store', { headers: {} }));
  expect(res.status).toBe(303); // redirect to IdP authorize
  expect(res.headers.get('location'))
    .toContain('auth.casuconsulto.click/authorize');
  // old oz-session cookie refused (never accepted again)
  res = await host.dispatch('store', 'prod',
    info('/admin/store', { headers: { cookie: oldCookie } }));
  expect(res.status).toBe(303);
  res = await host.dispatch('store', 'prod', info('/admin/store'));
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('pastes');
  res = await host.dispatch('store', 'prod', info('/admin/store',
    { search: '?property=paste&table=pastes' }));
  const html = await res.text();
  expect(html).toContain('hello');
  // authed admin sees all rows/columns as stored (oz, 2026-12-30)
  expect(html).toContain('SECRET-BODY');
  res = await host.dispatch('store', 'prod', info('/admin/store',
    { search: '?property=paste&table=api_tokens' }));
  expect(await res.text()).toContain('TOKEN-HASH-VALUE');
  // schema discovery (phpmyadmin prior art): undeclared table and
  // view are listed and browsable, read-only by default
  res = await host.dispatch('store', 'prod', info('/admin/store'));
  const listHtml = await res.text();
  expect(listHtml).toContain('undeclared_notes');
  expect(listHtml).toContain('paste_titles');
  res = await host.dispatch('store', 'prod', info('/admin/store',
    { search: '?property=paste&table=undeclared_notes' }));
  expect(res.status).toBe(200);
  expect(await res.text()).toContain('discovered-row');
  const formU = new URLSearchParams({ csrf: CSRF, action: 'delete-row',
    table: 'undeclared_notes', pk: 'id', pk_value: '1' });
  res = await host.dispatch('store', 'prod', info('/admin/store',
    { method: 'POST', headers: { cookie,
        'content-type': 'application/x-www-form-urlencoded' },
      body: Buffer.from(formU.toString()) }));
  expect(res.status).toBe(403);
  // read-only table mutation refused
  const form = new URLSearchParams({ csrf: CSRF, action: 'delete-row',
    table: 'api_tokens', pk: 'name', pk_value: 'tcpbot' });
  res = await host.dispatch('store', 'prod', info('/admin/store',
    { method: 'POST', headers: { cookie,
        'content-type': 'application/x-www-form-urlencoded' },
      body: Buffer.from(form.toString()) }));
  expect(res.status).toBe(403);
  // writable delete + audit, no values in audit
  const form2 = new URLSearchParams({ csrf: CSRF, action: 'delete-row',
    table: 'pastes', pk: 'id', pk_value: 'abc12345' });
  res = await host.dispatch('store', 'prod', info('/admin/store',
    { method: 'POST', headers: { cookie,
        'content-type': 'application/x-www-form-urlencoded' },
      body: Buffer.from(form2.toString()) }));
  expect(res.status).toBe(303);
  const audit = fs.readFileSync(
    path.join(fx.dir, 'admin-audit.jsonl'), 'utf8');
  expect(audit).toContain('delete-row');
  expect(audit).toContain('pr_test');
  expect(audit).not.toContain('SECRET-BODY');
  host.close();
});

test('admin: paste extension list/disable/retitle, audited', async () => {
  const fx = fixture();
  const host = await hostWith(fx);
  let res = await host.dispatch('admin', 'prod', info('/admin'));
  const html = await res.text();
  expect(res.status).toBe(200);
  expect(html).toContain('abc12345');
  expect(html).not.toContain('SECRET-BODY');
  expect(html).not.toContain('TOKEN-HASH-VALUE');
  const post = async (fields) => host.dispatch('admin', 'prod',
    info('/admin', { method: 'POST',
      headers: { cookie,
        'content-type': 'application/x-www-form-urlencoded' },
      body: Buffer.from(new URLSearchParams(fields).toString()) }));
  res = await post({ csrf: CSRF, section: 'pastes', action: 'disable', id: 'abc12345' });
  expect(res.status).toBe(303);
  res = await post({ csrf: CSRF, section: 'pastes', action: 'retitle',
    id: 'abc12345', title: 'renamed' });
  expect(res.status).toBe(303);
  const db = new Database(fx.dbPath, { readonly: true });
  const row = db.query('SELECT title, disabled_at FROM pastes').get();
  db.close();
  expect(row.title).toBe('renamed');
  expect(row.disabled_at).toBeGreaterThan(0);
  const audit = fs.readFileSync(
    path.join(fx.dir, 'admin-audit.jsonl'), 'utf8');
  expect(audit).toContain('paste.disable');
  expect(audit).not.toContain('renamed');
  host.close();
});
