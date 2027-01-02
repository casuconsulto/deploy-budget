// unified auth IdP (spec unified-auth, slice 1): oidc-lite
// authorization code + PKCE, username/password accounts,
// passkey register/login from session, opaque sessions +
// introspection, invite-only signup (open designed-in, off).
// handler (req, ctx); config from ctx.vars + ctx.dataDir +
// ctx.secretDir, never process env. fail closed: no store
// path or no secret dir = 503 on everything but healthz naming it.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { esc, innerPath, jsonRespond, respond } from '../_shared.mjs';
import {
  audit, createPrincipal, createSession, grantRole, grantScope,
  hasScope, newId, nowS, openStore, principalById,
  principalByUsername, randToken, rolesFor, scopeAllowed,
  scopesFor, sessionForToken, sha256hex,
} from './store.js';
import { CLIENT_DEFS } from './clients.js';
import { NEVER_EXPIRES, deleteClient, giveGrant, knownScopes,
  listApiTokens, listClients, mintApiToken, mintClient,
  revokeApiToken, revokeGrant, updateClient } from './mint.js';
import { ensureTacitus, handleMintApi } from './mint-api.js';
import { approvePairing, checkin, ensureDeviceTables,
  listDevices, refresh as deviceRefresh, registerDevice,
  revokeDevice, sendGrant, deviceById } from './device.js';
import { consumeReset, decideResetRequest, issueReset,
  mailerState, recordResetRequest, requestEmailReset,
  setEmail, verifyEmail } from './recovery.js';
import {
  PASSKEY_JS, WebAuthnError, creationOptions, credentialIdOf,
  finishAssertion, finishEnrollment, requestOptions,
} from './webauthn.js';

const HOST = 'auth.casuconsulto.click';
const ISSUER = `https://${HOST}`;
const COOKIE = '__Host-auth_session';
const CODE_TTL_S = 300;
const ACCESS_TTL_S = 3600;
const ID_TOKEN_TTL_S = 600;
const STEPUP_S = 600;
const SETUP_TTL_S = 72 * 3600;
const INVITE_TTL_S = 7 * 86400;

const json = (status, obj, headers = {}) =>
  jsonRespond(status, obj, { indent: null, trailingNewline: false, headers });
const html = (status, body, headers = {}) =>
  respond(status, body, 'text/html; charset=utf-8',
    { 'cache-control': 'no-store', ...headers });

let cached = null; // {key, db, signing}
function loadSigning(secretDir) {
  const p = path.join(secretDir, 'signing-key.json');
  if (fs.existsSync(p)) {
    const data = JSON.parse(fs.readFileSync(p, 'utf8'));
    if (!data.kid || !data.private_jwk || !data.public_jwk)
      throw new Error('signing key file malformed');
    return data;
  }
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ec',
    { namedCurve: 'P-256' });
  const data = {
    kid: randToken(9),
    private_jwk: privateKey.export({ format: 'jwk' }),
    public_jwk: publicKey.export({ format: 'jwk' }),
    created_at: new Date().toISOString(),
  };
  fs.mkdirSync(secretDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(p, JSON.stringify(data) + '\n', { mode: 0o600 });
  fs.chmodSync(p, 0o600);
  return data;
}
function context(ctx) {
  const vars = ctx.vars || {};
  const dataDir = ctx.dataDir || vars.AUTH_DATA_DIR;
  const secretDir = ctx.secretDir || vars.AUTH_SECRET_DIR;
  if (!dataDir || !secretDir) return null;
  const key = `${dataDir}|${secretDir}`;
  if (cached?.key === key) return cached;
  const db = openStore(path.join(dataDir, 'auth.db'));
  ensureDeviceTables(db);
  const signing = loadSigning(secretDir);
  seedTestClient(db);
  seedDeclaredClients(db, vars);
  cached = { key, db, signing, dataDir, secretDir, vars,
    rpId: vars.AUTH_RP_ID || HOST,
    origin: vars.AUTH_ORIGIN || ISSUER,
    readTokenHash: vars.AUTH_READ_TOKEN
      ? sha256hex(vars.AUTH_READ_TOKEN) : null };
  ensureBootstrap(cached);
  ensureTacitus(db, secretDir);
  return cached;
}
function seedDeclaredClients(db, vars) {
  for (const def of CLIENT_DEFS) {
    const secret = vars[def.secret_var];
    db.prepare(`insert into clients (client_id, name,
      redirect_uris, allowed_scopes, environment, secret_hash,
      created_at) values (?, ?, ?, ?, ?, ?, ?)
      on conflict(client_id) do update set name = excluded.name,
      redirect_uris = excluded.redirect_uris,
      allowed_scopes = excluded.allowed_scopes,
      environment = excluded.environment, source = 'code',
      secret_hash = coalesce(excluded.secret_hash,
        clients.secret_hash)`)
      .run(def.client_id, def.name,
        JSON.stringify(def.redirect_uris),
        JSON.stringify(def.allowed_scopes), def.environment,
        secret ? sha256hex(secret) : null, nowS());
  }
}
function seedTestClient(db) {
  db.prepare(`insert or ignore into clients (client_id, name,
    redirect_uris, allowed_scopes, environment, created_at)
    values (?, ?, ?, ?, 'prod', ?)`)
    .run('auth-test-client', 'auth test client (slice 1 proof, removable)',
      JSON.stringify([`${ISSUER}/test/callback`]),
      JSON.stringify(['openid', 'profile', 'estate:store:read']), nowS());
}
// bootstrap: no principals -> one-time setup token, hash at
// rest, plaintext only in secret_dir/bootstrap-token.txt
// (mode 600) for the parent to hand oz the claim link.
function ensureBootstrap(c) {
  const n = c.db.prepare('select count(*) as n from principals').get().n;
  if (n > 0) return;
  const live = c.db.prepare(`select * from setup_tokens
    where used_at is null and expires_at > ?`).get(nowS());
  const file = path.join(c.secretDir, 'bootstrap-token.txt');
  if (live && fs.existsSync(file)) return;
  const token = randToken(32);
  c.db.prepare('delete from setup_tokens').run();
  c.db.prepare(`insert into setup_tokens (token_hash, created_at,
    expires_at) values (?, ?, ?)`)
    .run(sha256hex(token), nowS(), nowS() + SETUP_TTL_S);
  fs.writeFileSync(file, token + '\n', { mode: 0o600 });
  fs.chmodSync(file, 0o600);
  audit(c.db, { kind: 'bootstrap', outcome: 'setup-token-issued' });
}

const b64urlJson = (obj) =>
  Buffer.from(JSON.stringify(obj)).toString('base64url');
function signIdToken(c, claims) {
  const header = { alg: 'ES256', typ: 'JWT', kid: c.signing.kid };
  const input = `${b64urlJson(header)}.${b64urlJson(claims)}`;
  const key = crypto.createPrivateKey(
    { key: c.signing.private_jwk, format: 'jwk' });
  const sig = crypto.sign('sha256', Buffer.from(input),
    { key, dsaEncoding: 'ieee-p1363' });
  return `${input}.${sig.toString('base64url')}`;
}
function csrfFor(c, sessionToken) {
  return sha256hex(`csrf:${sessionToken}:${c.signing.kid}`).slice(0, 32);
}
function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}
function sessionCookie(token, maxAge) {
  return `${COOKIE}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${maxAge}`;
}
function clientIp(req) {
  return (req.headers.get('x-forwarded-for') || '').split(',')[0].trim()
    || req.headers.get('x-real-ip') || 'unknown';
}
function page(title, body) {
  return `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex">
<title>${esc(title)} · casuconsulto auth</title>
<meta property="og:title" content="casuconsulto auth">
<meta property="og:description" content="one login for casuconsulto.click">
<meta property="og:image" content="${ISSUER}/og.png">
<meta property="og:url" content="${ISSUER}/">
<meta name="twitter:card" content="summary_large_image">
<style>:root{color-scheme:dark;--bg:#070a07;--panel:#0d120d;--fg:#d9e8d9;
--muted:#93a893;--line:#2c3d2c;--accent:#39ff6a;--accent2:#ff4fd8;
--accent3:#35e0ff;--on-accent:#04140a}
@media (prefers-color-scheme:light){:root{color-scheme:light;--bg:#eef2ee;
--panel:#ffffff;--fg:#142014;--muted:#4d5f4d;--line:#b9c9b9;
--accent:#0a7a2e;--accent2:#b3008f;--accent3:#00708a;--on-accent:#ffffff}}
*{box-sizing:border-box}
body{font:16px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;
margin:0;padding:1rem;max-width:44rem;margin-inline:auto;color:var(--fg);
background:var(--bg);
background-image:repeating-linear-gradient(0deg,transparent 0 3px,
rgba(57,255,106,.025) 3px 4px)}
header{margin:.5rem 0 1.2rem}
header strong{font-size:1.25rem;letter-spacing:.02em;
text-shadow:2px 0 var(--accent2),-2px 0 var(--accent3)}
header strong::after{content:" ▚";color:var(--accent);text-shadow:none}
h1{font-size:1.4rem}a{color:var(--accent3)}
label{display:block;margin:.7rem 0}
input,select,button{font:inherit;padding:.55rem;width:100%;
background:var(--panel);color:var(--fg);border:1px solid var(--line);
border-radius:2px}
input:focus,select:focus,button:focus-visible,a:focus-visible,
summary:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
button{cursor:pointer;margin:.4rem 0;border-color:var(--accent);
color:var(--accent);font-weight:600}
button:hover{background:var(--accent);color:var(--on-accent)}
details{border:1px solid var(--line);background:var(--panel);
padding:.6rem;margin:.6rem 0;border-radius:2px}
summary{cursor:pointer;font-weight:600}
summary::marker{color:var(--accent)}
table{display:block;overflow-x:auto;border-collapse:collapse}
td,th{border:1px solid var(--line);padding:.3rem .5rem;text-align:left}
th{color:var(--accent)}
.muted{color:var(--muted)}
.err{border:1px solid var(--accent2);padding:.5rem;background:var(--panel)}
code{color:var(--accent);word-break:break-all}
.scope-field{margin:.7rem 0}.scope-label{display:block;margin-bottom:.3rem}
.scope-picker{display:flex;flex-wrap:wrap;gap:.4rem;align-items:center;
border:1px solid var(--line);background:var(--panel);padding:.4rem;
border-radius:2px}
.scope-picker .chips{display:contents}
.scope-picker .chip{display:inline-flex;align-items:center;gap:.45rem;
width:auto;min-height:2.4rem;margin:0;padding:.35rem .6rem;
border:1px solid var(--accent);color:var(--fg);border-radius:999px}
.scope-picker .chip .x{font-weight:700;color:var(--accent2)}
.scope-picker .chip:hover{background:var(--panel);color:var(--fg)}
.scope-picker input[type=text]{flex:1 1 10rem;width:auto;min-height:2.4rem;
border:0;background:transparent;padding:.35rem}
.scope-msg{margin:.3rem 0 0;min-height:1.2em}</style></head>
<body><header><strong>casuconsulto auth</strong></header>${body}</body></html>`;
}
const errPage = (status, msg) =>
  html(status, page('error', `<p class="err">${esc(msg)}</p>
<p><a href="/login">log in</a></p>`));

async function readForm(req) {
  const form = await req.formData().catch(() => null);
  const out = {};
  if (form) for (const [k, v] of form.entries())
    if (typeof v === 'string') out[k] = v;
  return out;
}
async function readJson(req) {
  try { return await req.json(); } catch { return null; }
}
function checkCsrf(c, req, sessionToken, form) {
  const given = form?.csrf || req.headers.get('x-csrf-token') || '';
  const want = csrfFor(c, sessionToken);
  return given.length === want.length
    && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want));
}
// a fresh login ceremony is the same assurance as a step-up
// confirm: either one inside the window satisfies step-up.
// step-up exists for stale sessions, not to re-ask right after
// logging in (oz, 2027-01-01).
function stepupFresh(session) {
  return stepupUntil(session) > nowS();
}
function stepupUntil(session) {
  return Math.max(session.stepup_until || 0,
    (session.created_at || 0) + STEPUP_S);
}

// ---- password login with rate limit + backoff -------------
function attemptKey(username, ip) {
  return `${String(username || '').toLowerCase()}|${ip}`;
}
function lockedFor(db, key) {
  const row = db.prepare('select * from login_attempts where key = ?')
    .get(key);
  return row && row.locked_until > nowS() ? row.locked_until : 0;
}
function recordFailure(db, key) {
  const t = nowS();
  const row = db.prepare('select * from login_attempts where key = ?')
    .get(key);
  const failures = (row?.failures || 0) + 1;
  const lockS = failures >= 5
    ? Math.min(3600, 60 * 2 ** (failures - 5)) : 0;
  db.prepare(`insert into login_attempts (key, failures, locked_until,
    last_at) values (?, ?, ?, ?)
    on conflict(key) do update set failures = excluded.failures,
    locked_until = excluded.locked_until, last_at = excluded.last_at`)
    .run(key, failures, t + lockS, t);
  return failures;
}
async function verifyPassword(principal, password) {
  if (!principal?.password_hash || !password) {
    // burn comparable time so unknown user is not obvious
    await Bun.password.hash('dummy-password-for-timing',
      { algorithm: 'argon2id' }).catch(() => {});
    return false;
  }
  return Bun.password.verify(password, principal.password_hash)
    .catch(() => false);
}
const hashPassword = (pw) =>
  Bun.password.hash(pw, { algorithm: 'argon2id' });

function loginPage(next, error = '') {
  return page('log in', `<h1>log in</h1>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/login">
<input type="hidden" name="next" value="${esc(next || '/account')}">
<label>username <input name="username" autocomplete="username" required></label>
<label>password <input type="password" name="password" autocomplete="current-password" required></label>
<button>log in</button></form>
<p><a href="/forgot">forgot password</a></p>
<button id="pk" type="button">log in with passkey</button>
<p class="muted" id="pkmsg" aria-live="polite"></p>
<script>${PASSKEY_JS}
document.getElementById('pk').onclick=async()=>{
 const msg=document.getElementById('pkmsg');
 if(!pkSupported()){msg.textContent='passkeys not supported here';return;}
 try{
  const o=await pkPost('/api/passkey/login/options',{});
  if(o.status!==200)throw new Error(o.data?.error||'options failed');
  const cred=await pkGet(o.data.options);
  const f=await pkPost('/api/passkey/login/finish',{credential:cred});
  if(f.status!==200)throw new Error(f.data?.error||'login failed');
  location.href=${JSON.stringify(next || '/account')};
 }catch(e){msg.textContent=String(e.message||e);}
};</script>`);
}
function safeNext(next) {
  return typeof next === 'string' && next.startsWith('/')
    && !next.startsWith('//') ? next : '/account';
}
async function handleLogin(c, req, url) {
  if (req.method === 'GET')
    return html(200, loginPage(safeNext(url.searchParams.get('next'))));
  const form = await readForm(req);
  const next = safeNext(form.next);
  const ip = clientIp(req);
  const key = attemptKey(form.username, ip);
  const locked = lockedFor(c.db, key);
  if (locked) {
    audit(c.db, { kind: 'login', outcome: 'locked',
      detail: `user=${form.username || ''}` });
    c.log?.('auth login failed: locked', 'warning',
      'auth.login_failed', { outcome: 'locked' });
    return html(429, loginPage(next,
      'too many attempts; wait and try again'));
  }
  const principal = principalByUsername(c.db, form.username);
  const ok = principal && !principal.disabled_at
    && await verifyPassword(principal, form.password);
  if (!ok) {
    recordFailure(c.db, key);
    audit(c.db, { principalId: principal?.id || null, kind: 'login',
      outcome: 'failure', detail: `user=${form.username || ''}` });
    c.log?.('auth login failed: bad credentials', 'warning',
      'auth.login_failed', { outcome: 'failure',
        actor: principal?.id || null });
    return html(401, loginPage(next, 'username or password incorrect'));
  }
  c.db.prepare('delete from login_attempts where key = ?').run(key);
  // session fixation: any pre-login session is revoked, new id minted
  const old = parseCookies(req)[COOKIE];
  if (old) c.db.prepare('delete from sessions where id_hash = ?')
    .run(sha256hex(old));
  const token = createSession(c.db, principal.id, 'password', ip,
    req.headers.get('user-agent'));
  audit(c.db, { principalId: principal.id, kind: 'login',
    outcome: 'success', detail: 'password' });
  return respond(303, '', 'text/plain',
    { location: next, 'set-cookie': sessionCookie(token, 30 * 86400) });
}

// ---- bootstrap setup + invite accept ----------------------
function setupPage(token, error = '') {
  return page('set up', `<h1>create the admin account</h1>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/setup">
<input type="hidden" name="token" value="${esc(token)}">
<label>username <input name="username" autocomplete="username" required></label>
<label>display name <input name="display" autocomplete="name"></label>
<label>password <input type="password" name="password" autocomplete="new-password" required minlength="10"></label>
<button>create account</button></form>`);
}
async function handleSetup(c, req, url) {
  const n = c.db.prepare('select count(*) as n from principals').get().n;
  if (n > 0) return errPage(410, 'setup is closed');
  if (req.method === 'GET') {
    const token = url.searchParams.get('token') || '';
    const row = c.db.prepare(`select * from setup_tokens
      where token_hash = ? and used_at is null and expires_at > ?`)
      .get(sha256hex(token), nowS());
    if (!row) return errPage(403, 'setup token invalid or expired');
    return html(200, setupPage(token));
  }
  const form = await readForm(req);
  const row = c.db.prepare(`select * from setup_tokens
    where token_hash = ? and used_at is null and expires_at > ?`)
    .get(sha256hex(form.token || ''), nowS());
  if (!row) return errPage(403, 'setup token invalid or expired');
  if (!/^[a-zA-Z0-9_.-]{2,40}$/.test(form.username || '')
      || (form.password || '').length < 10)
    return html(400, setupPage(form.token,
      'username 2-40 chars, password at least 10'));
  const principal = createPrincipal(c.db, {
    username: form.username, display: form.display,
    passwordHash: await hashPassword(form.password) });
  grantRole(c.db, principal.id, 'admin', 'bootstrap');
  c.db.prepare('update setup_tokens set used_at = ? where token_hash = ?')
    .run(nowS(), row.token_hash);
  try { fs.unlinkSync(path.join(c.secretDir, 'bootstrap-token.txt')); }
  catch {}
  audit(c.db, { principalId: principal.id, kind: 'bootstrap',
    outcome: 'admin-created' });
  const token = createSession(c.db, principal.id, 'password',
    clientIp(req), req.headers.get('user-agent'));
  return respond(303, '', 'text/plain', { location: '/account',
    'set-cookie': sessionCookie(token, 30 * 86400) });
}
function invitePage(token, invite, error = '') {
  return page('accept invite', `<h1>create your account</h1>
<p>role: ${esc(invite.role)} · scopes: ${esc(invite.scopes)}</p>
${error ? `<p class="err">${esc(error)}</p>` : ''}
<form method="post" action="/invite/accept">
<input type="hidden" name="token" value="${esc(token)}">
<label>username <input name="username" autocomplete="username" required></label>
<label>display name <input name="display" autocomplete="name"></label>
<label>email (optional, for password reset) <input type="email" name="email" autocomplete="email"></label>
<label>password <input type="password" name="password" autocomplete="new-password" required minlength="10"></label>
<button>create account</button></form>`);
}
async function handleInvite(c, req, url, p) {
  if (p === '/invite/accept' && req.method === 'POST') {
    const form = await readForm(req);
    const invite = c.db.prepare(`select * from invites
      where token_hash = ? and used_at is null and expires_at > ?`)
      .get(sha256hex(form.token || ''), nowS());
    if (!invite) return errPage(403, 'invite invalid, used, or expired');
    if (!/^[a-zA-Z0-9_.-]{2,40}$/.test(form.username || '')
        || (form.password || '').length < 10)
      return html(400, invitePage(form.token, invite,
        'username 2-40 chars, password at least 10'));
    if (principalByUsername(c.db, form.username))
      return html(409, invitePage(form.token, invite, 'username taken'));
    const principal = createPrincipal(c.db, {
      username: form.username, display: form.display,
      email: form.email || null,
      passwordHash: await hashPassword(form.password) });
    grantRole(c.db, principal.id, invite.role, invite.created_by);
    for (const s of JSON.parse(invite.scopes || '[]'))
      grantScope(c.db, principal.id, s, invite.created_by);
    c.db.prepare(`update invites set used_at = ?, used_by = ?
      where token_hash = ?`).run(nowS(), principal.id, invite.token_hash);
    audit(c.db, { principalId: principal.id, kind: 'invite',
      outcome: 'accepted', detail: `role=${invite.role}` });
    const token = createSession(c.db, principal.id, 'password',
      clientIp(req), req.headers.get('user-agent'));
    return respond(303, '', 'text/plain', { location: '/account',
      'set-cookie': sessionCookie(token, 30 * 86400) });
  }
  const token = url.searchParams.get('token') || '';
  const invite = c.db.prepare(`select * from invites
    where token_hash = ? and used_at is null and expires_at > ?`)
    .get(sha256hex(token), nowS());
  if (!invite) return errPage(403, 'invite invalid, used, or expired');
  return html(200, invitePage(token, invite));
}

// ---- account ui -------------------------------------------
function accountPage(c, session, token, url) {
  const me = session.principal;
  const csrf = csrfFor(c, token);
  const pairCode = (url.searchParams.get('pair') || '')
    .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
  const pageNo = Math.max(1, Number(url.searchParams.get('page')) || 1);
  const per = 20;
  const total = c.db.prepare(
    'select count(*) as n from sessions where principal_id = ?')
    .get(me.id).n;
  const sessions = c.db.prepare(`select * from sessions
    where principal_id = ? order by last_seen_at desc limit ? offset ?`)
    .all(me.id, per, (pageNo - 1) * per);
  const passkeys = c.db.prepare(
    'select * from passkeys where principal_id = ? order by created_at')
    .all(me.id);
  const fresh = stepupFresh(session);
  const isAdmin = hasScope(c.db, me.id, 'estate:admin')
    || rolesFor(c.db, me.id).includes('admin');
  const fmt = (s) => new Date(s * 1000).toISOString().slice(0, 16)
    .replace('T', ' ');
  const sessRows = sessions.map((s) => `<tr>
<td>${s.id_hash === session.id_hash ? 'this session' : esc(s.id_hash.slice(0, 8))}</td>
<td>${esc(s.auth_method)}</td><td>${fmt(s.created_at)}</td>
<td>${fmt(s.last_seen_at)}</td><td>${esc(s.ip || '')}</td>
<td><form method="post" action="/account/sessions/revoke">
<input type="hidden" name="csrf" value="${csrf}">
<input type="hidden" name="id_hash" value="${esc(s.id_hash)}">
<button>revoke</button></form></td></tr>`).join('');
  const pkRows = passkeys.map((k) => `<tr>
<td>${esc(k.label || k.credential_id.slice(0, 12))}</td>
<td>${fmt(k.created_at)}</td>
<td>${fresh ? `<form method="post" action="/account/passkeys/remove">
<input type="hidden" name="csrf" value="${csrf}">
<input type="hidden" name="credential_id" value="${esc(k.credential_id)}">
<button>remove</button></form>` : ''}</td></tr>`).join('');
  return page('account', `<h1>${esc(me.display || me.username)}</h1>
<p class="muted">@${esc(me.username)} · roles:
${esc(rolesFor(c.db, me.id).join(', ') || 'none')} · scopes:
${esc(scopesFor(c.db, me.id).join(' '))}</p>
<details open><summary>sessions (${total})</summary>
<table><tr><th>session</th><th>method</th><th>created</th>
<th>last seen</th><th>ip</th><th></th></tr>${sessRows}</table>
<p>${pageNo > 1 ? `<a href="/account?page=${pageNo - 1}">prev</a>` : ''}
${total > pageNo * per ? `<a href="/account?page=${pageNo + 1}">next</a>` : ''}</p>
${fresh ? `<form method="post" action="/account/sessions/revoke-all">
<input type="hidden" name="csrf" value="${csrf}">
<button>revoke all sessions</button></form>` : ''}</details>
<details open><summary>passkeys (${passkeys.length})</summary>
<table><tr><th>credential</th><th>created</th><th></th></tr>${pkRows}</table>
${fresh ? '<button id="enroll" type="button">register passkey</button>' : ''}
<p class="muted" id="pkmsg" aria-live="polite"></p></details>
<details open><summary>devices</summary>
<table><tr><th>device</th><th>state</th><th>scopes</th><th>last check-in</th><th></th></tr>
${listDevices(c.db, me.id).map((d) => `<tr><td>${esc(d.name)}</td>
<td>${esc(d.status)}</td><td>${esc(JSON.parse(d.scopes).join(' '))}</td>
<td>${d.last_checkin_at ? fmt(d.last_checkin_at) : 'never'}</td>
<td>${d.status === 'paired' && fresh ? `<form method="post" action="/account/devices/send-grant" style="display:inline">
<input type="hidden" name="csrf" value="${csrf}">
<input type="hidden" name="device_id" value="${esc(d.id)}">
<button>send login</button></form>
<form method="post" action="/account/devices/revoke" style="display:inline">
<input type="hidden" name="csrf" value="${csrf}">
<input type="hidden" name="device_id" value="${esc(d.id)}">
<button>revoke</button></form>` : ''}</td></tr>`).join('')}</table>
${fresh ? `<form method="post" action="/account/devices/pair">
<input type="hidden" name="csrf" value="${csrf}">
<label>pairing code from device <input name="code" required value="${esc(pairCode)}"></label>
<button>pair device</button></form>` : ''}
<p class="muted">${pairCode && !fresh
    ? 'pairing code received from device link. confirm below, then pair. '
    : pairCode
      ? 'pairing code prefilled from device link. check the device name and scopes above, then pair. '
      : ''}pairing shows the device name and scopes above;
consent binds to what is shown. revoke-all includes devices.</p></details>
<details${pairCode && !fresh ? ' open' : ''}><summary>step-up</summary>
<p class="muted">step-up ${fresh
    ? `active until ${fmt(stepupUntil(session))}` : 'not active'}.</p>
${fresh ? '' : `<form method="post" action="/account/stepup">
<input type="hidden" name="csrf" value="${csrf}">
${pairCode ? `<input type="hidden" name="pair" value="${esc(pairCode)}">` : ''}
<label>password <input type="password" name="password" autocomplete="current-password"></label>
<button>confirm with password</button></form>
<button id="pkstep" type="button">confirm with passkey</button>`}</details>
<details><summary>recovery email</summary>
<p class="muted">${me.email
    ? `${esc(me.email)} ${me.email_verified_at ? '(verified)' : '(unverified)'}`
    : 'none set'} · mailer: ${esc(mailerState(c.vars))}</p>
<form method="post" action="/account/email">
<input type="hidden" name="csrf" value="${csrf}">
<label>email <input type="email" name="email" autocomplete="email" required></label>
<button>send verification link</button></form></details>
${isAdmin ? `<details><summary>password resets</summary>
${fresh ? `<form method="post" action="/account/admin-reset">
<input type="hidden" name="csrf" value="${csrf}">
<label>username <input name="username" required></label>
<button>issue one-time reset link</button></form>` : ''}
${c.db.prepare("select * from reset_requests where status = 'pending' order by created_at").all()
  .map((r) => `<p>${esc(r.username)} via ${esc(r.channel)}
  ${esc(r.note || '')}
  ${fresh ? `<form method="post" action="/account/reset-requests/decide" style="display:inline">
  <input type="hidden" name="csrf" value="${csrf}">
  <input type="hidden" name="id" value="${esc(r.id)}">
  <button name="decision" value="approve">approve</button>
  <button name="decision" value="deny">deny</button></form>` : ''}</p>`).join('')
  || '<p class="muted">no pending reset requests</p>'}
</details>
<details><summary>invite</summary>
<form method="post" action="/account/invites">
<input type="hidden" name="csrf" value="${csrf}">
<label>role <select name="role"><option>member</option>
<option>admin</option></select></label>
${scopePicker('extra scopes',
    { oidc: true, placeholder: 'estate:store:read' })}
<button>create invite (7 days, single use)</button></form></details>
<datalist id="known-scopes">${knownScopes(c.db, CLIENT_DEFS)
    .map((s) => `<option value="${esc(s)}"></option>`).join('')}</datalist>
${mintSections(c, csrf, fresh, url, fmt)}` : ''}
<form method="post" action="/logout">
<input type="hidden" name="csrf" value="${csrf}">
<button>log out</button></form>
<script>${PASSKEY_JS}
const msg=document.getElementById('pkmsg');
async function ceremony(optionsUrl,finishUrl){
 if(!pkSupported())throw new Error('passkeys not supported here');
 const o=await pkPost(optionsUrl,{});
 if(o.status!==200)throw new Error(o.data?.error||'options failed');
 const cred=optionsUrl.includes('register')
   ? await pkCreate(o.data.options) : await pkGet(o.data.options);
 const f=await pkPost(finishUrl,{credential:cred});
 if(f.status!==200)throw new Error(f.data?.error||'ceremony failed');
 location.reload();
}
const enrollBtn=document.getElementById('enroll');
if(enrollBtn)enrollBtn.onclick=()=>
 ceremony('/api/passkey/register/options','/api/passkey/register/finish')
 .catch(e=>msg.textContent=String(e.message||e));
const pkstepBtn=document.getElementById('pkstep');
if(pkstepBtn)pkstepBtn.onclick=()=>
 ceremony('/api/passkey/stepup/options','/api/passkey/stepup/finish')
 .catch(e=>msg.textContent=String(e.message||e));
${SCOPE_PICKER_JS}
</script>`);
}

// scope chip picker (oz, 2027-01-02): autocomplete from known
// scopes, enter/comma/pick appends a chip, chip x removes.
// chips are the state: hidden field space-joined, server
// parsing unchanged. free-typed new scopes allowed.
function scopePicker(label, { initial = [], oidc = false,
    required = false, placeholder = '' } = {}) {
  const chips = initial.map((s) =>
    `<button type="button" class="chip" data-chip="${esc(s)}"
aria-label="remove scope ${esc(s)}">${esc(s)} <span class="x"
aria-hidden="true">×</span></button>`).join('');
  return `<div class="scope-field">
<span class="scope-label">${esc(label)}</span>
<div class="scope-picker" data-scope-picker data-oidc="${oidc ? '1' : ''}"
data-required="${required ? '1' : ''}">
<span class="chips" data-chips>${chips}</span>
<input type="text" data-scope-input list="known-scopes"
aria-label="${esc(label)}: type a scope, enter adds it"
placeholder="${esc(placeholder)}">
<input type="hidden" name="scopes" data-scope-value
value="${esc(initial.join(' '))}">
<noscript><input name="scopes" value="${esc(initial.join(' '))}"
placeholder="${esc(placeholder)}"></noscript>
</div>
<p class="muted scope-msg" data-scope-msg aria-live="polite"></p>
</div>`;
}
const SCOPE_PICKER_JS = `
const SCOPE_RE=/^[a-z0-9][a-z0-9._-]*(:([a-z0-9][a-z0-9._-]*|\\*))+$/;
const KNOWN=new Set([...document.querySelectorAll('#known-scopes option')]
  .map(o=>o.value));
document.querySelectorAll('[data-scope-picker]').forEach(picker=>{
  const input=picker.querySelector('[data-scope-input]');
  const hidden=picker.querySelector('[data-scope-value]');
  const chipsEl=picker.querySelector('[data-chips]');
  const msg=picker.parentElement.querySelector('[data-scope-msg]');
  const oidc=picker.dataset.oidc==='1';
  let scopes=hidden.value.split(/\\s+/).filter(Boolean);
  const say=t=>{msg.textContent=t;};
  function render(){
    hidden.value=scopes.join(' ');
    chipsEl.textContent='';
    for(const s of scopes){
      const b=document.createElement('button');
      b.type='button';b.className='chip';b.dataset.chip=s;
      b.setAttribute('aria-label','remove scope '+s);
      b.textContent=s+' ';
      const x=document.createElement('span');
      x.className='x';x.setAttribute('aria-hidden','true');
      x.textContent='×';b.appendChild(x);
      b.onclick=()=>{scopes=scopes.filter(v=>v!==s);say('');render();
        input.focus();};
      chipsEl.appendChild(b);
    }
  }
  function add(raw){
    let ok=true;
    for(const s of String(raw).split(/[\\s,]+/).filter(Boolean)){
      if(s==='*:*'||s==='*'){say('wildcard scope refused: '+s);ok=false;continue;}
      if(!(oidc&&(s==='openid'||s==='profile'))&&!SCOPE_RE.test(s)){
        say('scope looks wrong: '+s);ok=false;continue;}
      if(scopes.includes(s)){say('already added: '+s);continue;}
      scopes.push(s);say('');
    }
    render();
    return ok;
  }
  input.addEventListener('keydown',e=>{
    if(e.key==='Enter'||e.key===','||e.key===' '){
      if(!input.value.trim()){if(e.key==='Enter')e.preventDefault();return;}
      e.preventDefault();
      if(add(input.value))input.value='';
    }else if(e.key==='Backspace'&&!input.value&&scopes.length){
      scopes.pop();say('');render();
    }
  });
  input.addEventListener('change',()=>{
    const v=input.value.trim();
    if(v&&KNOWN.has(v)&&add(v))input.value='';
  });
  input.addEventListener('paste',e=>{
    const t=(e.clipboardData||window.clipboardData)?.getData('text')||'';
    if(/[\\s,]/.test(t.trim())){e.preventDefault();
      if(add(t))input.value='';}
  });
  const form=picker.closest('form');
  if(form)form.addEventListener('submit',e=>{
    if(input.value.trim()&&add(input.value))input.value='';
    if(input.value.trim()){e.preventDefault();input.focus();return;}
    if(picker.dataset.required==='1'&&!scopes.length){
      e.preventDefault();say('at least one scope required');input.focus();}
  });
  render();
});`;

// mint mechanism admin sections (clients / api tokens /
// grants). controls render only when step-up fresh; lists
// stay visible to admin either way.
function mintSections(c, csrf, fresh, url, fmt) {
  const per = 20;
  const pageOf = (key) =>
    Math.max(1, Number(url.searchParams.get(key)) || 1);
  const pager = (key, pageNo, total) => `<p>${
    pageNo > 1 ? `<a href="/account?${key}=${pageNo - 1}">prev</a> ` : ''
  }${total > pageNo * per
    ? `<a href="/account?${key}=${pageNo + 1}">next</a>` : ''}</p>`;
  const hidden = `<input type="hidden" name="csrf" value="${csrf}">`;

  const cTotal = c.db.prepare('select count(*) as n from clients').get().n;
  const cPage = pageOf('cpage');
  const clientRows = listClients(c.db, per, (cPage - 1) * per)
    .map((cl) => {
      const source = cl.source || 'code';
      const scopes = JSON.parse(cl.allowed_scopes).join(' ');
      const redirects = JSON.parse(cl.redirect_uris).join(' ');
      const edit = fresh && source === 'ui' ? `<details>
<summary>edit ${esc(cl.client_id)}</summary>
<form method="post" action="/account/clients/update">${hidden}
<input type="hidden" name="client_id" value="${esc(cl.client_id)}">
<label>name <input name="name" required value="${esc(cl.name)}"></label>
<label>environment <select name="environment">${
  ['prod', 'preview', 'dev'].map((e) =>
    `<option${e === cl.environment ? ' selected' : ''}>${e}</option>`).join('')
}</select></label>
<label>redirect uris (space separated)
<input name="redirect_uris" required value="${esc(redirects)}"></label>
${scopePicker('allowed scopes', {
        initial: JSON.parse(cl.allowed_scopes), oidc: true,
        required: true, placeholder: 'openid profile thing:read' })}
<button>save client</button></form>
<form method="post" action="/account/clients/delete">${hidden}
<input type="hidden" name="client_id" value="${esc(cl.client_id)}">
<button>delete client</button></form></details>` : '';
      return `<tr><td>${esc(cl.client_id)}</td><td>${esc(cl.name)}</td>
<td>${esc(cl.environment)}</td><td>${esc(source)}</td>
<td>${cl.secret_hash ? 'confidential' : 'public pkce'}</td>
<td>${esc(scopes)}</td><td>${edit}</td></tr>`;
    }).join('');
  const clients = `<details><summary>clients (${cTotal})</summary>
<table><tr><th>client id</th><th>name</th><th>env</th><th>source</th>
<th>kind</th><th>allowed scopes</th><th></th></tr>${clientRows}</table>
${pager('cpage', cPage, cTotal)}
<p class="muted">source=code rows are declared in clients.js and
read-only here. source=ui rows are minted here, editable.</p>
${fresh ? `<form method="post" action="/account/clients/create">${hidden}
<label>client id <input name="client_id" required placeholder="my-thing-preview"></label>
<label>name <input name="name" required></label>
<label>environment <select name="environment">
<option>prod</option><option>preview</option><option>dev</option></select></label>
<label>kind <select name="kind">
<option value="public">public pkce (no secret)</option>
<option value="confidential">confidential (secret shown once)</option>
</select></label>
<label>redirect uris (space separated, https)
<input name="redirect_uris" required placeholder="https://thing.casuconsulto.click/auth/callback"></label>
${scopePicker('allowed scopes', { oidc: true, required: true,
      placeholder: 'openid profile thing:read' })}
<button>mint client</button></form>` : ''}</details>`;

  const tTotal = c.db.prepare(
    "select count(*) as n from access_tokens where client_id = 'api'")
    .get().n;
  const tPage = pageOf('tpage');
  const tokenRows = listApiTokens(c.db, per, (tPage - 1) * per)
    .map((t) => `<tr><td>${esc(t.label || '')}</td>
<td>${esc(t.display || t.username)}</td><td>${esc(t.scope)}</td>
<td>${fmt(t.created_at)}</td>
<td>${t.revoked_at ? `revoked ${fmt(t.revoked_at)}`
    : t.expires_at >= NEVER_EXPIRES ? 'never' : fmt(t.expires_at)}</td>
<td>${fresh && !t.revoked_at
    ? `<form method="post" action="/account/tokens/revoke">${hidden}
<input type="hidden" name="token_hash" value="${esc(t.token_hash)}">
<button>revoke</button></form>` : ''}</td></tr>`).join('');
  const tokens = `<details><summary>api tokens (${tTotal})</summary>
<table><tr><th>label</th><th>principal</th><th>scopes</th>
<th>minted</th><th>expires</th><th></th></tr>${tokenRows}</table>
${pager('tpage', tPage, tTotal)}
${fresh ? `<form method="post" action="/account/tokens/create">${hidden}
<label>service principal name (reused if it exists)
<input name="name" required placeholder="casu progress reporter"></label>
<label>token label <input name="label" placeholder="vm reporter"></label>
${scopePicker('scopes (enumerated, no *:*)',
      { required: true, placeholder: 'progress:report' })}
<label>expiry days (blank = never)
<input name="days" inputmode="numeric" placeholder="90"></label>
<button>mint api token</button></form>` : ''}</details>`;

  const pTotal = c.db.prepare(
    'select count(*) as n from principals').get().n;
  const pPage = pageOf('ppage');
  const principals = c.db.prepare(`select * from principals
    order by kind, username limit ? offset ?`)
    .all(per, (pPage - 1) * per);
  const principalRows = principals.map((pr) => {
    const scopeGrants = c.db.prepare(`select * from grants
      where principal_id = ? and scope is not null
      and (expires_at is null or expires_at > ?)`)
      .all(pr.id, nowS());
    const grantList = scopeGrants.map((g) => `${esc(g.scope)}${
      fresh ? ` <form method="post" action="/account/grants/revoke"
style="display:inline">${hidden}
<input type="hidden" name="grant_id" value="${esc(g.id)}">
<button>revoke</button></form>` : ''}`).join('<br>');
    return `<tr><td>${esc(pr.username)}</td><td>${esc(pr.kind)}</td>
<td>${esc(rolesFor(c.db, pr.id).join(', ') || 'none')}</td>
<td>${grantList || '<span class="muted">none</span>'}</td>
<td>${fresh ? `<form method="post" action="/account/grants/give">${hidden}
<input type="hidden" name="principal_id" value="${esc(pr.id)}">
${scopePicker('scopes',
        { required: true, placeholder: 'thing:read' })}
<button>give scopes</button></form>` : ''}</td></tr>`;
  }).join('');
  const grants = `<details><summary>principals + grants (${pTotal})</summary>
<table><tr><th>principal</th><th>kind</th><th>roles</th>
<th>scope grants</th><th></th></tr>${principalRows}</table>
${pager('ppage', pPage, pTotal)}
<p class="muted">role grants are not revocable here. scope grants are.</p>
</details>`;

  return clients + tokens + grants;
}

// ---- oidc-lite --------------------------------------------
function discovery() {
  return {
    issuer: ISSUER,
    authorization_endpoint: `${ISSUER}/authorize`,
    token_endpoint: `${ISSUER}/token`,
    userinfo_endpoint: `${ISSUER}/userinfo`,
    introspection_endpoint: `${ISSUER}/introspect`,
    revocation_endpoint: `${ISSUER}/revoke`,
    jwks_uri: `${ISSUER}/jwks.json`,
    end_session_endpoint: `${ISSUER}/logout`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code'],
    code_challenge_methods_supported: ['S256'],
    id_token_signing_alg_values_supported: ['ES256'],
    scopes_supported: ['openid', 'profile'],
    subject_types_supported: ['public'],
  };
}
function clientById(db, id) {
  return db.prepare('select * from clients where client_id = ?').get(id);
}
// confidential-client auth: client_secret via form or Basic.
// public clients (no secret_hash, test client only) cannot
// introspect/revoke; token exchange for them stays PKCE-only.
function clientAuth(c, req, form) {
  let id = form?.client_id || '';
  let secret = form?.client_secret || '';
  const auth = req.headers.get('authorization') || '';
  if (auth.startsWith('Basic ')) {
    const decoded = Buffer.from(auth.slice(6), 'base64').toString();
    const i = decoded.indexOf(':');
    if (i > 0) { id = decoded.slice(0, i); secret = decoded.slice(i + 1); }
  }
  const client = id ? clientById(c.db, id) : null;
  if (!client || !client.secret_hash || !secret) return null;
  const given = sha256hex(secret);
  return given.length === client.secret_hash.length
    && crypto.timingSafeEqual(Buffer.from(given),
      Buffer.from(client.secret_hash)) ? client : null;
}
function handleAuthorize(c, req, url, session) {
  const q = url.searchParams;
  const client = clientById(c.db, q.get('client_id') || '');
  if (!client) return errPage(400, 'unknown client');
  const redirectUri = q.get('redirect_uri') || '';
  if (!JSON.parse(client.redirect_uris).includes(redirectUri))
    return errPage(400, 'redirect_uri not on the allowlist');
  const fail = (error) => {
    const u = new URL(redirectUri);
    u.searchParams.set('error', error);
    if (q.get('state')) u.searchParams.set('state', q.get('state'));
    return respond(303, '', 'text/plain', { location: u.href });
  };
  if (q.get('response_type') !== 'code') return fail('unsupported_response_type');
  if (q.get('code_challenge_method') !== 'S256'
      || !q.get('code_challenge')) return fail('invalid_request');
  const scopes = (q.get('scope') || 'openid').split(/\s+/).filter(Boolean);
  const allowed = JSON.parse(client.allowed_scopes);
  for (const s of scopes)
    if (s !== 'openid' && !scopeAllowed(allowed, s)) return fail('invalid_scope');
  if (session && q.get('prompt') === 'login'
      && nowS() - session.created_at > 60) {
    // fresh ceremony required (minter/consent step-up seam):
    // bounce through login, which mints a new session; the
    // return authorize drops prompt to avoid a loop.
    const next = new URLSearchParams(q);
    next.delete('prompt');
    return respond(303, '', 'text/plain', { location:
      `/login?next=${encodeURIComponent('/authorize?' + next)}` });
  }
  if (!session) {
    if (q.get('prompt') === 'none') return fail('login_required');
    const next = `/authorize?${q.toString()}`;
    return respond(303, '', 'text/plain',
      { location: `/login?next=${encodeURIComponent(next)}` });
  }
  // grant the intersection: a read-only principal logs in
  // read-only; the property guard denies writes. deny only
  // when nothing requested is held.
  const granted = scopes.filter((s) => s === 'openid'
    || s === 'profile' || hasScope(c.db, session.principal.id, s));
  const dropped = scopes.filter((s) => !granted.includes(s));
  if (dropped.length) {
    audit(c.db, { principalId: session.principal.id,
      clientId: client.client_id, kind: 'authorize',
      outcome: 'scope-narrowed', detail: dropped.join(' ') });
    c.log?.('auth scope clamped', 'warning', 'auth.scope_clamped',
      { outcome: 'scope-narrowed', client: client.client_id,
        count: dropped.length, actor: session.principal.id });
    if (!granted.some((s) => s !== 'openid' && s !== 'profile')
        && scopes.some((s) => s !== 'openid' && s !== 'profile'))
      return fail('access_denied');
  }
  scopes.length = 0;
  scopes.push(...granted);
  const code = randToken(32);
  c.db.prepare(`insert into auth_codes (code_hash, client_id,
    principal_id, redirect_uri, scope, nonce, code_challenge,
    auth_time, expires_at) values (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(sha256hex(code), client.client_id, session.principal.id,
      redirectUri, scopes.join(' '), q.get('nonce') || null,
      q.get('code_challenge'), session.created_at, nowS() + CODE_TTL_S);
  audit(c.db, { principalId: session.principal.id,
    clientId: client.client_id, kind: 'authorize', outcome: 'code-issued',
    detail: scopes.join(' ') });
  const u = new URL(redirectUri);
  u.searchParams.set('code', code);
  if (q.get('state')) u.searchParams.set('state', q.get('state'));
  return respond(303, '', 'text/plain', { location: u.href });
}
async function handleToken(c, req) {
  const form = await readForm(req);
  if (form.grant_type !== 'authorization_code')
    return json(400, { error: 'unsupported_grant_type' });
  const row = c.db.prepare('select * from auth_codes where code_hash = ?')
    .get(sha256hex(form.code || ''));
  const bad = (error = 'invalid_grant') => json(400, { error });
  if (!row || row.used_at || row.expires_at < nowS()) return bad();
  // single-use: burn before any further check outcome
  c.db.prepare('update auth_codes set used_at = ? where code_hash = ?')
    .run(nowS(), row.code_hash);
  if (form.client_id !== row.client_id
      || form.redirect_uri !== row.redirect_uri) return bad();
  const client = clientById(c.db, row.client_id);
  if (client?.secret_hash && !clientAuth(c, req, form))
    return json(401, { error: 'invalid_client' });
  const verifier = form.code_verifier || '';
  const challenge = crypto.createHash('sha256').update(verifier)
    .digest('base64url');
  if (!verifier || challenge !== row.code_challenge) return bad();
  const principal = principalById(c.db, row.principal_id);
  if (!principal || principal.disabled_at) return bad();
  const access = randToken(32);
  c.db.prepare(`insert into access_tokens (token_hash, principal_id,
    client_id, scope, created_at, expires_at) values (?, ?, ?, ?, ?, ?)`)
    .run(sha256hex(access), principal.id, row.client_id, row.scope,
      nowS(), nowS() + ACCESS_TTL_S);
  const t = nowS();
  const idToken = signIdToken(c, {
    iss: ISSUER, sub: principal.id, aud: row.client_id,
    exp: t + ID_TOKEN_TTL_S, iat: t, auth_time: row.auth_time,
    ...(row.nonce ? { nonce: row.nonce } : {}),
    preferred_username: principal.username,
    name: principal.display || principal.username,
  });
  audit(c.db, { principalId: principal.id, clientId: row.client_id,
    kind: 'token', outcome: 'issued', detail: row.scope });
  return json(200, { access_token: access, token_type: 'Bearer',
    expires_in: ACCESS_TTL_S, scope: row.scope, id_token: idToken });
}
function accessTokenRow(c, req, formToken) {
  const auth = req?.headers.get('authorization') || '';
  const token = auth.startsWith('Bearer ') ? auth.slice(7) : formToken;
  if (!token) return null;
  const row = c.db.prepare(
    'select * from access_tokens where token_hash = ?')
    .get(sha256hex(token));
  if (!row || row.revoked_at || row.expires_at < nowS()) return null;
  return row;
}

// ---- dispatch ---------------------------------------------
export default async function handler(req, ctx) {
  const { url, path: p } = innerPath(req);
  const c = context(ctx);
  if (c) c.log = ctx.log; // per-request producer seam
  if (!c) {
    if (p === '/healthz')
      return json(503, { ok: false, service: 'auth',
        error: 'unconfigured: data/secret dir missing' });
    return json(503, { error: 'auth unconfigured' });
  }
  const { db } = c;
  const token = parseCookies(req)[COOKIE];
  const session = sessionForToken(db, token);
  const needSession = (next) => session ? null
    : respond(303, '', 'text/plain', { location: next
      ? `/login?next=${encodeURIComponent(next)}` : '/login' });
  try {
    if (p === '/healthz') {
      const principals = db.prepare(
        'select count(*) as n from principals').get().n;
      const sessions = db.prepare(
        'select count(*) as n from sessions').get().n;
      const mode = db.prepare(
        "select value from config where key = 'signup_mode'").get();
      return json(200, { ok: true, service: 'auth', issuer: ISSUER,
        principals, sessions, signup_mode: mode?.value || 'invite',
        setup_open: principals === 0 });
    }
    if (p === '/.well-known/openid-configuration')
      return json(200, discovery());
    if (p === '/jwks.json')
      return json(200, { keys: [{ ...c.signing.public_jwk,
        kid: c.signing.kid, alg: 'ES256', use: 'sig' }] });
    if (p === '/og.png') {
      const file = path.join(path.dirname(
        new URL(import.meta.url).pathname), 'og.png');
      try {
        return respond(200, fs.readFileSync(file), 'image/png',
          { 'cache-control': 'public, max-age=86400' });
      } catch { return json(404, { error: 'no og' }); }
    }
    if (p === '/.deploy-token') {
      const file = ctx.vars?.DEPLOY_TOKEN_FILE;
      try {
        return respond(200, fs.readFileSync(file), 'text/plain');
      } catch { return json(404, { error: 'no token' }); }
    }
    if (p === '/test/callback')
      return html(200, page('test callback',
        `<h1>test callback</h1><p>code received: ${
          url.searchParams.get('code') ? 'yes' : 'no'}</p>`));
    if (p === '/forgot') {
      if (req.method === 'GET')
        return html(200, page('forgot password', `<h1>forgot password</h1>
<p>if your account has a verified email, a reset link goes
there. passkey login also works if you enrolled one.
no email on the account: ask oz through a channel he knows
you on (muse network / bidipoqo) and he can approve a reset.</p>
<form method="post" action="/forgot">
<label>username <input name="username" autocomplete="username" required></label>
<button>email me a reset link</button></form>
<form method="post" action="/forgot/request">
<label>username <input name="username" autocomplete="username" required></label>
<label>channel <select name="channel">
<option value="muse-network">muse network</option>
<option value="bidipoqo">bidipoqo</option></select></label>
<label>note (who you are on that channel)
<input name="note"></label>
<button>request reset via oz approval</button></form>`));
      const form = await readForm(req);
      const mail = await requestEmailReset(c, form.username);
      return html(200, page('forgot password',
        `<p>if that account has a verified email and mail is
configured, a reset link is on its way. mailer state:
${esc(mailerState(c.vars))}.</p>`));
    }
    if (p === '/forgot/request' && req.method === 'POST') {
      const form = await readForm(req);
      const channel = form.channel === 'bidipoqo'
        ? 'bidipoqo' : 'muse-network';
      recordResetRequest(db, { username: form.username,
        channel, note: form.note });
      return html(200, page('reset requested',
        `<p>request recorded. oz approves or denies it; if
approved, the one-time link comes back through the channel
you named. nothing is automatic.</p>`));
    }
    if (p === '/reset') {
      const token = url.searchParams.get('token') || '';
      if (req.method === 'GET')
        return html(200, page('reset password', `<h1>reset password</h1>
<form method="post" action="/reset">
<input type="hidden" name="token" value="${esc(token)}">
<label>new password <input type="password" name="password"
autocomplete="new-password" required minlength="10"></label>
<button>set password</button></form>
<p class="muted">single use, expires in 1 hour from issue.
all sessions are revoked when it lands.</p>`));
      const form = await readForm(req);
      if ((form.password || '').length < 10)
        return errPage(400, 'password at least 10 chars');
      const ok = await consumeReset(db, form.token,
        await hashPassword(form.password));
      if (!ok) return errPage(403, 'reset link invalid, used, or expired');
      return respond(303, '', 'text/plain', { location: '/login' });
    }
    if (p === '/verify-email') {
      const ok = verifyEmail(db, url.searchParams.get('token'));
      return html(ok ? 200 : 403, page('verify email',
        ok ? '<p>email verified for password recovery.</p>'
          : '<p>verification link invalid, used, or expired.</p>'));
    }
    if (p === '/login') return handleLogin(c, req, url);
    if (p === '/setup') return handleSetup(c, req, url);
    if (p === '/invite' || p === '/invite/accept')
      return handleInvite(c, req, url, p);
    if (p === '/authorize') return handleAuthorize(c, req, url, session);
    if (p === '/token' && req.method === 'POST') return handleToken(c, req);
    if (p === '/userinfo') {
      const row = accessTokenRow(c, req);
      if (!row) return json(401, { error: 'invalid_token' });
      const principal = principalById(db, row.principal_id);
      return json(200, { sub: principal.id,
        preferred_username: principal.username,
        name: principal.display || principal.username,
        ...(principal.email ? { email: principal.email } : {}),
        scope: row.scope, client_id: row.client_id,
        scopes: scopesFor(db, principal.id),
        roles: rolesFor(db, principal.id) });
    }
    if (p === '/introspect' && req.method === 'POST') {
      const form = await readForm(req);
      const client = clientAuth(c, req, form);
      if (!client) return json(401, { error: 'invalid_client' });
      const row = accessTokenRow(c, null, form.token);
      // device tokens (client casu-deck) are presented to
      // resource servers (tunes, hardchats) that introspect as
      // themselves; client-binding them made every device
      // bearer inactive at the resource (2027-01-01: paired
      // deck, daemon poll 401 forever). any authenticated
      // client may introspect a device token it was presented;
      // scope check stays at the resource. oauth tokens stay
      // bound to their issuing client.
      if (!row || (row.client_id !== client.client_id
          && row.client_id !== 'casu-deck'
          && row.client_id !== 'api'))
        return json(200, { active: false });
      return json(200, { active: true, sub: row.principal_id,
        client_id: row.client_id, scope: row.scope,
        exp: row.expires_at, iat: row.created_at,
        token_type: 'Bearer' });
    }
    if (p === '/revoke' && req.method === 'POST') {
      const form = await readForm(req);
      const client = clientAuth(c, req, form);
      if (!client) return json(401, { error: 'invalid_client' });
      const row = accessTokenRow(c, null, form.token);
      if (row && row.client_id === client.client_id) {
        db.prepare(`update access_tokens set revoked_at = ?
          where token_hash = ?`).run(nowS(), row.token_hash);
        audit(db, { principalId: row.principal_id,
          clientId: row.client_id, kind: 'token', outcome: 'revoked' });
        c.log?.('auth session revoked: access token', 'info',
          'auth.session_revoked', { outcome: 'token-revoked',
            client: row.client_id, actor: row.principal_id });
      }
      return json(200, { ok: true });
    }
    // device endpoints (slice 3, fork 9)
    if (p.startsWith('/api/device/')) {
      const body = req.method === 'POST' ? await readJson(req) : null;
      if (p === '/api/device/register') {
        const out = registerDevice(db, body);
        return json(out.error ? 400 : 200, out);
      }
      if (p === '/api/device/checkin') {
        const out = await checkin(db, body,
          Number(body?.wait_s) || 0);
        return json(out.status, out.body);
      }
      if (p === '/api/device/refresh') {
        const out = deviceRefresh(db, body,
          (claims) => signIdToken(c, claims));
        return json(out.status, out.body);
      }
      return json(404, { error: 'not found' });
    }
    // passkey json endpoints
    if (p.startsWith('/api/passkey/')) {
      const body = req.method === 'POST' ? await readJson(req) : null;
      const origin = c.origin;
      if (p === '/api/passkey/login/options')
        return json(200, { options: requestOptions({ rpId: c.rpId }) });
      if (p === '/api/passkey/login/finish') {
        const credId = credentialIdOf(body?.credential);
        const record = db.prepare(
          'select * from passkeys where credential_id = ?').get(credId);
        if (!record) return json(401, { error: 'passkey not enrolled' });
        const { signCount } = finishAssertion({ rpId: c.rpId, origin,
          credential: body.credential,
          record: { ...record,
            transports: JSON.parse(record.transports || '[]') } });
        db.prepare('update passkeys set sign_count = ? where credential_id = ?')
          .run(signCount, credId);
        const principal = principalById(db, record.principal_id);
        if (!principal || principal.disabled_at)
          return json(401, { error: 'account disabled' });
        if (token) db.prepare('delete from sessions where id_hash = ?')
          .run(sha256hex(token));
        const t = createSession(db, principal.id, 'passkey',
          clientIp(req), req.headers.get('user-agent'));
        audit(db, { principalId: principal.id, kind: 'login',
          outcome: 'success', detail: 'passkey' });
        return json(200, { ok: true },
          { 'set-cookie': sessionCookie(t, 30 * 86400) });
      }
      const denied = needSession();
      if (denied) return json(401, { error: 'login required' });
      if (p === '/api/passkey/register/options') {
        if (!stepupFresh(session))
          return json(403, { error: 'step-up required' });
        const existing = db.prepare(
          'select * from passkeys where principal_id = ?')
          .all(session.principal.id)
          .map((r) => ({ ...r,
            transports: JSON.parse(r.transports || '[]') }));
        return json(200, { options: creationOptions({ rpId: c.rpId,
          principal: session.principal, existing }) });
      }
      if (p === '/api/passkey/register/finish') {
        if (!stepupFresh(session))
          return json(403, { error: 'step-up required' });
        const rec = finishEnrollment({ rpId: c.rpId, origin,
          credential: body?.credential });
        if (rec.principalId !== session.principal.id)
          return json(403, { error: 'ceremony bound to another principal' });
        db.prepare(`insert into passkeys (credential_id, principal_id,
          public_key_cose, alg, sign_count, transports, created_at)
          values (?, ?, ?, ?, ?, ?, ?)`)
          .run(rec.credential_id, session.principal.id,
            rec.public_key_cose, rec.alg, rec.sign_count,
            JSON.stringify(rec.transports), nowS());
        audit(db, { principalId: session.principal.id, kind: 'passkey',
          outcome: 'enrolled' });
        return json(200, { ok: true });
      }
      if (p === '/api/passkey/stepup/options')
        return json(200, { options: requestOptions({ rpId: c.rpId,
          purpose: 'stepup', principalId: session.principal.id }) });
      if (p === '/api/passkey/stepup/finish') {
        const credId = credentialIdOf(body?.credential);
        const record = db.prepare(`select * from passkeys
          where credential_id = ? and principal_id = ?`)
          .get(credId, session.principal.id);
        if (!record) return json(401, { error: 'passkey not enrolled' });
        const { signCount } = finishAssertion({ rpId: c.rpId, origin,
          credential: body.credential, purpose: 'stepup',
          record: { ...record,
            transports: JSON.parse(record.transports || '[]') } });
        db.prepare('update passkeys set sign_count = ? where credential_id = ?')
          .run(signCount, credId);
        db.prepare('update sessions set stepup_until = ? where id_hash = ?')
          .run(nowS() + STEPUP_S, session.id_hash);
        audit(db, { principalId: session.principal.id, kind: 'stepup',
          outcome: 'passkey' });
        return json(200, { ok: true });
      }
      return json(404, { error: 'not found' });
    }
    // tacitus minter api (oz 2027-01-02): bearer auth:mint
    if (p.startsWith('/api/mint/')) {
      ensureTacitus(db, c.secretDir);
      const sub = p.slice('/api/mint/'.length);
      const body = req.method === 'POST'
        ? await readJson(req) : null;
      const out = handleMintApi(db, accessTokenRow(c, req),
        req.method, sub, body || {});
      return json(out.status, out.body);
    }
    // admin read api (casu verb; read token or admin session)
    if (p === '/api/admin/sessions' || p === '/api/admin/grants') {
      const bearer = (req.headers.get('authorization') || '')
        .replace(/^Bearer /, '');
      const tokenOk = c.readTokenHash && bearer
        && sha256hex(bearer) === c.readTokenHash;
      const adminOk = session
        && rolesFor(db, session.principal.id).includes('admin');
      if (!tokenOk && !adminOk) return json(401, { error: 'unauthorized' });
      if (p.endsWith('sessions'))
        return json(200, { sessions: db.prepare(`select
          substr(id_hash,1,8) as id, principal_id, auth_method,
          created_at, last_seen_at, absolute_expires_at, ip
          from sessions order by last_seen_at desc limit 100`).all() });
      return json(200, { grants: db.prepare(`select g.id,
        g.principal_id, p.username, g.role, g.scope, g.granted_by,
        g.granted_at, g.expires_at from grants g
        join principals p on p.id = g.principal_id
        order by g.granted_at desc limit 200`).all() });
    }
    if (p === '/' )
      return respond(303, '', 'text/plain',
        { location: session ? '/account' : '/login' });
    if (p === '/logout' && req.method === 'POST') {
      const form = await readForm(req);
      if (session && !checkCsrf(c, req, token, form))
        return errPage(403, 'csrf check failed');
      if (session) {
        db.prepare('delete from sessions where id_hash = ?')
          .run(session.id_hash);
        audit(db, { principalId: session.principal.id, kind: 'logout',
          outcome: 'success' });
      }
      return respond(303, '', 'text/plain', { location: '/login',
        'set-cookie': sessionCookie('', 0) });
    }
    if (p === '/account' && req.method === 'GET') {
      const pair = (url.searchParams.get('pair') || '')
        .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
      const denied = needSession(pair ? `/account?pair=${pair}` : null);
      if (denied) return denied;
      return html(200, accountPage(c, session, token, url));
    }
    if (p.startsWith('/account/') && req.method === 'POST') {
      const denied = needSession();
      if (denied) return denied;
      const form = await readForm(req);
      if (!checkCsrf(c, req, token, form))
        return errPage(403, 'csrf check failed');
      const me = session.principal;
      if (p === '/account/stepup') {
        const ok = await verifyPassword(me, form.password);
        if (!ok) {
          audit(db, { principalId: me.id, kind: 'stepup',
            outcome: 'password-failure' });
          return errPage(401, 'password incorrect');
        }
        db.prepare('update sessions set stepup_until = ? where id_hash = ?')
          .run(nowS() + STEPUP_S, session.id_hash);
        audit(db, { principalId: me.id, kind: 'stepup',
          outcome: 'password' });
        const pair = String(form.pair || '')
          .replace(/[^A-Za-z0-9_-]/g, '').slice(0, 64);
        return respond(303, '', 'text/plain',
          { location: pair ? `/account?pair=${pair}` : '/account' });
      }
      if (p === '/account/sessions/revoke') {
        db.prepare(`delete from sessions where id_hash = ?
          and principal_id = ?`).run(form.id_hash, me.id);
        audit(db, { principalId: me.id, kind: 'session',
          outcome: 'revoked' });
        c.log?.('auth session revoked', 'info',
          'auth.session_revoked', { outcome: 'revoked',
            actor: me.id });
        return respond(303, '', 'text/plain', { location: '/account' });
      }
      if (p === '/account/sessions/revoke-all') {
        if (!stepupFresh(session))
          return errPage(403, 'step-up required: confirm below first');
        db.prepare('delete from sessions where principal_id = ?')
          .run(me.id);
        for (const d of listDevices(db, me.id))
          if (d.status === 'paired')
            revokeDevice(db, deviceById(db, d.id), me.id, 'logout-everywhere');
        audit(db, { principalId: me.id, kind: 'session',
          outcome: 'revoked-all' });
        c.log?.('auth session revoked: all', 'info',
          'auth.session_revoked', { outcome: 'revoked-all',
            actor: me.id });
        return respond(303, '', 'text/plain', { location: '/login',
          'set-cookie': sessionCookie('', 0) });
      }
      if (p === '/account/passkeys/remove') {
        if (!stepupFresh(session))
          return errPage(403, 'step-up required: confirm below first');
        db.prepare(`delete from passkeys where credential_id = ?
          and principal_id = ?`).run(form.credential_id, me.id);
        audit(db, { principalId: me.id, kind: 'passkey',
          outcome: 'removed' });
        return respond(303, '', 'text/plain', { location: '/account' });
      }
      if (p === '/account/email') {
        const email = String(form.email || '').trim();
        if (!/^[^@\s]+@[^@\s]+$/.test(email))
          return errPage(400, 'email looks wrong');
        const mail = await setEmail(c, me, email);
        return html(200, page('recovery email',
          mail.sent ? '<p>verification link sent.</p>'
            : `<p>email saved unverified. ${esc(mail.error || '')}</p>
<p><a href="/account">back</a></p>`));
      }
      if (p === '/account/admin-reset') {
        if (!rolesFor(db, me.id).includes('admin'))
          return errPage(403, 'admin only');
        if (!stepupFresh(session))
          return errPage(403, 'step-up required: confirm below first');
        const target = principalByUsername(db, form.username);
        if (!target) return errPage(404, 'no such user');
        const link = issueReset(db, target, 'admin', me.id);
        return html(200, page('reset link issued',
          `<p>one-time link for ${esc(target.username)},
expires in 1 hour, shown once:</p><p><code>${esc(link)}</code></p>
<p><a href="/account">back</a></p>`));
      }
      if (p === '/account/reset-requests/decide') {
        if (!rolesFor(db, me.id).includes('admin'))
          return errPage(403, 'admin only');
        if (!stepupFresh(session))
          return errPage(403, 'step-up required: confirm below first');
        const out = decideResetRequest(db, form.id,
          form.decision === 'approve', me.id);
        if (!out) return errPage(404, 'request not pending');
        return html(200, page('reset request',
          out.link ? `<p>approved. deliver this one-time link
through the channel they named, shown once:</p>
<p><code>${esc(out.link)}</code></p>`
            : '<p>denied.</p>'));
      }
      if (p === '/account/devices/pair') {
        if (!stepupFresh(session))
          return errPage(403, 'step-up required: confirm below first');
        const out = approvePairing(db, me, form.code);
        if (out.error) return errPage(400, out.error);
        return respond(303, '', 'text/plain', { location: '/account' });
      }
      if (p === '/account/devices/revoke') {
        if (!stepupFresh(session))
          return errPage(403, 'step-up required: confirm below first');
        const d = deviceById(db, form.device_id);
        if (!d || d.human_principal_id !== me.id)
          return errPage(404, 'no such device');
        revokeDevice(db, d, me.id, 'account-ui');
        return respond(303, '', 'text/plain', { location: '/account' });
      }
      if (p === '/account/devices/send-grant') {
        if (!stepupFresh(session))
          return errPage(403, 'step-up required: confirm below first');
        const out = sendGrant(db, me, form.device_id);
        if (out.error) return errPage(400, out.error);
        return respond(303, '', 'text/plain', { location: '/account' });
      }
      if (p.startsWith('/account/clients/')
          || p.startsWith('/account/tokens/')
          || p.startsWith('/account/grants/')) {
        if (!rolesFor(db, me.id).includes('admin'))
          return errPage(403, 'admin only');
        if (!stepupFresh(session))
          return errPage(403, 'step-up required: confirm below first');
        const back = '<p><a href="/account">back to account</a></p>';
        if (p === '/account/clients/create') {
          const out = mintClient(db, me, form);
          if (out.error) return errPage(400, out.error);
          return html(200, page('client minted',
            `<h1>client minted</h1><p>client id:
<code>${esc(out.client_id)}</code></p>${out.secret
              ? `<p>client secret, shown once:</p>
<p><code>${esc(out.secret)}</code></p>`
              : '<p>public pkce client, no secret.</p>'}${back}`));
        }
        if (p === '/account/clients/update') {
          const out = updateClient(db, me, form);
          if (out.error) return errPage(400, out.error);
          return respond(303, '', 'text/plain', { location: '/account' });
        }
        if (p === '/account/clients/delete') {
          const out = deleteClient(db, me, form.client_id);
          if (out.error) return errPage(400, out.error);
          return respond(303, '', 'text/plain', { location: '/account' });
        }
        if (p === '/account/tokens/create') {
          const out = mintApiToken(db, me, form);
          if (out.error) return errPage(400, out.error);
          return html(200, page('api token minted',
            `<h1>api token minted</h1>
<p>principal: ${esc(out.principal.display)}
(${esc(out.principal.username)}) · label: ${esc(out.label)} ·
scopes: ${esc(out.scopes.join(' '))} · expires:
${out.expires_at >= NEVER_EXPIRES ? 'never'
              : new Date(out.expires_at * 1000).toISOString().slice(0, 10)}</p>
<p>token, shown once:</p><p><code>${esc(out.token)}</code></p>${back}`));
        }
        if (p === '/account/tokens/revoke') {
          const out = revokeApiToken(db, me, form.token_hash);
          if (out.error) return errPage(400, out.error);
          return respond(303, '', 'text/plain', { location: '/account' });
        }
        if (p === '/account/grants/give') {
          const out = giveGrant(db, me, form);
          if (out.error) return errPage(400, out.error);
          return respond(303, '', 'text/plain', { location: '/account' });
        }
        if (p === '/account/grants/revoke') {
          const out = revokeGrant(db, me, form.grant_id);
          if (out.error) return errPage(400, out.error);
          return respond(303, '', 'text/plain', { location: '/account' });
        }
        return errPage(404, 'not found');
      }
      if (p === '/account/invites') {
        if (!rolesFor(db, me.id).includes('admin'))
          return errPage(403, 'admin only');
        const role = form.role === 'admin' ? 'admin' : 'member';
        const scopes = (form.scopes || '').split(/\s+/).filter(Boolean);
        const inviteToken = randToken(32);
        db.prepare(`insert into invites (token_hash, role, scopes,
          created_by, created_at, expires_at) values (?, ?, ?, ?, ?, ?)`)
          .run(sha256hex(inviteToken), role, JSON.stringify(scopes),
            me.id, nowS(), nowS() + INVITE_TTL_S);
        audit(db, { principalId: me.id, kind: 'invite',
          outcome: 'created', detail: `role=${role} scopes=${scopes.join(' ')}` });
        return html(200, page('invite created', `<h1>invite created</h1>
<p>role: ${esc(role)} · scopes: ${esc(scopes.join(' ') || 'none')} ·
expires in 7 days, single use. this link is shown once:</p>
<p><code>${ISSUER}/invite?token=${inviteToken}</code></p>
<p><a href="/account">back to account</a></p>`));
      }
      return errPage(404, 'not found');
    }
    return errPage(404, 'not found');
  } catch (e) {
    if (e instanceof WebAuthnError)
      return json(400, { error: e.message });
    ctx.log?.(`auth error: ${e.name}: ${e.message}`, 'error',
      'auth.error', { error: `${e.name}: ${e.message}` });
    return json(500, { error: 'internal error' });
  }
}
export { scopeAllowed };
