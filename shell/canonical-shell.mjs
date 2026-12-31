// canonical-shell (dec 18 2026, vercel exit): the caddy canonical
// shell for switch-toggled projects whose prod/preview origins both
// live on cloudzy. replaces the vercel middleware shells
// (blog/aohell/ai-or-nah shape, docs/toggle.md) without the ssr
// router detour: that detour is GET/HEAD-only and buffers, which
// kills aohell POST/streaming and blog comment posts. this proxy
// pipes method, body, and response stream through untouched.
//
// semantics mirror the middleware exactly:
//   precedence query (?env=preview|prod|clear, dev/development
//   alias preview) > cookie casu-env-<slug> > switch
//   (GET <mode url>, per request, fail-open prod);
//   x-served-from / x-env-source on every response;
//   x-canonical-preview: 1|0 always overridden upstream, so no
//   spoofed/stale value reaches the origin (blog pill + noindex
//   key on it); x-robots-tag stripped when preview serves
//   canonically; optional badge cookie (<slug>-env-mode, the
//   aohell/ai-or-nah shell pill) and retired-cookie expiry
//   (blog-env-mode); optional badge injection into preview html
//   (tunes: preview origin has no pill of its own, the ssr
//   router used to inject it); optional cache-control no-store
//   (the old vercel.json shell header).
// preview upstream failure on GET/HEAD fails open to prod with
// x-served-from: prod-fallback (toggle contract); other methods
// are never replayed — a failed POST is a 502, not a duplicate.
// failure includes connection error, 5xx status, and no response
// headers within SHELL_PREVIEW_TIMEOUT_MS (default 10000): tunes
// preview ssr renders used to hang ~31s into a 501 under load
// (dec 20 2026) and the shell faithfully proxied the hang + 501
// onto the canonical url. prod 5xx passes through untouched —
// fallback is preview-only, and only once.
//
// env: SHELL_SLUG, SHELL_PORT, SHELL_PROD, SHELL_PREVIEW,
// SHELL_ALWAYS_PROD_PREFIXES (comma list; tunes /api/player/ —
// middleware detoured only pages+sw.js, api stayed prod, and
// the preview origin 501s api by design),
// (http://127.0.0.1:<port> or https://host upstreams), SHELL_MODE_URL (default
// https://api.casuconsulto.click/budget/switch/<slug>/mode),
// SHELL_BADGE_COOKIE, SHELL_EXPIRE_COOKIE, SHELL_BADGE_INJECT=1,
// SHELL_NO_STORE=1, SHELL_TOKEN_FILE (/.deploy-token served by
// the shell itself, like the vercel shell's static token file).
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const SLUG = process.env.SHELL_SLUG || '';
const PORT = Number(process.env.SHELL_PORT || 0);
const PROD = new URL(process.env.SHELL_PROD || 'http://127.0.0.1:9');
const PREVIEW = new URL(process.env.SHELL_PREVIEW || 'http://127.0.0.1:9');
const MODE_URL = process.env.SHELL_MODE_URL
  || `https://api.casuconsulto.click/budget/switch/${SLUG}/mode`;
const BADGE_COOKIE = process.env.SHELL_BADGE_COOKIE || '';
const EXPIRE_COOKIE = process.env.SHELL_EXPIRE_COOKIE || '';
const BADGE_INJECT = process.env.SHELL_BADGE_INJECT === '1';
const NO_STORE = process.env.SHELL_NO_STORE === '1';
const TOKEN_FILE = process.env.SHELL_TOKEN_FILE || '';
const ALWAYS_PROD = (process.env.SHELL_ALWAYS_PROD_PREFIXES || '')
  .split(',').map((p) => p.trim()).filter(Boolean);
const PREVIEW_TIMEOUT_MS = Number(
  process.env.SHELL_PREVIEW_TIMEOUT_MS || 10000);

// byte-identical to service/toggle.py BADGE_HTML (ssr-kit too).
export const BADGE_HTML = '<a id="casu-preview-badge" href="?env=clear" '
  + 'title="development build serving on the canonical url — '
  + 'tap to clear your env override" '
  + 'style="position:fixed;right:max(10px,env(safe-area-inset-right));'
  + 'bottom:max(10px,env(safe-area-inset-bottom));z-index:2147483647;'
  + 'background:#ff2e88;color:#fff;font:600 12px/1 ui-monospace,'
  + 'monospace;letter-spacing:.08em;padding:6px 10px;'
  + 'border-radius:999px;text-decoration:none;'
  + 'box-shadow:0 2px 10px rgba(0,0,0,.45)">'
  + '(under development)</a>';

export function injectBadge(html) {
  if (html.includes('casu-preview-badge')) return html;
  const idx = html.toLowerCase().lastIndexOf('</body>');
  if (idx === -1) return html + BADGE_HTML;
  return html.slice(0, idx) + BADGE_HTML + html.slice(idx);
}

// query > cookie > switch; returns {mode|null, source, setCookie}
// mode null means "ask the switch".
export function resolveOverride(slug, searchParams, cookieHeader) {
  const name = `casu-env-${slug}`;
  let env = searchParams.get('env');
  if (env === 'dev' || env === 'development') env = 'preview';
  if (env === 'preview' || env === 'prod') {
    return { mode: env, source: 'query',
      setCookie: `${name}=${env}; Max-Age=2592000; Path=/; SameSite=Lax` };
  }
  if (env === 'clear') {
    return { mode: null, source: 'query',
      setCookie: `${name}=; Max-Age=0; Path=/; SameSite=Lax` };
  }
  const cookie = (cookieHeader || '').split(';')
    .map((p) => p.trim())
    .find((p) => p.startsWith(name + '='));
  let value = cookie ? cookie.slice(name.length + 1) : null;
  if (value === 'dev' || value === 'development') value = 'preview';
  if (value === 'preview' || value === 'prod') {
    return { mode: value, source: 'cookie', setCookie: null };
  }
  return { mode: null, source: 'switch', setCookie: null };
}

async function switchMode() {
  try {
    const r = await fetch(MODE_URL, {
      cache: 'no-store', signal: AbortSignal.timeout(2500),
    });
    if (r.ok) {
      const mode = (await r.json()).mode;
      if (mode === 'preview' || mode === 'prod') return mode;
    }
  } catch { /* fail open to prod */ }
  return 'prod';
}

function proxy(req, res, upstream, mode, source, setCookies, isFallback) {
  const headers = { ...req.headers };
  delete headers['x-canonical-preview'];
  headers['x-canonical-preview'] = mode === 'preview' ? '1' : '0';
  headers['x-forwarded-host'] = req.headers.host || '';
  headers.host = upstream.host;
  // preview GET/HEAD may fail open to prod exactly once, on
  // error, 5xx, or header timeout — whichever comes first.
  const canFallback = mode === 'preview' && !isFallback
    && (req.method === 'GET' || req.method === 'HEAD');
  let settled = false;
  const failOpen = () => {
    if (settled || res.headersSent) return false;
    settled = true;
    req.resume();
    proxy(req, res, PROD, 'prod', source, setCookies, true);
    return true;
  };
  // https upstreams (wave3: shell on ec2, origins still cloudzy
  // public hosts until wave4) — sni/host from the origin url.
  const transport = upstream.protocol === 'https:' ? https : http;
  const up = transport.request({
    hostname: upstream.hostname,
    port: upstream.port || (upstream.protocol === 'https:' ? 443 : 80),
    servername: upstream.hostname,
    path: req.url, method: req.method, headers,
  }, (upRes) => {
    if (canFallback && upRes.statusCode >= 500) {
      upRes.destroy();
      failOpen();
      return;
    }
    settled = true;
    const out = { ...upRes.headers };
    if (mode === 'preview') delete out['x-robots-tag'];
    out['x-served-from'] = isFallback ? 'prod-fallback' : mode;
    out['x-env-source'] = source;
    if (NO_STORE) out['cache-control'] = 'no-store';
    const cookies = [...(out['set-cookie'] || []), ...setCookies];
    if (cookies.length) out['set-cookie'] = cookies;
    const inject = BADGE_INJECT && mode === 'preview'
      && (out['content-type'] || '').includes('text/html')
      && req.method !== 'HEAD';
    if (!inject) {
      res.writeHead(upRes.statusCode, out);
      upRes.pipe(res);
      return;
    }
    // preview html only (tunes): buffer to inject the badge the
    // ssr router used to add. never on the streaming surfaces —
    // badge-inject shells are static/page shells by config.
    const chunks = [];
    upRes.on('data', (c) => chunks.push(c));
    upRes.on('end', () => {
      const body = injectBadge(Buffer.concat(chunks).toString('utf8'));
      delete out['content-length'];
      delete out['content-encoding'];
      res.writeHead(upRes.statusCode, out);
      res.end(body);
    });
  });
  if (canFallback && PREVIEW_TIMEOUT_MS > 0) {
    // no headers within budget = preview wedged; do not proxy
    // the hang onto canonical. cleared once headers arrive
    // (settled), so slow streaming bodies are untouched.
    up.setTimeout(PREVIEW_TIMEOUT_MS, () => {
      if (settled) return;
      up.destroy();
      if (!failOpen() && !res.headersSent) {
        res.writeHead(502, { 'content-type': 'text/plain',
          'x-served-from': mode, 'x-env-source': source });
        res.end('canonical shell: upstream timeout\n');
      }
    });
  }
  up.on('error', () => {
    if (canFallback && failOpen()) return;
    // settled: fallback proxy or the streamed response owns res;
    // a destroy-triggered error must not race either with a 502.
    if (settled) { if (res.headersSent) res.end(); return; }
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain',
        'x-served-from': mode, 'x-env-source': source });
    }
    res.end('canonical shell: upstream unavailable\n');
  });
  req.pipe(up);
}

export function createShell() {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://shell');
      // plain /.deploy-token is the shell's own deploy token;
      // ?env=prod|preview asks the origin that would serve, so
      // origin deploys stay token-verifiable through canonical.
      if (url.pathname === '/.deploy-token' && TOKEN_FILE
          && !url.searchParams.get('env')) {
        try {
          const tok = fs.readFileSync(TOKEN_FILE, 'utf8');
          res.writeHead(200, { 'content-type': 'text/plain',
            'cache-control': 'no-store' });
          return res.end(req.method === 'HEAD' ? '' : tok);
        } catch { /* fall through to origin token */ }
      }
      const o = resolveOverride(SLUG, url.searchParams, req.headers.cookie);
      const mode = o.mode || await switchMode();
      const setCookies = [];
      if (o.setCookie) setCookies.push(o.setCookie);
      if (BADGE_COOKIE) {
        setCookies.push(`${BADGE_COOKIE}=${mode}; Path=/; SameSite=Lax`);
      }
      if (EXPIRE_COOKIE) {
        setCookies.push(`${EXPIRE_COOKIE}=; Max-Age=0; Path=/; SameSite=Lax`);
      }
      const alwaysProd = ALWAYS_PROD.some(
        (p) => url.pathname.startsWith(p));
      const servedMode = alwaysProd ? 'prod' : mode;
      proxy(req, res, servedMode === 'preview' ? PREVIEW : PROD,
        servedMode, o.source, setCookies, false);
    } catch (e) {
      console.error('shell error', e);
      if (!res.headersSent) res.writeHead(500);
      res.end('canonical shell error\n');
    }
  });
}

if (process.argv[1]
    && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  if (!SLUG || !PORT) {
    console.error('SHELL_SLUG and SHELL_PORT required');
    process.exit(2);
  }
  createShell().listen(PORT, '127.0.0.1',
    () => console.log(`canonical-shell ${SLUG} :${PORT} `
      + `prod=${PROD.href} preview=${PREVIEW.href}`));
}
