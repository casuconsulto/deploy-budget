// shared unified-auth oidc-lite client (spec unified-auth
// slice 2): authorization code + PKCE redirect to the IdP,
// property session opaque + server-side (24h, then silent
// re-authorize), scope guards, csrf. properties never see a
// passcode. fail closed: unconfigured client secret or IdP
// unreachable = no new login; existing property sessions keep
// working until expiry (introspection is cached and a network
// failure never kills a live session, an active:false does).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const ISSUER = 'https://auth.casuconsulto.click';
const SESSION_S = 24 * 3600;
const PENDING_S = 600;
const INTROSPECT_CACHE_S = 300;

const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const rand = (n = 32) => crypto.randomBytes(n).toString('base64url');
const nowS = () => Math.floor(Date.now() / 1000);

export function scopeAllowed(granted, wanted) {
  const w = wanted.split(':');
  for (const g of granted || []) {
    if (g === '*:*') return true;
    const gp = g.split(':');
    if (gp.length !== w.length) continue;
    if (gp.every((seg, i) => seg === '*' || seg === w[i])) return true;
  }
  return false;
}

function parseCookies(req) {
  const out = {};
  for (const part of (req.headers.get('cookie') || '').split(';')) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i).trim()] = part.slice(i + 1).trim();
  }
  return out;
}

// config: {clientId, secretVar, redirectUri, scopes, cookie,
//   sessionFile?} — secret + issuer override from ctx.vars.
export function oidcConfig(ctx, cfg) {
  const vars = ctx.vars || {};
  return {
    issuer: vars.AUTH_ISSUER || ISSUER,
    clientId: cfg.clientId,
    secret: vars[cfg.secretVar] || null,
    redirectUri: cfg.redirectUri,
    scopes: cfg.scopes,
    cookie: cfg.cookie || '__Host-property_session',
    sessionFile: cfg.sessionFile
      || path.join(ctx.dataDir || '/tmp', 'oidc-sessions.json'),
    fetchImpl: cfg.fetchImpl || vars.__fetchImpl || fetch,
  };
}

// ---- server-side property sessions (json file, hashed ids) --
function loadSessions(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch { return {}; }
}
function saveSessions(file, sessions) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(sessions), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
function prune(sessions) {
  const t = nowS();
  for (const [k, v] of Object.entries(sessions))
    if (v.expires_at < t) delete sessions[k];
  return sessions;
}

export function sessionFromReq(req, c) {
  const token = parseCookies(req)[c.cookie];
  if (!token) return null;
  const sessions = prune(loadSessions(c.sessionFile));
  const s = sessions[sha(token)];
  if (!s) return null;
  return { ...s, token, id_hash: sha(token) };
}

export function requireScope(session, scope) {
  return Boolean(session) && scopeAllowed(session.scopes, scope);
}

export function csrfOk(req, session, form) {
  if (!session) return false;
  const given = form?.csrf || req.headers.get('x-csrf-token') || '';
  const want = session.csrf || '';
  return given.length === want.length && want.length > 0
    && crypto.timingSafeEqual(Buffer.from(given), Buffer.from(want));
}

// introspection check, cached; network failure keeps session,
// definitive active:false kills it. returns session or null.
export async function liveSession(req, ctx, c) {
  const session = sessionFromReq(req, c);
  if (!session) return null;
  if (!session.access_token) return session;
  if (session.introspected_at
      && nowS() - session.introspected_at < INTROSPECT_CACHE_S)
    return session;
  try {
    const r = await c.fetchImpl(`${c.issuer}/introspect`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        token: session.access_token, client_id: c.clientId,
        client_secret: c.secret || '' }).toString(),
    });
    if (!r.ok) return session; // idp trouble: session stands
    const data = await r.json();
    const sessions = prune(loadSessions(c.sessionFile));
    if (!data.active) {
      delete sessions[session.id_hash];
      saveSessions(c.sessionFile, sessions);
      return null;
    }
    if (sessions[session.id_hash]) {
      sessions[session.id_hash].introspected_at = nowS();
      saveSessions(c.sessionFile, sessions);
    }
    return session;
  } catch { return session; }
}

// ---- login redirect + callback ------------------------------
function signPending(c, payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const mac = crypto.createHmac('sha256', c.secret || 'unconfigured')
    .update(body).digest('base64url');
  return `${body}.${mac}`;
}
function readPending(c, value) {
  if (!value) return null;
  const [body, mac] = value.split('.');
  if (!body || !mac) return null;
  const want = crypto.createHmac('sha256', c.secret || 'unconfigured')
    .update(body).digest('base64url');
  if (mac.length !== want.length
      || !crypto.timingSafeEqual(Buffer.from(mac), Buffer.from(want)))
    return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    return payload.exp > nowS() ? payload : null;
  } catch { return null; }
}

const safeReturn = (r, fallback) =>
  typeof r === 'string' && r.startsWith('/') && !r.startsWith('//')
    ? r : fallback;

export function beginLogin(c, { returnTo = '/', prompt = null } = {}) {
  if (!c.secret)
    return new Response('auth client unconfigured', { status: 503 });
  const verifier = rand(48);
  const challenge = crypto.createHash('sha256').update(verifier)
    .digest('base64url');
  const state = rand(24);
  const nonce = rand(24);
  const pending = signPending(c, { state, nonce, verifier,
    returnTo: safeReturn(returnTo, '/'), exp: nowS() + PENDING_S });
  const u = new URL(`${c.issuer}/authorize`);
  u.searchParams.set('client_id', c.clientId);
  u.searchParams.set('response_type', 'code');
  u.searchParams.set('redirect_uri', c.redirectUri);
  u.searchParams.set('scope', ['openid', 'profile', ...c.scopes].join(' '));
  u.searchParams.set('state', state);
  u.searchParams.set('nonce', nonce);
  u.searchParams.set('code_challenge', challenge);
  u.searchParams.set('code_challenge_method', 'S256');
  if (prompt) u.searchParams.set('prompt', prompt);
  return new Response(null, { status: 303, headers: {
    location: u.href,
    'set-cookie': `${c.cookie}_pending=${pending}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${PENDING_S}`,
  } });
}

let jwksCache = null; // {issuer, keys, at}
async function verifyIdToken(c, idToken, nonce) {
  const parts = String(idToken || '').split('.');
  if (parts.length !== 3) throw new Error('id_token malformed');
  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString());
  const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString());
  if (header.alg !== 'ES256') throw new Error('id_token alg');
  if (!jwksCache || jwksCache.issuer !== c.issuer
      || nowS() - jwksCache.at > 3600) {
    const r = await c.fetchImpl(`${c.issuer}/jwks.json`);
    if (!r.ok) throw new Error('jwks fetch failed');
    jwksCache = { issuer: c.issuer, keys: (await r.json()).keys,
      at: nowS() };
  }
  const jwk = jwksCache.keys.find((k) => k.kid === header.kid);
  if (!jwk) throw new Error('id_token kid unknown');
  const key = crypto.createPublicKey({ key: jwk, format: 'jwk' });
  const ok = crypto.verify('sha256',
    Buffer.from(`${parts[0]}.${parts[1]}`), { key,
      dsaEncoding: 'ieee-p1363' },
    Buffer.from(parts[2], 'base64url'));
  if (!ok) throw new Error('id_token signature');
  if (claims.iss !== c.issuer || claims.aud !== c.clientId
      || claims.exp < nowS() || (nonce && claims.nonce !== nonce))
    throw new Error('id_token claims');
  return claims;
}

export async function handleCallback(req, ctx, c) {
  const url = new URL(req.url);
  const pending = readPending(c, parseCookies(req)[`${c.cookie}_pending`]);
  const clearPending = `${c.cookie}_pending=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`;
  const fail = (msg, status = 400) => new Response(
    `login failed: ${msg}`, { status,
      headers: { 'set-cookie': clearPending,
        'content-type': 'text/plain' } });
  if (!c.secret) return fail('auth client unconfigured', 503);
  if (url.searchParams.get('error'))
    return fail(url.searchParams.get('error'), 401);
  if (!pending || url.searchParams.get('state') !== pending.state)
    return fail('state mismatch');
  const code = url.searchParams.get('code');
  if (!code) return fail('no code');
  let tok;
  try {
    const r = await c.fetchImpl(`${c.issuer}/token`, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code', code,
        client_id: c.clientId, client_secret: c.secret,
        redirect_uri: c.redirectUri,
        code_verifier: pending.verifier }).toString(),
    });
    if (!r.ok) return fail('token exchange refused', 401);
    tok = await r.json();
  } catch { return fail('identity provider unreachable', 503); }
  let claims;
  try { claims = await verifyIdToken(c, tok.id_token, pending.nonce); }
  catch (e) { return fail(e.message, 401); }
  let profile = {};
  try {
    const r = await c.fetchImpl(`${c.issuer}/userinfo`, {
      headers: { authorization: `Bearer ${tok.access_token}` } });
    if (r.ok) profile = await r.json();
  } catch { /* claims suffice */ }
  const token = rand(32);
  const sessions = prune(loadSessions(c.sessionFile));
  sessions[sha(token)] = {
    principal_id: claims.sub,
    username: claims.preferred_username || profile.preferred_username,
    display: claims.name || profile.name,
    scopes: (tok.scope || '').split(/\s+/).filter(Boolean),
    roles: profile.roles || [],
    access_token: tok.access_token,
    csrf: rand(24),
    created_at: nowS(), expires_at: nowS() + SESSION_S,
    introspected_at: nowS(),
  };
  saveSessions(c.sessionFile, sessions);
  ctx.log?.(`oidc login ${c.clientId} principal=${claims.sub}`,
    'info', `${ctx.tenant || 'oidc'}.login`,
    { client: c.clientId, actor: claims.sub });
  const headers = new Headers({ location: pending.returnTo });
  headers.append('set-cookie',
    `${c.cookie}=${token}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${SESSION_S}`);
  headers.append('set-cookie', clearPending);
  // old oz-session cookie dies on sight, never accepted again
  headers.append('set-cookie',
    'admin_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  headers.append('set-cookie',
    'paste_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
  return new Response(null, { status: 303, headers });
}

export function endSession(req, c, redirectTo = '/') {
  const token = parseCookies(req)[c.cookie];
  if (token) {
    const sessions = prune(loadSessions(c.sessionFile));
    delete sessions[sha(token)];
    saveSessions(c.sessionFile, sessions);
  }
  return new Response(null, { status: 303, headers: {
    location: redirectTo,
    'set-cookie': `${c.cookie}=; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=0`,
  } });
}
