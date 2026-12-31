// polybius property shell (spec polybius-log-viewer mount 1,
// slice B): primarily an interface around the log viewer
// component pair. client component is casu src/logs-viewer.js
// (same file the infra panel renders; loaded from the casu
// tree on the box, never copied here). server component is
// slice A (casu src/logs.js query api at
// api.casuconsulto.click/casu/logs/query.json); this shell
// holds the read token server-side only and forwards
// {mode, filter} + principal scopes for scope intersection.
// unified-auth gated, logs:read scope; oz admin (*:*) sees
// all properties, narrow principals clamp server-side and
// the clamp rides the envelope. unavailable is labeled,
// never rendered as empty. logs.casuconsulto.click redirects
// here at caddy (registry snippet), no separate logs property.
import fs from 'node:fs';
import path from 'node:path';
import { beginLogin, endSession, handleCallback, liveSession,
  oidcConfig, requireScope } from '../_shared/oidc.js';

const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;',
    '"': '&quot;', "'": '&#39;' }[c]));

// polybius's own og identity (oz 2026-12-31: unfurlers were
// inheriting the generic casuconsulto front-page/auth og
// because unauthenticated / redirected to auth before any
// og tags were served). public landing below carries these
// tags; no log data is exposed unauthenticated.
const OG_TAGS = `<meta property="og:type" content="website">
<meta property="og:site_name" content="polybius">
<meta property="og:title" content="polybius — central log viewer">
<meta property="og:description" content="one stream of all structured events, filterable by property, level, kind, and object fields.">
<meta property="og:url" content="https://polybius.casuconsulto.click/">
<meta property="og:image" content="https://polybius.casuconsulto.click/og.png">
<meta property="og:image:width" content="1200">
<meta property="og:image:height" content="630">
<meta property="og:image:alt" content="polybius — central structured log viewer; error, warning, and info levels marked by shape and label">
<meta name="twitter:card" content="summary_large_image">
<meta name="twitter:title" content="polybius — central log viewer">
<meta name="twitter:description" content="one stream of all structured events, filterable by property, level, kind, and object fields.">
<meta name="twitter:image" content="https://polybius.casuconsulto.click/og.png">`;

function landing() {
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>polybius — central log viewer</title>
<meta name="description" content="structured log browser over polybius central: filter by property, level, kind, time, and fields.*">
${OG_TAGS}
<style>body{font:15px/1.5 system-ui,sans-serif;margin:1em auto;max-width:1100px;padding:0 1em}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}</style>
</head><body>
<header><h1>▸ polybius</h1>
<p>central structured logs · one stream, filterable by property,
level, kind, time, and object fields.</p>
<p>▲ error · ◆ warning · ▶ info — shape and label, never color alone.</p>
<p><a href="/auth/login">log in</a> (unified auth, logs:read scope)</p>
</header>
<footer><p>source central · retention info 30d, warning/error 180d ·
empty, unavailable, and partial are distinct states ·
consult: casu logs problems</p></footer>
</body></html>`;
  return new Response(html, { headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'public, max-age=300' } });
}

function polybiusOidc(ctx) {
  return oidcConfig(ctx, {
    clientId: 'polybius',
    secretVar: 'AUTH_CLIENT_POLYBIUS_SECRET',
    redirectUri: 'https://polybius.casuconsulto.click/auth/callback',
    scopes: ['logs:read'],
    cookie: 'polybius_session',
  });
}

let viewerCache = null;
async function loadViewer(ctx) {
  if (viewerCache) return viewerCache;
  const candidates = [
    ctx.vars?.POLYBIUS_VIEWER_PATH,
    '/home/ubuntu/casu/src/logs-viewer.js',
    '/home/ubuntu/casu-preview/src/logs-viewer.js',
    new URL('../../../../casu/src/logs-viewer.js',
      import.meta.url).pathname,
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      viewerCache = await import(p);
      return viewerCache;
    } catch { /* try next candidate, named in shell if none */ }
  }
  return null;
}

function readToken(ctx) {
  if (ctx.vars?.CASU_LOGS_READ_TOKEN)
    return ctx.vars.CASU_LOGS_READ_TOKEN;
  const candidates = [
    ctx.vars?.CASU_LOGS_TOKENS_FILE,
    '/home/ubuntu/casu/logs-tokens.json',
    '/home/ubuntu/casu-preview/logs-tokens.json',
    '/home/ubuntu/host-router/logs-tokens.json',
  ].filter(Boolean);
  for (const p of candidates) {
    try {
      const tok = JSON.parse(fs.readFileSync(p, 'utf8')).read_token;
      if (tok) return tok;
    } catch { /* next candidate */ }
  }
  return null;
}

const json = (status, obj) => new Response(JSON.stringify(obj), {
  status, headers: { 'content-type': 'application/json',
    'cache-control': 'no-store' } });

function unavailable(reason) {
  return json(200, { ok: true, result: { source: 'central',
    state: 'unavailable', fetched_at: new Date().toISOString(),
    reason, scope: { label: 'logs:read principal scope',
      clamped: false, clamp_reasons: [] },
    total: null, returned: 0, next_cursor: null, missing: [],
    notes: [], facets: null, events: [], problems: [] } });
}

// mount scope declared here from the principal's auth, never
// by the client (slice A contract). plain logs:read = all
// properties; logs:read:<property> grants narrow to those
// properties (inference: narrow-principal encoding, spec
// requires narrowing without code changes).
function mountScope(session) {
  const narrow = (session.scopes || [])
    .filter((s) => s.startsWith('logs:read:'))
    .map((s) => s.slice('logs:read:'.length)).filter(Boolean);
  const plain = (session.scopes || []).includes('logs:read')
    || (session.scopes || []).includes('*:*');
  if (!plain && narrow.length)
    return { properties: narrow,
      label: `properties ${narrow.join(', ')} (logs:read narrow)` };
  return { label: 'all properties (logs:read)' };
}

async function queryApi(req, ctx, session) {
  let body;
  try { body = await req.json(); }
  catch { return json(400, { ok: false, error: 'json body required' }); }
  if (!body || typeof body !== 'object'
      || (body.filter != null && typeof body.filter !== 'object'))
    return json(400, { ok: false, error: 'POST {mode, filter} required' });
  const tok = readToken(ctx);
  if (!tok)
    return unavailable('no logs read token configured on polybius host');
  const base = (ctx.vars?.CASU_LOGS_URL
    || 'https://api.casuconsulto.click/casu').replace(/\/$/, '');
  const fetchImpl = ctx.vars?.__fetchImpl || fetch;
  try {
    const res = await fetchImpl(`${base}/logs/query.json`, {
      method: 'POST',
      headers: { authorization: `Bearer ${tok}`,
        'content-type': 'application/json',
        'x-casu-logs-scopes': (session.scopes || []).join(','),
        'x-casu-logs-principal': session.principal_id || '' },
      body: JSON.stringify({ mode: body.mode || 'stream',
        filter: body.filter || {}, scope: mountScope(session) }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => null);
    if (!res.ok || !data || data.ok === false)
      return unavailable('central logs query refused: '
        + (data?.error || `status ${res.status}`)
        + ' (server component slice may not be landed yet)');
    return json(200, data);
  } catch (e) {
    return unavailable(`central logs query api unreachable: ${e.name}`);
  }
}

async function shell(req, ctx, session) {
  const viewer = await loadViewer(ctx);
  const mount = viewer
    ? viewer.renderLogsViewerMount({ id: 'lv-polybius',
        api: '/api/logs/query', urlState: true,
        scopeLabel: 'all properties in logs:read scope',
        deepLink: 'https://polybius.casuconsulto.click/' })
    : '<p>▲ log viewer component unavailable — casu '
      + 'src/logs-viewer.js not found on this host. '
      + 'this is not an empty stream.</p>';
  const html = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>polybius — central log viewer</title>
<meta name="description" content="structured log browser over polybius central: filter by property, level, kind, time, and fields.*">
${OG_TAGS}
<style>body{font:15px/1.5 system-ui,sans-serif;margin:1em auto;max-width:1100px;padding:0 1em}
@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}</style>
</head><body>
<header><h1>▸ polybius</h1>
<p>central structured logs · signed in as ${esc(session.username || session.principal_id || 'unknown')}
· scope logs:read · <a href="https://infra.casuconsulto.click/#logs">infra panel embed</a>
· <a href="/auth/logout">log out</a></p></header>
<main>${mount}</main>
<footer><p>source central · retention info 30d, warning/error 180d ·
empty, unavailable, and partial are distinct states and render as such ·
consult: casu logs problems</p></footer>
</body></html>`;
  return new Response(html, { headers: {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store' } });
}

export default async function handler(req, ctx) {
  const url = new URL(req.url);
  const p = url.pathname.replace(/^\/polybius(?=\/|$)/, '') || '/';
  const oidc = polybiusOidc(ctx);
  if (p === '/healthz')
    return json(200, { ok: true, service: 'polybius',
      auth_configured: Boolean(oidc.secret),
      read_token_configured: Boolean(readToken(ctx)) });
  if (p === '/og.png') {
    const file = path.join(path.dirname(
      new URL(import.meta.url).pathname), 'og.png');
    try {
      return new Response(fs.readFileSync(file), { headers: {
        'content-type': 'image/png',
        'cache-control': 'public, max-age=86400' } });
    } catch { return json(404, { ok: false, error: 'og missing' }); }
  }
  if (p === '/auth/callback') return handleCallback(req, ctx, oidc);
  if (p === '/auth/logout') return endSession(req, oidc, '/');
  if (p === '/auth/login')
    return beginLogin(oidc, { returnTo: '/' });
  const session = await liveSession(req, ctx, oidc);
  if (!session || !requireScope(session, 'logs:read')) {
    if (p.startsWith('/api/'))
      return json(401, { ok: false,
        error: 'logs:read scope required', login: '/auth/login' });
    // public landing carries polybius og tags so unfurlers
    // don't inherit the auth/front-page og via redirect.
    if (p === '/' && req.method === 'GET') return landing();
    return beginLogin(oidc, {
      returnTo: url.pathname + url.search });
  }
  if (p === '/api/logs/query' && req.method === 'POST')
    return queryApi(req, ctx, session);
  if (p === '/' && req.method === 'GET')
    return shell(req, ctx, session);
  return json(404, { ok: false, error: 'not found' });
}
