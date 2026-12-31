// slice 4 parity: ransom bun module vs web/server.py tenant
// handler, separate fixture corpus roots (synthetic words).
// say spawns the same python render worker on both sides;
// fixture has no blobs, so say covers refusal paths, not a
// rendered wav (named in the slice report).
// unified-auth slice 2: the js module cut over to oidc, the
// python tenant still speaks passcode — auth surfaces are
// js-only assertions now, parity holds for corpus/service.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Database } from 'bun:sqlite';
import handler from './modules/ransom/index.js';
import { startPythonTenant, both, ctxFor, tmpDir, normalize }
  from './slice4-testutil.mjs';

const PASS = 'fixture-pass';
const GUEST = 'fixture-guest';
const hash = (s) => crypto.createHash('sha256').update(s)
  .digest('hex');
const SERVICE = { 'x-ransom-service-token': 'fixture-service' };
const OWNER = { cookie: '__Host-ransom_session=owner-token' };
const GUEST_SESS = { cookie: '__Host-ransom_session=guest-token' };
const CSRF = { 'x-csrf-token': 'fixture-csrf' };
let py, ctx, pyRoot, jsRoot;
const codeRoot = path.join(process.env.HOME, 'workspace',
  'audio-ransom-note');

function fixtureRoot(label) {
  const root = tmpDir(label);
  fs.mkdirSync(path.join(root, 'renders'), { recursive: true });
  fs.mkdirSync(path.join(root, 'blobs'), { recursive: true });
  fs.writeFileSync(path.join(root, '.deploy-token'),
    'fixture-deploy\n');
  fs.writeFileSync(path.join(root, 'renders',
    '0123456789abcdef.wav'), Buffer.from('RIFFfixture'));
  const db = new Database(path.join(root, 'ransom.db'));
  db.exec(`
    create table artist (id text primary key, name text not null,
      created_at text not null);
    create table song (id text primary key, artist_id text,
      title text, external_id text, created_at text);
    create table ingest_stage (song_external_id text,
      stage text, status text);
    create table word (id text primary key, phrase_id text,
      stem_id text, artist_id text, start_s real, end_s real,
      text text, lemma text, created_at text, confidence real);
  `);
  const ins = (sql, ...v) => db.query(sql).run(...v);
  ins('insert into artist values (?,?,?)', 'a1', 'fixture artist',
    '2026-01-01');
  ins('insert into artist values (?,?,?)', 'a2', 'second artist',
    '2026-01-01');
  ins('insert into song values (?,?,?,?,?)', 's1', 'a1',
    'fixture song', 'ext1', '2026-01-01');
  ins('insert into song values (?,?,?,?,?)', 's2', 'a2',
    'other song', 'ext2', '2026-01-01');
  ins('insert into song values (?,?,?,?,?)', 's3', 'a1',
    'unsegmented', 'ext3', '2026-01-01');
  ins('insert into ingest_stage values (?,?,?)', 'ext1',
    'segment', 'done');
  ins('insert into ingest_stage values (?,?,?)', 'ext2',
    'done', 'done');
  const words = [
    ['w1', 'a1', 'hello', 0.9], ['w2', 'a1', 'hello', 0.4],
    ['w3', 'a1', 'world', 0.8], ['w4', 'a2', 'hello', 0.7],
    ['w5', 'a2', 'zebra', null], ['w6', 'a2', 'Hello', 0.6],
  ];
  for (const [id, artist, lemma, conf] of words)
    ins('insert into word values (?,?,?,?,?,?,?,?,?,?)', id,
      'p1', 'st1', artist, 0, 1, lemma, lemma, '2026-01-01', conf);
  db.close();
  return root;
}

beforeAll(async () => {
  pyRoot = fixtureRoot('ransom-py');
  jsRoot = fixtureRoot('ransom-js');
  const shared = {
    RANSOM_TENANT: '1',
    CASU_ENV: 'prod',
    RANSOM_CODE_ROOT: codeRoot,
    RANSOM_SERVICE_TOKEN: 'fixture-service',
    RANSOM_RENDER_LOCK: path.join(tmpDir('ransom-lock'), 'lock'),
  };
  py = await startPythonTenant({
    dir: path.join(codeRoot, 'web'), mod: 'tenant',
    env: { ...shared, RANSOM_ROOT: pyRoot,
      RANSOM_PASSCODE_HASH: hash(PASS),
      RANSOM_GUEST_PASSCODE_HASH: hash(GUEST),
      RANSOM_SESSION_SECRET: 'fixture-secret' } });
  ctx = ctxFor({ ...shared, RANSOM_ROOT: jsRoot,
    AUTH_CLIENT_RANSOM_SECRET: 'fixture-client-secret' });
  ctx.dataDir = jsRoot;
  // seed property sessions as the oidc callback would:
  // owner = all scopes, guest = member grant read+say.
  const now = Math.floor(Date.now() / 1000);
  const sess = (principal_id, scopes) => ({ principal_id,
    username: principal_id, scopes, csrf: 'fixture-csrf',
    created_at: now, expires_at: now + 86400,
    introspected_at: now });
  fs.writeFileSync(path.join(jsRoot, 'oidc-sessions.json'),
    JSON.stringify({
      [hash('owner-token')]: sess('pr_owner',
        ['ransom:corpus:read', 'ransom:say:use',
         'ransom:flag:write']),
      [hash('guest-token')]: sess('pr_guest',
        ['ransom:corpus:read', 'ransom:say:use']),
      [hash('logout-token')]: sess('pr_owner',
        ['ransom:corpus:read']) }));
});
afterAll(() => py.stop());

function norm(text) {
  return normalize(text)
    .replace(/("flag_id": ")[0-9a-f]+"/g, '$1<flag>"');
}

async function parity(spec) {
  const { py: p, js: j } = await both(py.base, handler, ctx, {
    ...spec, pyPath: '/ransom' + (spec.jsPath === '/' ? ''
      : spec.jsPath) });
  expect(j.status).toBe(p.status);
  expect(norm(j.text)).toBe(norm(p.text));
  return { p, j };
}

test('shell + public surface', async () => {
  // unauthed shell GET redirects to the IdP (js-only; the
  // python tenant still serves its passcode gate)
  const gate = await handler(
    new Request('http://modules.local/'), ctx);
  expect(gate.status).toBe(303);
  expect(gate.headers.get('location'))
    .toContain('https://auth.casuconsulto.click/authorize?');
  expect(gate.headers.get('location'))
    .toContain('client_id=ransom');
  const shell = await handler(new Request(
    'http://modules.local/', { headers: OWNER }), ctx);
  expect(shell.status).toBe(200);
  expect(await shell.text()).toContain('prod');
  await parity({ jsPath: '/health' });
  await parity({ jsPath: '/.deploy-token' });
  await parity({ jsPath: '/api/me' });
  await parity({ jsPath: '/nope' });
  await parity({ jsPath: '/assets/fonts.css' });
  await parity({ jsPath: '/assets/../server.py' });
  await parity({ jsPath: '/assets/nope.css' });
  // og image binary compare via length + hash
  const p = await fetch(py.base + '/ransom/og-image.png',
    { headers: { connection: 'close' } });
  const jRes = await handler(
    new Request('http://modules.local/og-image.png'), ctx);
  const pBuf = Buffer.from(await p.arrayBuffer());
  const jBuf = Buffer.from(await jRes.arrayBuffer());
  expect(hash(jBuf)).toBe(hash(pBuf));
});

test('auth: oidc redirect, old cookie refused, tiers', async () => {
  const js = (pathSuffix, opts = {}) => handler(new Request(
    'http://modules.local' + pathSuffix, opts), ctx);
  const post = (pathSuffix, body, headers = {}) => js(pathSuffix, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body) });
  // unauthed api reads refuse; login door redirects
  expect((await js('/api/coverage')).status).toBe(401);
  expect((await js('/api/corpus')).status).toBe(401);
  const login = await js('/auth/login');
  expect(login.status).toBe(303);
  expect(login.headers.get('location'))
    .toContain('redirect_uri=https%3A%2F%2Fransom'
      + '.casuconsulto.click%2Fauth%2Fcallback');
  // passcode door retired, owner and guest alike
  expect((await post('/api/auth', { passcode: PASS })).status)
    .toBe(410);
  expect((await post('/api/auth', { passcode: GUEST })).status)
    .toBe(410);
  // old ransom-session cookie (valid under the python
  // tenant's secret) is never accepted
  const exp = Math.floor(Date.now() / 1000) + 3600;
  const sig = crypto.createHmac('sha256', 'fixture-secret')
    .update(String(exp)).digest('hex');
  const old = { cookie: `ransom-session=${exp}.${sig}` };
  expect((await (await js('/api/me', { headers: old })).json())
    .authed).toBe(false);
  expect((await js('/api/coverage', { headers: old })).status)
    .toBe(401);
  // owner session: me carries principal + csrf
  const me = await (await js('/api/me', { headers: OWNER })).json();
  expect(me.authed).toBe(true);
  expect(me.principal_id).toBe('pr_owner');
  expect(me.csrf).toBe('fixture-csrf');
  // guest tier: read+say yes, flag no
  expect((await js('/api/corpus', { headers: GUEST_SESS })).status)
    .toBe(200);
  const guestFlag = await post('/api/flag',
    { word_id: 'w1', verdict: 'wrong' },
    { ...GUEST_SESS, ...CSRF });
  expect(guestFlag.status).toBe(403);
  expect((await guestFlag.json()).error)
    .toContain('ransom:flag:write');
  // csrf binds session posts
  expect((await post('/api/say', { text: '' }, OWNER)).status)
    .toBe(403);
  expect((await post('/api/say', { text: '' },
    { ...OWNER, ...CSRF })).status).toBe(400);
  expect((await post('/api/flag', { word_id: 'w1' }, OWNER))
    .status).toBe(403);
  // service token still reads, flag stays scope-only
  await parity({ jsPath: '/api/me', headers: SERVICE });
  await parity({ jsPath: '/api/me',
    headers: { authorization: 'Bearer fixture-service' } });
  await parity({ jsPath: '/api/me',
    headers: { 'x-ransom-service-token': 'nope' } });
  expect((await post('/api/flag', { word_id: 'w1' }, SERVICE))
    .status).toBe(401);
  // logout needs csrf, clears new + old cookies
  const outSess = { cookie: '__Host-ransom_session=logout-token' };
  expect((await post('/api/logout', {}, outSess)).status).toBe(403);
  const out = await post('/api/logout', {}, { ...outSess, ...CSRF });
  expect(out.status).toBe(200);
  const cookies = out.headers.getSetCookie().join(' ');
  expect(cookies).toContain('__Host-ransom_session=;');
  expect(cookies).toContain('ransom-session=;');
});

test('coverage + corpus + renders', async () => {
  const { j } = await parity({ jsPath: '/api/coverage',
    headers: SERVICE });
  const stats = j.json();
  expect(stats.total_instances).toBe(6);
  expect(stats.unique_words).toBe(3);
  expect(stats.top_words[0]).toEqual(['hello', 4]);
  await parity({ jsPath: '/api/corpus', headers: SERVICE });
  const unauthedWav = await handler(new Request(
    'http://modules.local/renders/0123456789abcdef.wav'), ctx);
  expect(unauthedWav.status).toBe(401);
  const { j: wav } = await parity({
    jsPath: '/renders/0123456789abcdef.wav', headers: SERVICE });
  expect(wav.text).toBe('RIFFfixture');
  await parity({ jsPath: '/renders/aaaaaaaaaaaaaaaa.wav',
    headers: SERVICE });
});

test('flag: flag:write scope, verdicts, unknown word', async () => {
  const post = (body, headers) => handler(new Request(
    'http://modules.local/api/flag', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body) }), ctx);
  const ok = await post({ word_id: 'w1', verdict: 'wrong' },
    { ...OWNER, ...CSRF });
  expect(ok.status).toBe(200);
  const payload = await ok.json();
  expect(payload).toMatchObject({ ok: true, word_id: 'w1',
    verdict: 'wrong', lemma: 'hello', artist: 'fixture artist' });
  // flags.db written, source is the principal_id (audit)
  const db = new Database(path.join(jsRoot, 'flags.db'),
    { readonly: true });
  const rows = db.query('select word_id, verdict, source'
    + ' from verdict').all();
  expect(rows).toEqual([{ word_id: 'w1', verdict: 'wrong',
    source: 'pr_owner' }]);
  db.close();
  const bad = await post({ word_id: 'w1', verdict: 'bogus' },
    { ...OWNER, ...CSRF });
  expect(bad.status).toBe(400);
  const unknown = await post({ word_id: 'nope' },
    { ...OWNER, ...CSRF });
  expect(unknown.status).toBe(400);
  expect((await unknown.json()).error).toBe('unknown word_id');
});

test('say refusal paths via render worker', async () => {
  const unauthedSay = await handler(new Request(
    'http://modules.local/api/say', { method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ text: 'hello' }) }), ctx);
  expect(unauthedSay.status).toBe(401);
  await parity({ jsPath: '/api/say', method: 'POST',
    headers: SERVICE, body: { text: '' } });
  await parity({ jsPath: '/api/say', method: 'POST',
    headers: SERVICE,
    body: { text: 'hello', engine: 'bogus' } });
  await parity({ jsPath: '/api/say', method: 'POST',
    headers: SERVICE,
    body: { text: 'qqzzxx unknownword', seed: 7 } });
});
