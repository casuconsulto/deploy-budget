// slice 4 parity: ransom bun module vs web/server.py tenant
// handler, separate fixture corpus roots (synthetic words).
// say spawns the same python render worker on both sides;
// fixture has no blobs, so say covers refusal paths, not a
// rendered wav (named in the slice report).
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
    RANSOM_PASSCODE_HASH: hash(PASS),
    RANSOM_GUEST_PASSCODE_HASH: hash(GUEST),
    RANSOM_SERVICE_TOKEN: 'fixture-service',
    RANSOM_SESSION_SECRET: 'fixture-secret',
    RANSOM_RENDER_LOCK: path.join(tmpDir('ransom-lock'), 'lock'),
  };
  py = await startPythonTenant({
    dir: path.join(codeRoot, 'web'), mod: 'tenant',
    env: { ...shared, RANSOM_ROOT: pyRoot } });
  ctx = ctxFor({ ...shared, RANSOM_ROOT: jsRoot });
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
  const { j } = await parity({ jsPath: '/' });
  expect(j.text).toContain('prod');
  await parity({ jsPath: '/index.html' });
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

test('auth: passcode, guest, service, session', async () => {
  await parity({ jsPath: '/api/coverage' });
  await parity({ jsPath: '/api/corpus' });
  await parity({ jsPath: '/api/auth', method: 'POST',
    body: { passcode: 'wrong' } });
  const auth = await both(py.base, handler, ctx, {
    method: 'POST', pyPath: '/ransom/api/auth',
    jsPath: '/api/auth', body: { passcode: PASS } });
  expect(auth.js.status).toBe(200);
  expect(auth.py.status).toBe(200);
  const jsCookie = auth.js.headers.get('set-cookie');
  const pyCookie = auth.py.headers.get('set-cookie');
  expect(jsCookie).toContain('ransom-session=');
  expect(jsCookie).toContain('HttpOnly; Secure; SameSite=Lax');
  // cross-accept: same secret mints compatible sessions
  const mePy = await fetch(py.base + '/ransom/api/me', {
    headers: { cookie: jsCookie.split(';')[0],
      connection: 'close' } });
  expect((await mePy.json()).authed).toBe(true);
  const meJs = await handler(new Request(
    'http://modules.local/api/me',
    { headers: { cookie: pyCookie.split(';')[0] } }), ctx);
  expect((await meJs.json()).authed).toBe(true);
  await parity({ jsPath: '/api/auth', method: 'POST',
    body: { passcode: GUEST } });
  await parity({ jsPath: '/api/me', headers: SERVICE });
  await parity({ jsPath: '/api/me',
    headers: { authorization: 'Bearer fixture-service' } });
  await parity({ jsPath: '/api/me',
    headers: { 'x-ransom-service-token': 'nope' } });
  await parity({ jsPath: '/api/logout', method: 'POST',
    body: {} });
});

test('coverage + corpus + renders', async () => {
  const { j } = await parity({ jsPath: '/api/coverage',
    headers: SERVICE });
  const stats = j.json();
  expect(stats.total_instances).toBe(6);
  expect(stats.unique_words).toBe(3);
  expect(stats.top_words[0]).toEqual(['hello', 4]);
  await parity({ jsPath: '/api/corpus', headers: SERVICE });
  await parity({ jsPath: '/renders/0123456789abcdef.wav' });
  const { j: wav } = await parity({
    jsPath: '/renders/0123456789abcdef.wav', headers: SERVICE });
  expect(wav.text).toBe('RIFFfixture');
  await parity({ jsPath: '/renders/aaaaaaaaaaaaaaaa.wav',
    headers: SERVICE });
});

test('flag: session only, verdicts, unknown word', async () => {
  await parity({ jsPath: '/api/flag', method: 'POST',
    headers: SERVICE, body: { word_id: 'w1' } });
  const auth = await both(py.base, handler, ctx, {
    method: 'POST', pyPath: '/ransom/api/auth',
    jsPath: '/api/auth', body: { passcode: PASS } });
  const cookie = auth.js.headers.get('set-cookie').split(';')[0];
  const pyCookie = auth.py.headers.get('set-cookie').split(';')[0];
  // drive each side with its own session
  const p = await fetch(py.base + '/ransom/api/flag', {
    method: 'POST',
    headers: { 'content-type': 'application/json',
      cookie: pyCookie, connection: 'close' },
    body: JSON.stringify({ word_id: 'w1', verdict: 'wrong' }) });
  const j = await handler(new Request(
    'http://modules.local/api/flag', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ word_id: 'w1', verdict: 'wrong' }) }),
    ctx);
  expect(j.status).toBe(p.status);
  expect(norm(await j.text())).toBe(norm(await p.text()));
  // flags.db written both sides
  for (const root of [pyRoot, jsRoot]) {
    const db = new Database(path.join(root, 'flags.db'),
      { readonly: true });
    const rows = db.query('select word_id, verdict, source'
      + ' from verdict').all();
    expect(rows).toEqual([{ word_id: 'w1', verdict: 'wrong',
      source: 'web' }]);
    db.close();
  }
  const bad = await handler(new Request(
    'http://modules.local/api/flag', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ word_id: 'w1', verdict: 'bogus' }) }),
    ctx);
  const badPy = await fetch(py.base + '/ransom/api/flag', {
    method: 'POST',
    headers: { 'content-type': 'application/json',
      cookie: pyCookie, connection: 'close' },
    body: JSON.stringify({ word_id: 'w1', verdict: 'bogus' }) });
  expect(bad.status).toBe(badPy.status);
  expect(await bad.text()).toBe(await badPy.text());
  const unknown = await handler(new Request(
    'http://modules.local/api/flag', {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie },
      body: JSON.stringify({ word_id: 'nope' }) }), ctx);
  expect(unknown.status).toBe(400);
  expect((await unknown.json()).error).toBe('unknown word_id');
});

test('say refusal paths via render worker', async () => {
  await parity({ jsPath: '/api/say', method: 'POST',
    body: { text: 'hello' } });
  await parity({ jsPath: '/api/say', method: 'POST',
    headers: SERVICE, body: { text: '' } });
  await parity({ jsPath: '/api/say', method: 'POST',
    headers: SERVICE,
    body: { text: 'hello', engine: 'bogus' } });
  await parity({ jsPath: '/api/say', method: 'POST',
    headers: SERVICE,
    body: { text: 'qqzzxx unknownword', seed: 7 } });
});
