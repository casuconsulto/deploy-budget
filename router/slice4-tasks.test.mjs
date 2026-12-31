// slice 4 parity: tasks bun module vs tasks-api app.py
// (fastapi, run from a /tmp venv — test tooling only) with
// separate fixture stores.
// unified-auth slice 2: the js module cut over to oidc
// (passcode + per-host passkey retired), the python tenant
// still speaks passcode/passkey — auth surfaces are js-only
// assertions now, parity holds for the bearer-token api.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import handler from './modules/tasks/index.js';
import { startPythonAsgi, both, ctxFor, tmpDir, normalize }
  from './slice4-testutil.mjs';

const PASS = 'fixture-pass';
const PASS_HASH = crypto.createHash('sha256').update(PASS)
  .digest('hex');
const READ = { authorization: 'Bearer fixture-read' };
const BRIDGE = { authorization: 'Bearer fixture-bridge' };
const OWNER = { cookie: '__Host-tasks_session=owner-token' };
const READER = { cookie: '__Host-tasks_session=reader-token' };
const CSRF = { 'x-csrf-token': 'fixture-csrf' };
const sha = (x) => crypto.createHash('sha256').update(x)
  .digest('hex');
let py, ctx, pyDir, jsDir;

beforeAll(async () => {
  pyDir = tmpDir('tasks-py');
  jsDir = tmpDir('tasks-js');
  // tenant tree copy without seed.json: python seed_if_empty
  // binds 15 values to 19 columns and crashes a fresh store
  // that has one; the js module fixes that (named deviation).
  const tree = tmpDir('tasks-tree');
  for (const f of ['app.py', 'passkey.py'])
    fs.copyFileSync(path.join(process.env.HOME, 'workspace',
      'tasks-api', f), path.join(tree, f));
  for (const d of [pyDir, jsDir])
    fs.writeFileSync(path.join(d, '.deploy-token'),
      'fixture-deploy\n');
  const shared = {
    TASKS_READ_TOKEN: 'fixture-read',
    TASKS_BRIDGE_TOKEN: 'fixture-bridge',
  };
  py = await startPythonAsgi({
    dir: tree,
    python: '/tmp/slice4-venv/bin/python',
    env: { ...shared,
      TASKS_UI_PASSCODE_HASH: PASS_HASH,
      TASKS_DATA_DIR: path.join(pyDir, 'data'),
      TASKS_DEPLOY_TOKEN_FILE: path.join(pyDir, '.deploy-token'),
      PASSKEY_STATE: path.join(pyDir, 'passkeys.json') } });
  ctx = ctxFor({ ...shared,
    AUTH_CLIENT_TASKS_SECRET: 'fixture-client-secret',
    TASKS_DATA_DIR: path.join(jsDir, 'data'),
    TASKS_DEPLOY_TOKEN_FILE: path.join(jsDir, '.deploy-token') });
  ctx.dataDir = jsDir;
  // seed property sessions as the oidc callback would:
  // owner = read+write+dispatch, reader = read-only.
  const now = Math.floor(Date.now() / 1000);
  const sess = (principal_id, scopes) => ({ principal_id,
    username: 'oz', scopes, csrf: 'fixture-csrf',
    created_at: now, expires_at: now + 86400,
    introspected_at: now });
  fs.writeFileSync(path.join(jsDir, 'oidc-sessions.json'),
    JSON.stringify({
      [sha('owner-token')]: sess('pr_owner',
        ['tasks:tasks:read', 'tasks:tasks:write',
         'tasks:dispatch:send']),
      [sha('reader-token')]: sess('pr_reader',
        ['tasks:tasks:read']),
      [sha('logout-token')]: sess('pr_owner',
        ['tasks:tasks:read']) }));
});
afterAll(() => py.stop());

function norm(text) {
  return normalize(text)
    .replace(/("token":")[^"]+"/g, '$1<token>"')
    .replace(/("challenge":")[^"]+"/g, '$1<challenge>"')
    .replace(/-[0-9a-f]{6}\b/g, '-<rand>');
}

async function parity(spec) {
  const { py: p, js: j } = await both(py.base, handler, ctx, {
    ...spec, pyPath: '/tasks' + spec.jsPath.replace(/^\/(?=\?|$)/, '') });
  expect(j.status).toBe(p.status);
  expect(norm(j.text)).toBe(norm(p.text));
  return { p, j };
}

test('public + unauthenticated surface', async () => {
  await parity({ jsPath: '/health' });
  await parity({ jsPath: '/.deploy-token' });
  await parity({ jsPath: '/' });
  await parity({ jsPath: '/export' });
  await parity({ jsPath: '/nope/deep' });
  await parity({ jsPath: '/health', method: 'POST', body: {} });
  // unauthed page GETs redirect to the IdP (js-only)
  for (const p of ['/view', '/auth', '/auth?next=/tasks/view']) {
    const r = await handler(
      new Request('http://modules.local' + p), ctx);
    expect(r.status).toBe(303);
    expect(r.headers.get('location'))
      .toContain('https://auth.casuconsulto.click/authorize?');
    expect(r.headers.get('location')).toContain('client_id=tasks');
  }
});

test('auth: oidc session, old doors refused, tiers', async () => {
  const js = (pathSuffix, opts = {}) => handler(new Request(
    'http://modules.local' + pathSuffix, opts), ctx);
  const post = (pathSuffix, body, headers = {}) => js(pathSuffix, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body) });
  // passcode + per-host passkey doors retired
  expect((await post('/auth', { passcode: PASS },
    { accept: 'application/json' })).status).toBe(410);
  expect((await post('/auth/passkey/login/options', {},
    { origin: 'https://api.casuconsulto.click' })).status)
    .toBe(410);
  expect((await post('/auth/passkey/register/options', {},
    { origin: 'https://api.casuconsulto.click', ...OWNER }))
    .status).toBe(410);
  // old tasks_session cookie never accepted (valid shape
  // under the python tenant's secret derivation)
  const payload = Buffer.from(JSON.stringify(
    { v: 1, exp: Date.now() + 3600_000 })).toString('base64url');
  const sig = crypto.createHmac('sha256', PASS_HASH)
    .update(payload).digest().toString('base64url');
  const old = { cookie: `tasks_session=${payload}.${sig}` };
  expect((await js('/', { headers: old })).status).toBe(401);
  const oldView = await js('/view', { headers: old });
  expect(oldView.status).toBe(303);
  expect(oldView.headers.get('location'))
    .toContain('auth.casuconsulto.click');
  // owner session reads api + view (csrf fields rendered)
  expect((await js('/', { headers: OWNER })).status).toBe(200);
  const view = await js('/view', { headers: OWNER });
  expect(view.status).toBe(200);
  expect(await view.text()).toContain("name='csrf'");
  // read-only session cannot write or dispatch
  expect((await js('/', { headers: READER })).status).toBe(200);
  expect((await post('/', { headline: 'x', area: 'systems' },
    { ...READER, ...CSRF })).status).toBe(401);
  const readerDispatch = await post('/whatever/dispatch',
    { instruction: 'x' }, { ...READER, ...CSRF });
  expect(readerDispatch.status).toBe(403);
  expect((await readerDispatch.json()).error)
    .toContain('tasks:dispatch:send');
  // csrf binds session writes
  expect((await post('/', { headline: 'csrf probe',
    area: 'systems' }, OWNER)).status).toBe(403);
  const created = await post('/', { id: 'csrf-probe',
    headline: 'csrf probe', area: 'systems' },
    { ...OWNER, ...CSRF });
  expect(created.status).toBe(201);
  // mirror on the python side so later parity lists agree
  const mirrored = await fetch(py.base + '/tasks', {
    method: 'POST',
    headers: { 'content-type': 'application/json',
      connection: 'close', ...BRIDGE },
    body: JSON.stringify({ id: 'csrf-probe',
      headline: 'csrf probe', area: 'systems' }) });
  expect(mirrored.status).toBe(201);
  // logout needs csrf, clears new + old cookies
  const outSess = { cookie: '__Host-tasks_session=logout-token' };
  const noCsrf = await js('/auth/logout', { method: 'POST',
    headers: { 'content-type':
      'application/x-www-form-urlencoded', ...outSess },
    body: '' });
  expect(noCsrf.status).toBe(403);
  const out2 = await js('/auth/logout', { method: 'POST',
    headers: { 'content-type':
      'application/x-www-form-urlencoded', ...outSess },
    body: 'csrf=fixture-csrf' });
  expect(out2.status).toBe(303);
  const cookies = out2.headers.getSetCookie().join(' ');
  expect(cookies).toContain('__Host-tasks_session=;');
  expect(cookies).toContain('tasks_session=;');
});

test('crud + filters + history', async () => {
  await parity({ jsPath: '/', headers: READ });
  await parity({ jsPath: '/', method: 'POST', headers: READ,
    body: { headline: 'x', area: 'systems' } });
  await parity({ jsPath: '/', method: 'POST', headers: BRIDGE,
    body: { id: 'fixture-one', headline: 'fixture one',
      area: 'systems', summary: 'sum', status: 'needs_you',
      priority: 'high', source: { label: 'test' },
      created_at: '2026-12-01T00:00:00Z' } });
  await parity({ jsPath: '/', method: 'POST', headers: BRIDGE,
    body: { id: 'fixture-one', headline: 'dupe',
      area: 'systems' } });
  await parity({ jsPath: '/', method: 'POST', headers: BRIDGE,
    body: { headline: '', area: 'systems' } });
  await parity({ jsPath: '/', method: 'POST', headers: BRIDGE,
    body: { headline: 'x', area: 'nope' } });
  await parity({ jsPath: '/', method: 'POST', headers: BRIDGE,
    body: { headline: 'x' } });
  await parity({ jsPath: '/', method: 'POST', headers: BRIDGE,
    body: 'not json',
    headers: { ...BRIDGE, 'content-type': 'application/json' } });
  await parity({ jsPath: '/?area=systems', headers: READ });
  await parity({ jsPath: '/?area=nope', headers: READ });
  await parity({ jsPath: '/?recurring=maybe', headers: READ });
  await parity({ jsPath: '/fixture-one', headers: READ });
  await parity({ jsPath: '/fixture-one/history',
    headers: READ });
  await parity({ jsPath: '/missing', headers: READ });
  await parity({ jsPath: '/fixture-one',
    headers: { ...READ, accept: 'text/html' } });
  const readView = await handler(new Request(
    'http://modules.local/view', { headers: READ }), ctx);
  expect(readView.status).toBe(200);
  expect(await readView.text()).toContain('fixture one');
  await parity({ jsPath: '/export', headers: READ });
  await parity({ jsPath: '/fixture-one', method: 'PATCH',
    headers: BRIDGE,
    body: { summary: 'sum2', note: 'edit',
      starts_at: '2026-12-30T10:00:00-06:00' } });
  await parity({ jsPath: '/fixture-one', method: 'PATCH',
    headers: BRIDGE, body: { starts_at: 'not-a-date' } });
  await parity({ jsPath: '/fixture-one', method: 'PATCH',
    headers: BRIDGE, body: { dispatch_state: 'bogus' } });
  await parity({ jsPath: '/fixture-one', method: 'PATCH',
    headers: READ, body: { summary: 'no' } });
});

test('dispatch gate + missing submit token', async () => {
  await parity({ jsPath: '/fixture-one/dispatch',
    method: 'POST', headers: BRIDGE, body: {} });
  const { j } = await parity({
    jsPath: '/fixture-one/dispatch', method: 'POST',
    headers: BRIDGE, body: { instruction: 'do the thing' } });
  expect(j.status).toBe(502);
  expect(j.json().error)
    .toBe('BIDIPOQO_SUBMIT_TOKEN is not configured');
  expect(j.json().task.dispatch_state).toBe('error');
  await parity({ jsPath: '/fixture-one', method: 'PATCH',
    headers: BRIDGE, body: { dispatch_state: 'queued' } });
  await parity({ jsPath: '/fixture-one/dispatch',
    method: 'POST', headers: BRIDGE,
    body: { instruction: 'again' } });
  await parity({ jsPath: '/missing/dispatch', method: 'POST',
    headers: BRIDGE, body: { instruction: 'x' } });
});

test('check + form update', async () => {
  await parity({ jsPath: '/fixture-one/check', method: 'POST',
    headers: BRIDGE, body: { note: 'done note' } });
  await parity({ jsPath: '/fixture-one/check', method: 'POST',
    headers: BRIDGE, body: { note: 'again' } });
  await parity({ jsPath: '/fixture-one', headers: READ });
  await parity({ jsPath: '/fixture-one/update', method: 'POST',
    headers: { ...BRIDGE, 'content-type':
      'application/x-www-form-urlencoded' },
    body: 'state=active&summary=back&note=reopen' });
  await parity({ jsPath: '/fixture-one', headers: READ });
  await parity({ jsPath: '/fixture-one/update', method: 'POST',
    headers: { 'content-type':
      'application/x-www-form-urlencoded' },
    body: 'state=active' });
  await parity({ jsPath: '/fixture-one/check', method: 'POST',
    headers: { 'content-type':
      'application/x-www-form-urlencoded' },
    body: 'note=x' });
});
