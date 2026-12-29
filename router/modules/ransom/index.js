// ransom native module, ported from web/server.py
// (tenant mode: env is the router assertion, shell is the
// local build, no switch fetch / preview-shell fetch).
// say renders spawn the existing python render worker
// (web/render_worker.py under RANSOM_CODE_ROOT) — this
// process never imports numpy, same as the python tenant.
// coverage aggregation runs in a worker thread on cache
// miss so it cannot stall the router event loop.
// config from ctx.vars only.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { pyJson, sha256hex, timingEq, openDb, parseCookies }
  from '../_shared/http.js';

const SESSION_TTL = 30 * 24 * 3600;
const SERVICE_RATE_LIMIT = 30;
const serviceHits = [];
const loginFails = new Map();
let coverageCache = { key: null, stats: null };
let sayChain = Promise.resolve();

const root = (vars) => vars.RANSOM_ROOT || '.';
const codeRoot = (vars) => vars.RANSOM_CODE_ROOT || root(vars);
const webDir = (vars) => path.join(codeRoot(vars), 'web');
const hashOf = (vars, name) =>
  (vars[name] || '').trim().toLowerCase();
const sessionSecret = (vars) =>
  vars.RANSOM_SESSION_SECRET
  || hashOf(vars, 'RANSOM_PASSCODE_HASH') || 'unset';

function makeSession(vars) {
  const exp = Math.floor(Date.now() / 1000) + SESSION_TTL;
  const sig = crypto.createHmac('sha256', sessionSecret(vars))
    .update(String(exp)).digest('hex');
  return `${exp}.${sig}`;
}

function validSession(vars, token) {
  if (!token || !token.includes('.')) return false;
  const i = token.indexOf('.');
  const expS = token.slice(0, i), sig = token.slice(i + 1);
  if (!/^-?\d+$/.test(expS)) return false;
  if (Number(expS) < Math.floor(Date.now() / 1000)) return false;
  const want = crypto.createHmac('sha256', sessionSecret(vars))
    .update(expS).digest('hex');
  return timingEq(sig, want);
}

function passcodeOk(vars, passcode) {
  if (typeof passcode !== 'string' || !passcode.trim())
    return false;
  const got = sha256hex(passcode.trim());
  let ok = false;
  for (const want of [hashOf(vars, 'RANSOM_PASSCODE_HASH'),
      hashOf(vars, 'RANSOM_GUEST_PASSCODE_HASH'),
      hashOf(vars, 'RANSOM_GUEST2_PASSCODE_HASH')])
    if (want) ok = timingEq(got, want) || ok;
  return ok;
}

function serviceAuthed(vars, req) {
  const token = (vars.RANSOM_SERVICE_TOKEN || '').trim();
  if (!token) return false;
  let presented = req.headers.get('x-ransom-service-token');
  if (!presented) {
    const auth = req.headers.get('authorization') || '';
    if (auth.toLowerCase().startsWith('bearer '))
      presented = auth.slice(7);
  }
  if (!presented) return false;
  return timingEq(presented.trim(), token);
}

function sessionAuthed(vars, req) {
  const cookies = parseCookies(req.headers.get('cookie'));
  return validSession(vars, cookies['ransom-session']);
}
const authed = (vars, req) =>
  serviceAuthed(vars, req) || sessionAuthed(vars, req);

function serviceRateOk() {
  const now = Date.now() / 1000;
  while (serviceHits.length && now - serviceHits[0] >= 60)
    serviceHits.shift();
  if (serviceHits.length >= SERVICE_RATE_LIMIT) return false;
  serviceHits.push(now);
  return true;
}

function clientIp(req) {
  const xff = req.headers.get('x-forwarded-for') || '';
  if (xff) return xff.split(',')[0].trim();
  return 'unknown';
}

async function coveragePayload(vars) {
  const dbPath = path.join(root(vars), 'ransom.db');
  let key = null;
  try {
    const st = fs.statSync(dbPath, { bigint: true });
    key = `${dbPath}|${st.mtimeNs}|${st.size}`;
  } catch {}
  if (key !== null && coverageCache.key === key)
    return coverageCache.stats;
  const stats = await new Promise((resolve, reject) => {
    const worker = new Worker(
      new URL('./coverage-worker.js', import.meta.url).pathname);
    worker.onmessage = (e) => {
      worker.terminate();
      if (e.data.ok) resolve(e.data.stats);
      else reject(new Error(e.data.error));
    };
    worker.onerror = (e) => {
      worker.terminate();
      reject(new Error(e.message || 'coverage worker failed'));
    };
    worker.postMessage(dbPath);
  });
  if (key !== null) coverageCache = { key, stats };
  return stats;
}

function corpusPayload(vars) {
  const db = openDb(path.join(root(vars), 'ransom.db'));
  try {
    const rows = db.query(
      'select a.name as name, s.title as title from song s'
      + ' join artist a on a.id = s.artist_id'
      + ' where exists (select 1 from ingest_stage i'
      + '  where i.song_external_id = s.external_id'
      + "  and i.stage in ('segment', 'done'))"
      + ' order by lower(a.name), lower(s.title)').all();
    const artists = new Map();
    for (const row of rows) {
      if (!artists.has(row.name)) artists.set(row.name, []);
      const songs = artists.get(row.name);
      if (!songs.includes(row.title)) songs.push(row.title);
    }
    return { artists: [...artists.entries()]
        .map(([name, songs]) => ({ name, songs })),
      song_count: [...artists.values()]
        .reduce((a, s) => a + s.length, 0) };
  } finally { db.close(); }
}

const FLAG_VERDICTS = ['wrong', 'cut_off', 'great'];
const FLAG_SCHEMA = `
create table if not exists verdict (
  id text primary key,
  word_id text not null,
  verdict text not null check (verdict in ('wrong','cut_off','great')),
  note text,
  created_at text not null,
  source text);
create index if not exists idx_verdict_word on verdict(word_id, created_at);
`;

function flagWord(vars, wordId, verdict) {
  const db = openDb(path.join(root(vars), 'ransom.db'));
  let row;
  try {
    row = db.query(
      'select w.lemma as lemma, a.name as name from word w'
      + ' join artist a on a.id = w.artist_id where w.id = ?')
      .get(wordId);
  } finally { db.close(); }
  if (!row) throw new Error('unknown word_id');
  if (!FLAG_VERDICTS.includes(verdict))
    throw new Error(`unknown verdict '${verdict}' (known: `
      + `${FLAG_VERDICTS.join(', ')})`);
  if (!wordId) throw new Error('word_id required');
  // flags.db beside the resolved corpus db: preview's
  // ransom.db symlinks into prod, so both envs share one.
  const flagsPath = vars.RANSOM_FLAGS_DB || path.join(
    path.dirname(fs.realpathSync(
      path.join(root(vars), 'ransom.db'))), 'flags.db');
  const flags = openDb(flagsPath);
  try {
    flags.exec('pragma journal_mode=wal');
    flags.exec(FLAG_SCHEMA);
    const id = crypto.randomUUID().replace(/-/g, '');
    const now = new Date().toISOString().replace(/\.\d{3}Z$/, 'Z');
    flags.query('insert into verdict (id, word_id, verdict,'
      + ' note, created_at, source) values (?,?,?,?,?,?)')
      .run(id, wordId, verdict, null, now, 'web');
    return { ok: true, word_id: wordId, verdict,
      lemma: row.lemma, artist: row.name, flag_id: id };
  } finally { flags.close(); }
}

function saySentence(vars, opts) {
  const { text, engine } = opts;
  if (!['rubberband', 'ffmpeg', 'phasevocoder'].includes(engine))
    return Promise.reject(new Error(`unknown engine: ${engine}`));
  if (!text.trim())
    return Promise.reject(
      new Error('nothing to say: no words in input'));
  const req = { root: root(vars), ...opts };
  const env = {
    PATH: vars.PATH || '/usr/bin:/bin',
    HOME: vars.HOME || '/tmp',
    RANSOM_ROOT: root(vars),
    RANSOM_CODE_ROOT: codeRoot(vars),
    PYTHONPATH: codeRoot(vars),
    MALLOC_ARENA_MAX: '2',
    PYTHONUNBUFFERED: '1',
  };
  if (vars.RANSOM_RENDER_LOCK)
    env.RANSOM_RENDER_LOCK = vars.RANSOM_RENDER_LOCK;
  // one say pipeline at a time, end to end (same lock the
  // python tenant holds; the worker flock serializes
  // box-wide across envs/processes).
  const run = () => new Promise((resolve, reject) => {
    const proc = spawn(vars.RANSOM_PYTHON || 'python3',
      [path.join(codeRoot(vars), 'web', 'render_worker.py')],
      { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '', errOut = '';
    const timer = setTimeout(() => proc.kill('SIGKILL'), 180000);
    proc.stdout.on('data', (d) => { out += d; });
    proc.stderr.on('data', (d) => { errOut += d; });
    proc.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`render worker spawn: ${e.message}`));
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      const lines = out.split('\n').filter((l) => l.trim());
      if (code !== 0 || !lines.length)
        return reject(new Error(`render worker rc=${code}: `
          + errOut.trim().slice(-500)));
      let payload;
      try { payload = JSON.parse(lines.at(-1)); }
      catch { return reject(new Error('render worker bad json')); }
      if (payload.kind === 'value')
        return reject(Object.assign(new Error(payload.error),
          { valueError: true }));
      resolve(payload);
    });
    proc.stdin.end(JSON.stringify(req));
  });
  const result = sayChain.then(run, run);
  sayChain = result.catch(() => {});
  return result;
}

export default async function handler(req, ctx) {
  const vars = ctx.vars || {};
  const url = new URL(req.url);
  const route = url.pathname;
  const mode = ctx.env === 'preview' ? 'preview' : 'prod';
  const method = req.method === 'HEAD' ? 'GET' : req.method;

  const cors = {};
  const origin = req.headers.get('origin') || '';
  if (['https://ransom.casuconsulto.click',
      'https://ransom.preview.casuconsulto.click']
      .includes(origin)) {
    cors['access-control-allow-origin'] = origin;
    cors['access-control-allow-credentials'] = 'true';
    cors.vary = 'Origin';
  }
  const send = (status, body, ctype, extra = {}) =>
    new Response(req.method === 'HEAD' ? null : body, {
      status,
      headers: { 'content-type': ctype,
        'x-robots-tag': 'noindex',
        'x-served-from': mode,
        'x-env-source': 'tenant',
        ...cors, ...extra } });
  const json = (status, obj, extra = {}) =>
    send(status, pyJson(obj, { ensureAscii: true }),
      'application/json', extra);

  if (method === 'OPTIONS')
    return send(204, '', 'text/plain', {
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'Content-Type',
      'access-control-max-age': '86400' });

  if (method === 'GET') {
    if (route === '/' || route === '/index.html') {
      const body = fs.readFileSync(
        path.join(webDir(vars), 'index.html'));
      const text = body.toString('utf8')
        .replaceAll('__RANSOM_SERVER_MODE__', mode);
      return send(200, text, 'text/html; charset=utf-8',
        { 'cache-control': 'no-cache' });
    }
    if (route.startsWith('/assets/')) {
      const rel = route.slice('/assets/'.length);
      if (!/^[A-Za-z0-9_./-]+\.(css|woff2)$/.test(rel)
          || rel.split('/').includes('..'))
        return json(404, { error: 'not found' });
      const f = path.join(webDir(vars), 'assets', rel);
      if (!fs.existsSync(f) || !fs.statSync(f).isFile())
        return json(404, { error: 'not found' });
      const isCss = rel.endsWith('.css');
      return send(200, fs.readFileSync(f),
        isCss ? 'text/css; charset=utf-8' : 'font/woff2',
        { 'cache-control': isCss
          ? 'public, max-age=3600, must-revalidate'
          : 'public, max-age=86400' });
    }
    if (route === '/og-image.png')
      return send(200,
        fs.readFileSync(path.join(webDir(vars), 'og-image.png')),
        'image/png');
    if (route === '/health')
      return json(200, { ok: true, service: 'ransom' });
    if (route === '/.deploy-token') {
      const f = path.join(root(vars), '.deploy-token');
      if (fs.existsSync(f))
        return send(200, fs.readFileSync(f), 'text/plain');
      return send(404, 'no token\n', 'text/plain');
    }
    if (route === '/api/me')
      return json(200, { authed: authed(vars, req) });
    if (route === '/api/coverage') {
      if (!authed(vars, req))
        return json(401, { error: 'passcode required' });
      return json(200, await coveragePayload(vars));
    }
    if (route === '/api/corpus') {
      if (!authed(vars, req))
        return json(401, { error: 'passcode required' });
      return json(200, corpusPayload(vars));
    }
    const m = route.match(/^\/renders\/([0-9a-f]{16})\.wav$/);
    if (m) {
      if (!authed(vars, req))
        return json(401, { error: 'passcode required' });
      const f = path.join(root(vars), 'renders', `${m[1]}.wav`);
      if (!fs.existsSync(f))
        return json(404, { error: 'no such render' });
      // streamed, never whole into the heap
      return new Response(
        req.method === 'HEAD' ? null
          : fs.createReadStream(f),
        { status: 200, headers: {
          'content-type': 'audio/wav',
          'content-length': String(fs.statSync(f).size),
          'x-robots-tag': 'noindex',
          'x-served-from': mode,
          'x-env-source': 'tenant',
          'cache-control': 'private, max-age=86400',
          ...cors } });
    }
    return json(404, { error: 'not found' });
  }

  if (method === 'POST') {
    const raw = Buffer.from(await req.arrayBuffer());
    let body;
    if (raw.length > 65536)
      return json(400, { error: 'invalid json' });
    try { body = JSON.parse(raw.toString('utf8') || '{}'); }
    catch { return json(400, { error: 'invalid json' }); }
    if (!body || typeof body !== 'object') body = {};
    if (route === '/api/auth') {
      const ip = clientIp(req);
      const now = Date.now() / 1000;
      if (loginFails.size > 1024) loginFails.clear();
      const fails = (loginFails.get(ip) || [])
        .filter((t) => now - t < 600);
      if (fails.length >= 10)
        return json(429, { error: 'too many tries, wait' });
      if (!hashOf(vars, 'RANSOM_PASSCODE_HASH')
          && !hashOf(vars, 'RANSOM_GUEST_PASSCODE_HASH'))
        return json(503, { error: 'auth not configured' });
      if (!passcodeOk(vars, String(body.passcode || ''))) {
        fails.push(now);
        loginFails.set(ip, fails);
        return json(401, { error: 'wrong passcode' });
      }
      return json(200, { ok: true }, { 'set-cookie':
        `ransom-session=${makeSession(vars)}; Path=/; `
        + `Max-Age=${SESSION_TTL}; HttpOnly; Secure; `
        + 'SameSite=Lax' });
    }
    if (route === '/api/logout')
      return json(200, { ok: true }, { 'set-cookie':
        'ransom-session=; Path=/; Max-Age=0; HttpOnly; '
        + 'Secure; SameSite=Lax' });
    if (route === '/api/say') {
      if (!authed(vars, req))
        return json(401, { error: 'passcode required' });
      if (serviceAuthed(vars, req) && !serviceRateOk())
        return json(429, { error: 'service rate limit' });
      const num = (v, dflt) => {
        const n = Number(v);
        return v === null || v === undefined || v === ''
          || Number.isNaN(n) ? dflt : n;
      };
      const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      try {
        const payload = await saySentence(vars, {
          text: String(body.text || '').slice(0, 500),
          gap: clamp(num(body.gap, 0), -0.05, 1.0),
          engine: String(body.engine || 'rubberband'),
          pitch: clamp(num(body.pitch, 0), -12.0, 12.0),
          pitch_vary: clamp(num(body.pitch_vary, 0), 0.0, 6.0),
          seed: Math.trunc(num(body.seed, 0)),
          boundary_extend: body.boundary_extend !== false,
          timing: body.timing === 'constant' ? 'constant' : 'model',
          speechiness: clamp(num(body.speechiness, 1.0), 0.0, 2.0),
          artist: body.artist
            ? String(body.artist).slice(0, 64) : null,
        });
        return json(200, payload);
      } catch (e) {
        if (e.valueError
            || /^(unknown engine|nothing to say)/.test(e.message))
          return json(400, { error: e.message });
        ctx.log?.(`say failed: ${e.message}`);
        return json(500, { error: 'render failed' });
      }
    }
    if (route === '/api/flag') {
      if (!sessionAuthed(vars, req))
        return json(401, { error: 'passcode required' });
      try {
        return json(200, flagWord(vars,
          String(body.word_id || ''),
          String(body.verdict || 'wrong')));
      } catch (e) {
        return json(400, { error: e.message });
      }
    }
    return json(404, { error: 'not found' });
  }

  return json(404, { error: 'not found' });
}
