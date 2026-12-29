// shared admin chrome/auth/audit (enricher-modules spec):
// core supplies chrome, auth, audit; admin + store modules
// render inside it. oz-session: passcode hash from ctx.vars
// (PASTE_PASSCODE_HASH / CASU_UI_PASSCODE_HASH shape, sha256
// hex), session cookie derives from hash, plain passcode never
// stored. secrets never displayed or logged.
import fs from 'node:fs';
import path from 'node:path';
import { createHash, timingSafeEqual } from 'node:crypto';

export const sha = (s) => createHash('sha256').update(s).digest('hex');
export const esc = (s) => String(s ?? '').replace(/[&<>\"']/g,
  (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
    "'": '&#39;' }[c]));

export function passcodeHash(ctx) {
  return ctx.vars?.PASTE_PASSCODE_HASH
    || ctx.vars?.CASU_UI_PASSCODE_HASH || null;
}
export function authed(req, ctx) {
  const hash = passcodeHash(ctx);
  if (!hash) return false;
  const cookie = req.headers.get('cookie') || '';
  const want = sha('session:' + hash);
  for (const name of ['admin_session', 'paste_session']) {
    const m = cookie.match(new RegExp(name + '=([0-9a-f]+)'));
    if (m && m[1].length === want.length
        && timingSafeEqual(Buffer.from(m[1]), Buffer.from(want)))
      return true;
  }
  return false;
}
export async function login(req, ctx, back) {
  const hash = passcodeHash(ctx);
  const form = await req.formData().catch(() => null);
  const given = form?.get('passcode');
  if (hash && typeof given === 'string'
      && timingSafeEqual(Buffer.from(sha(given)), Buffer.from(hash)))
    return new Response(null, { status: 303, headers: {
      location: back,
      'set-cookie': `admin_session=${sha('session:' + hash)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=2592000` } });
  return page('admin', `<p>✗ wrong passcode</p>${loginForm(back)}`, 401);
}
export const loginForm = (back) =>
  `<form method="post" action="${esc(back)}"><p><label>passcode <input type="password" name="passcode" autocomplete="current-password"></label> <button>enter</button></p></form>`;

export function audit(ctx, entry) {
  // append-only jsonl in admin/store data dir; entry carries
  // action + property + table/id only, never values/secrets.
  try {
    fs.mkdirSync(ctx.dataDir, { recursive: true });
    fs.appendFileSync(path.join(ctx.dataDir, 'admin-audit.jsonl'),
      JSON.stringify({ at: new Date().toISOString(), ...entry }) + '\n');
  } catch (e) { ctx.log(`audit failed: ${e.message}`); }
  ctx.log(`admin audit ${JSON.stringify(entry)}`);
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
  const q = property ? `?property=${encodeURIComponent(property)}` : '';
  const mark = (id, label, href) =>
    `<a href="${href}"${active === id ? ' aria-current="page"' : ''}>${active === id ? '▸ ' : ''}${label}</a>`;
  return `<nav><strong>${esc(property || 'estate')} admin</strong>`
    + mark('admin', 'admin', `/admin${q}`)
    + mark('store', 'datastore', `/admin/store${q}`)
    + `</nav>${inner}`;
}
