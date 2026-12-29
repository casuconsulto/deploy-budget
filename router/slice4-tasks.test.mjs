// slice 4 parity: tasks bun module vs tasks-api app.py
// (fastapi, run from a /tmp venv — test tooling only) with
// separate fixture stores. includes a real ES256 passkey
// enroll + login ceremony against both surfaces.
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
    TASKS_UI_PASSCODE_HASH: PASS_HASH,
    TASKS_READ_TOKEN: 'fixture-read',
    TASKS_BRIDGE_TOKEN: 'fixture-bridge',
  };
  py = await startPythonAsgi({
    dir: tree,
    python: '/tmp/slice4-venv/bin/python',
    env: { ...shared,
      TASKS_DATA_DIR: path.join(pyDir, 'data'),
      TASKS_DEPLOY_TOKEN_FILE: path.join(pyDir, '.deploy-token'),
      PASSKEY_STATE: path.join(pyDir, 'passkeys.json') } });
  ctx = ctxFor({ ...shared,
    TASKS_DATA_DIR: path.join(jsDir, 'data'),
    TASKS_DEPLOY_TOKEN_FILE: path.join(jsDir, '.deploy-token'),
    PASSKEY_STATE: path.join(jsDir, 'passkeys.json') });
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
  await parity({ jsPath: '/view' });
  await parity({ jsPath: '/auth' });
  await parity({ jsPath: '/auth?next=/tasks/view' });
  await parity({ jsPath: '/nope/deep' });
  await parity({ jsPath: '/health', method: 'POST', body: {} });
});

test('auth flows', async () => {
  await parity({ jsPath: '/auth', method: 'POST',
    headers: { accept: 'application/json' },
    body: { passcode: 'wrong' } });
  const { j } = await parity({ jsPath: '/auth', method: 'POST',
    headers: { accept: 'application/json' },
    body: { passcode: PASS } });
  const token = j.json().token;
  expect(token).toBeTruthy();
  // session bearer reads
  await parity({ jsPath: '/',
    headers: { authorization: `Bearer ${token}` } });
  // form mode wrong + right (cookie shape compared, not value)
  await parity({ jsPath: '/auth', method: 'POST',
    headers: { 'content-type':
      'application/x-www-form-urlencoded' },
    body: 'passcode=wrong&next=/tasks/view' });
  const form = await both(py.base, handler, ctx, {
    method: 'POST', pyPath: '/tasks/auth', jsPath: '/auth',
    headers: { 'content-type':
      'application/x-www-form-urlencoded',
      'x-forwarded-proto': 'https' },
    body: `passcode=${PASS}&next=/tasks/view` });
  expect(form.js.status).toBe(303);
  expect(form.py.status).toBe(303);
  expect(form.js.headers.get('location')).toBe('/tasks/view');
  const cookie = form.js.headers.get('set-cookie');
  expect(cookie).toContain('tasks_session=');
  expect(cookie).toContain('HttpOnly; SameSite=Strict;'
    + ' Path=/tasks; Max-Age=2592000; Secure');
  const pyCookie = form.py.headers.get('set-cookie');
  expect(pyCookie).toContain('Max-Age=2592000; Secure');
  // cookie session reads the view (enroll button present)
  const view = await both(py.base, handler, ctx, {
    pyPath: '/tasks/view', jsPath: '/view',
    headers: { cookie: cookie.split(';')[0] } });
  expect(view.js.status).toBe(200);
  // py cookie differs; drive py with its own for body parity
  const pyView = await fetch(py.base + '/tasks/view',
    { headers: { cookie: pyCookie.split(';')[0],
      connection: 'close' } });
  expect(norm(view.js.text)).toBe(norm(await pyView.text()));
  await parity({ jsPath: '/auth/logout', method: 'POST',
    body: '' });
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
  await parity({ jsPath: '/view', headers: READ });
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

// --- passkey ceremony helpers (es256, attestation none) ---
function cborHead(major, arg) {
  if (arg < 24) return Buffer.from([(major << 5) | arg]);
  if (arg < 256) return Buffer.from([(major << 5) | 24, arg]);
  return Buffer.from([(major << 5) | 25, arg >> 8, arg & 0xff]);
}
const cborInt = (n) => n >= 0 ? cborHead(0, n)
  : cborHead(1, -1 - n);
const cborBytes = (b) => Buffer.concat([cborHead(2, b.length), b]);
const cborText = (s) => Buffer.concat(
  [cborHead(3, Buffer.byteLength(s)), Buffer.from(s)]);
const cborMap = (pairs) => Buffer.concat(
  [cborHead(5, pairs.length),
   ...pairs.flatMap(([k, v]) => [k, v])]);

const ORIGIN = 'https://api.casuconsulto.click';
const RP = 'api.casuconsulto.click';

function makeCredential() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync(
    'ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const credId = crypto.randomBytes(16);
  const cose = cborMap([
    [cborInt(1), cborInt(2)],
    [cborInt(3), cborInt(-7)],
    [cborInt(-1), cborInt(1)],
    [cborInt(-2), cborBytes(Buffer.from(jwk.x, 'base64url'))],
    [cborInt(-3), cborBytes(Buffer.from(jwk.y, 'base64url'))],
  ]);
  return { privateKey, credId, cose };
}

function clientData(type, challenge) {
  return Buffer.from(JSON.stringify(
    { type, challenge, origin: ORIGIN, crossOrigin: false }));
}

function attestation(cred, challenge) {
  const authData = Buffer.concat([
    crypto.createHash('sha256').update(RP).digest(),
    Buffer.from([0x45]), Buffer.from([0, 0, 0, 1]),
    Buffer.alloc(16),
    Buffer.from([cred.credId.length >> 8, cred.credId.length & 0xff]),
    cred.credId, cred.cose ]);
  const obj = cborMap([
    [cborText('fmt'), cborText('none')],
    [cborText('attStmt'), cborMap([])],
    [cborText('authData'), cborBytes(authData)],
  ]);
  return { id: cred.credId.toString('base64url'),
    rawId: cred.credId.toString('base64url'),
    type: 'public-key',
    response: {
      clientDataJSON: clientData('webauthn.create', challenge)
        .toString('base64url'),
      attestationObject: obj.toString('base64url'),
      transports: ['internal'] } };
}

function assertion(cred, challenge, signCount) {
  const cd = clientData('webauthn.get', challenge);
  const authData = Buffer.concat([
    crypto.createHash('sha256').update(RP).digest(),
    Buffer.from([0x05]),
    Buffer.from([0, 0, 0, signCount]) ]);
  const signed = Buffer.concat([authData,
    crypto.createHash('sha256').update(cd).digest()]);
  const sig = crypto.sign('sha256', signed,
    { key: cred.privateKey, dsaEncoding: 'der' });
  return { id: cred.credId.toString('base64url'),
    rawId: cred.credId.toString('base64url'),
    type: 'public-key',
    response: {
      clientDataJSON: cd.toString('base64url'),
      authenticatorData: authData.toString('base64url'),
      signature: sig.toString('base64url') } };
}

async function callSide(side, pathSuffix, body, headers = {}) {
  const hdrs = { 'content-type': 'application/json',
    origin: ORIGIN, connection: 'close', ...headers };
  if (side === 'py') {
    const r = await fetch(py.base + '/tasks' + pathSuffix,
      { method: 'POST', headers: hdrs,
        body: JSON.stringify(body) });
    return { status: r.status, headers: r.headers,
      json: JSON.parse(await r.text()) };
  }
  const r = await handler(new Request(
    'http://modules.local' + pathSuffix,
    { method: 'POST', headers: hdrs,
      body: JSON.stringify(body) }), ctx);
  return { status: r.status, headers: r.headers,
    json: JSON.parse(await r.text()) };
}

test('passkey options gating + generic failures', async () => {
  await parity({ jsPath: '/auth/passkey/login/options',
    method: 'POST', body: {} });
  await parity({ jsPath: '/auth/passkey/login/options',
    method: 'POST', headers: { origin: ORIGIN }, body: {} });
  await parity({ jsPath: '/auth/passkey/login/finish',
    method: 'POST', body: { credential: null } });
  await parity({ jsPath: '/auth/passkey/login/finish',
    method: 'POST', headers: { origin: ORIGIN },
    body: { credential: null } });
  await parity({ jsPath: '/auth/passkey/register/options',
    method: 'POST', headers: { origin: ORIGIN }, body: {} });
  await parity({ jsPath: '/auth/passkey/register/options',
    method: 'POST', headers: { ...BRIDGE, origin: ORIGIN },
    body: {} });
});

test('passkey enroll + login ceremony both surfaces', async () => {
  for (const side of ['py', 'js']) {
    const cred = makeCredential();
    const auth = await callSide(side, '/auth',
      { passcode: PASS }, { accept: 'application/json' });
    expect(auth.status).toBe(200);
    const session = { authorization: `Bearer ${auth.json.token}` };
    const regOpts = await callSide(side,
      '/auth/passkey/register/options', {}, session);
    expect(regOpts.status).toBe(200);
    expect(regOpts.json.publicKey.rp.id).toBe(RP);
    expect(regOpts.json.publicKey.authenticatorSelection
      .residentKey).toBe('required');
    const reg = await callSide(side,
      '/auth/passkey/register/finish',
      { credential: attestation(cred,
          regOpts.json.publicKey.challenge) }, session);
    expect(reg.status).toBe(200);
    expect(reg.json.enrolled).toBe(true);
    // duplicate enrollment refused with reason
    const regOpts2 = await callSide(side,
      '/auth/passkey/register/options', {}, session);
    const dupe = await callSide(side,
      '/auth/passkey/register/finish',
      { credential: attestation(cred,
          regOpts2.json.publicKey.challenge) }, session);
    expect(dupe.status).toBe(400);
    expect(dupe.json.error).toBe('this passkey is already enrolled');
    // login
    const loginOpts = await callSide(side,
      '/auth/passkey/login/options', {});
    expect(loginOpts.json.available).toBe(true);
    expect(loginOpts.json.publicKey.allowCredentials[0].transports)
      .toEqual(['internal', 'hybrid']);
    const login = await callSide(side,
      '/auth/passkey/login/finish',
      { credential: assertion(cred,
          loginOpts.json.publicKey.challenge, 2) },
      { accept: 'application/json' });
    expect(login.status).toBe(200);
    expect(login.json.token).toBeTruthy();
    // replayed challenge refused
    const replay = await callSide(side,
      '/auth/passkey/login/finish',
      { credential: assertion(cred,
          loginOpts.json.publicKey.challenge, 3) },
      { accept: 'application/json' });
    expect(replay.status).toBe(401);
    // signCount not advancing refused
    const loginOpts2 = await callSide(side,
      '/auth/passkey/login/options', {});
    const clone = await callSide(side,
      '/auth/passkey/login/finish',
      { credential: assertion(cred,
          loginOpts2.json.publicKey.challenge, 2) },
      { accept: 'application/json' });
    expect(clone.status).toBe(401);
  }
  // registry files: same shape, mode 600
  for (const d of [pyDir, jsDir]) {
    const p = path.join(d, 'passkeys.json');
    const reg = JSON.parse(fs.readFileSync(p, 'utf8'));
    expect(reg.version).toBe(1);
    const records = reg.credentials[RP];
    expect(records.length).toBe(1);
    expect(records[0].alg).toBe(-7);
    expect(records[0].sign_count).toBe(2);
    expect(records[0].transports).toEqual(['internal', 'hybrid']);
    expect(fs.statSync(p).mode & 0o777).toBe(0o600);
  }
});
