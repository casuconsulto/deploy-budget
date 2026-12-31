// shared admin chrome/auth/audit (enricher-modules spec):
// core supplies chrome, auth, audit; admin + store modules
// render inside it. auth is unified-auth oidc-lite (slice 2):
// redirect to auth.casuconsulto.click, property session 24h,
// scope guards estate:admin:*/estate:store:*. the oz-session
// passcode door is gone; old cookies are never accepted.
import fs from 'node:fs';
import path from 'node:path';
import { beginLogin, csrfOk, endSession, handleCallback,
  liveSession, oidcConfig, requireScope } from './oidc.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
    "'": '&#39;' }[c]));

// one canonical host owns the whole flow: the aggregated
// mount on the api face. callback, pending cookie, and
// session cookie all live on api.casuconsulto.click — the
// infra host serves the panel (caddy-direct, not host-router),
// so an infra callback 404s and a host-only cookie minted
// there never reaches the mount. property-local /admin entry
// redirects here (host-router), preserving property.
export const ADMIN_HOST = 'api.casuconsulto.click';
export const ADMIN_MOUNT = '/host-router';
export function mountUrl(kind, property, params = {}) {
  const base = ADMIN_MOUNT + (kind === 'store' ? '/admin/store' : '/admin');
  const q = new URLSearchParams();
  if (property) q.set('property', property);
  for (const [k, v] of Object.entries(params))
    if (v !== undefined && v !== null) q.set(k, v);
  const qs = q.toString();
  return qs ? `${base}?${qs}` : base;
}

export function estateOidc(ctx, kind) {
  // kind: 'admin' | 'store'; one client, per-surface callback
  return oidcConfig(ctx, {
    clientId: 'estate-admin',
    secretVar: 'AUTH_CLIENT_ESTATE_ADMIN_SECRET',
    redirectUri: `https://${ADMIN_HOST}${mountUrl(kind)}/auth/callback`,
    scopes: ['estate:admin:read', 'estate:admin:write',
      'estate:store:read', 'estate:store:write'],
    cookie: '__Host-estate_admin_session',
  });
}

// handler path carries the tenant segment the router prepends
// (/admin/admin, /store/admin/store); public path is the rest.
export function publicPath(pathname) {
  return pathname.replace(/^\/(admin|store)(?=\/admin)/, '');
}

// returns {session} or {response} (redirect/callback/logout/403)
export async function guard(req, ctx, kind, readScope, writeScope) {
  const c = estateOidc(ctx, kind);
  const url = new URL(req.url);
  const pub = publicPath(url.pathname);
  if (pub.endsWith('/auth/callback'))
    return { response: await handleCallback(req, ctx, c) };
  if (pub.endsWith('/auth/logout'))
    return { response: endSession(req, c,
      mountUrl(kind, url.searchParams.get('property'))) };
  const session = await liveSession(req, ctx, c);
  if (!session) {
    if (req.method !== 'GET')
      return { response: page('admin',
        '<p>✗ session required</p>', 401) };
    // return to the mount, not the bare path: caddy strips
    // /host-router before the router, so pub alone lands on
    // api /admin (casu tenant, not found) and loses the mount.
    // url.search carries ?property= through the login round trip.
    return { response: beginLogin(c,
      { returnTo: ADMIN_MOUNT + pub + url.search }) };
  }
  const scope = req.method === 'GET' ? readScope : writeScope;
  if (!requireScope(session, scope)) {
    audit(ctx, { surface: kind, action: 'scope-denied', scope,
      principal_id: session.principal_id });
    return { response: page('admin',
      `<p>✗ missing scope ${esc(scope)}</p>`, 403) };
  }
  if (req.method === 'POST') {
    const form = await req.clone().formData().catch(() => null);
    const fields = {};
    if (form) for (const [k, v] of form.entries()) fields[k] = v;
    if (!csrfOk(req, session, fields))
      return { response: page('admin',
        '<p>✗ csrf check failed</p>', 403) };
  }
  return { session };
}

export function audit(ctx, entry) {
  // append-only jsonl in admin/store data dir; entry carries
  // action + property + table/id only, never values/secrets.
  try {
    fs.mkdirSync(ctx.dataDir, { recursive: true });
    fs.appendFileSync(path.join(ctx.dataDir, 'admin-audit.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch (e) {
    ctx.log(`audit failed: ${e.message}`, 'error',
      `${ctx.tenant || 'admin'}.audit_failed`);
  }
  ctx.log(`admin audit ${JSON.stringify(entry)}`, 'info',
    `${ctx.tenant || 'admin'}.audit`,
    { action: entry.action || null,
      property: entry.property || null });
}

export function page(title, body, status = 200) {
  return new Response(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="robots" content="noindex"><title>${esc(title)}</title><style>
body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:1rem;max-width:72rem}
nav{display:flex;gap:1rem;flex-wrap:wrap;border-bottom:2px solid currentColor;padding-bottom:.5rem;margin-bottom:1rem}
table{border-collapse:collapse;display:block;overflow-x:auto}
th,td{border:1px solid #888;padding:.3rem .5rem;text-align:left;vertical-align:top;max-width:24rem;overflow-wrap:anywhere}
code{font-family:ui-monospace,monospace}.muted{opacity:.7}
button,input,select{font:inherit;padding:.3rem .5rem}
</style></head><body>${body}</body></html>`,
    { status, headers: { 'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store', 'x-robots-tag': 'noindex',
      'referrer-policy': 'no-referrer' } });
}
export function chrome(property, active, inner) {
  const mark = (id, label, href) =>
    `<a href="${href}"${active === id ? ' aria-current="page"' : ''}>${active === id ? '▸ ' : ''}${label}</a>`;
  return `<nav><strong>${esc(property || 'estate')} admin</strong>`
    + mark('admin', 'admin', mountUrl('admin', property))
    + mark('store', 'datastore', mountUrl('store', property))
    + `</nav>${inner}`;
}
