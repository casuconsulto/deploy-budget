// host-router, bun edition (one-process bun estate slice 1,
// specs/one-process-bun-estate.md). behavior-identical port of
// host_router.py: canonical-shell switch proxy, preview-host
// static trees, ssr proxy, wave 2 lazy dispatch (/lazy-py,
// /lazy-node; env derived here, asserted x-casu-tenant/x-casu-env,
// client copies stripped), wave 3b canonical host_tenants
// dispatch, lazy_shell badge cookie + canonical-preview +
// no-store, strip_env_query, streaming chunked proxies with
// header/body inactivity timeouts split, preview fail-open to
// prod on GET/HEAD error/5xx/header-timeout.
// run: ROUTER_PORT=8145 bun router/host-router-bun.mjs
// health: /.router-health. config: ROUTER_CONFIG or router.json
// beside this file (generated, generate-config.mjs).
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ModuleHost, enumerateModules } from './modules.mjs';
import { recycleDecision } from './estate.mjs';

const BADGE = '<a id="casu-preview-badge" href="?env=clear" '
  + 'title="development build serving on the canonical url — tap to clear your env override" '
  + 'style="position:fixed;right:max(10px,env(safe-area-inset-right));'
  + 'bottom:max(10px,env(safe-area-inset-bottom));z-index:2147483647;'
  + 'background:#ff2e88;color:#fff;font:600 12px/1 ui-monospace,monospace;'
  + 'letter-spacing:.08em;padding:6px 10px;border-radius:999px;text-decoration:none;'
  + 'box-shadow:0 2px 10px rgba(0,0,0,.45)">(under development)</a>';
const TYPES = { '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml; charset=utf-8', '.woff2': 'font/woff2',
  '.webmanifest': 'application/manifest+json', '.md': 'text/plain; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8', '.html': 'text/html; charset=utf-8',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.webp': 'image/webp', '.ico': 'image/x-icon' };
const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'te', 'trailer',
  'upgrade', 'proxy-authorization', 'proxy-authenticate']);
const METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'PATCH']);

function injectBadge(html) {
  if (html.includes('casu-preview-badge')) return html;
  const i = html.toLowerCase().lastIndexOf('</body>');
  return i === -1 ? html + BADGE : html.slice(0, i) + BADGE + html.slice(i);
}

function resolveOverride(slug, query, cookie) {
  const name = `casu-env-${slug}`;
  let env = query.get('env');
  if (env === 'dev' || env === 'development') env = 'preview';
  if (env === 'preview' || env === 'prod')
    return [env, 'query', `${name}=${env}; Max-Age=2592000; Path=/; SameSite=Lax`];
  if (env === 'clear')
    return [null, 'query', `${name}=; Max-Age=0; Path=/; SameSite=Lax`];
  for (let part of (cookie || '').split(';')) {
    part = part.trim();
    if (part.startsWith(name + '=')) {
      let v = part.slice(name.length + 1);
      if (v === 'dev' || v === 'development') v = 'preview';
      if (v === 'preview' || v === 'prod') return [v, 'cookie', null];
    }
  }
  return [null, 'switch', null];
}

async function switchMode(tenant) {
  const url = tenant.mode_url
    || `https://api.casuconsulto.click/budget/switch/${tenant.slug}/mode`;
  try {
    const r = await fetch(url, { signal: AbortSignal.timeout(2500) });
    if (r.status === 200) {
      const m = (await r.json()).mode;
      if (m === 'preview' || m === 'prod') return m;
    } else await r.body?.cancel();
  } catch { /* fall through to prod, python parity */ }
  return 'prod';
}

function sendBytes(req, status, body, ctype, extra = {}) {
  const headers = new Headers();
  headers.set('content-type', ctype);
  for (const [k, v] of Object.entries(extra))
    for (const one of (Array.isArray(v) ? v : [v])) headers.append(k, one);
  const buf = typeof body === 'string' ? Buffer.from(body) : body;
  headers.set('content-length', String(buf.length));
  return new Response(req.method === 'HEAD' ? null : buf, { status, headers });
}

// upstream fetch with header-wait timeout; body inactivity bound
// applied while streaming. returns {res, abort} or throws.
async function upstreamFetch(url, { method, headers, body, headerTimeoutS }) {
  const ctl = new AbortController();
  const timer = headerTimeoutS == null ? null
    : setTimeout(() => ctl.abort(new Error('header timeout')), headerTimeoutS * 1000);
  try {
    const res = await fetch(url, {
      method, headers, body: body ?? undefined,
      redirect: 'manual', decompress: false, signal: ctl.signal,
    });
    return { res, ctl };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// stream upstream body to client chunk by chunk; inactivity
// timeout (seconds, null = none) aborts upstream and errors the
// client stream mid-body — truncation stays visible, no clean
// terminator (python parity). client disconnect cancels upstream.
function streamBody(res, ctl, bodyTimeoutS) {
  if (!res.body) return null;
  const reader = res.body.getReader();
  return new ReadableStream({
    async pull(controller) {
      let timer = null;
      try {
        const read = reader.read();
        const { done, value } = bodyTimeoutS == null ? await read
          : await Promise.race([read, new Promise((_, rej) => {
              timer = setTimeout(() => {
                ctl.abort(new Error('body inactivity timeout'));
                rej(new Error('body inactivity timeout'));
              }, bodyTimeoutS * 1000);
            })]);
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (e) {
        controller.error(e);
      } finally {
        if (timer) clearTimeout(timer);
      }
    },
    cancel() { ctl.abort(); reader.cancel().catch(() => {}); },
  });
}

async function readAll(res, ctl, bodyTimeoutS) {
  const chunks = [];
  if (!res.body) return Buffer.alloc(0);
  const reader = res.body.getReader();
  for (;;) {
    let timer = null;
    try {
      const read = reader.read();
      const { done, value } = bodyTimeoutS == null ? await read
        : await Promise.race([read, new Promise((_, rej) => {
            timer = setTimeout(() => {
              ctl.abort(new Error('body inactivity timeout'));
              rej(new Error('body inactivity timeout'));
            }, bodyTimeoutS * 1000);
          })]);
      if (done) break;
      chunks.push(Buffer.from(value));
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  return Buffer.concat(chunks);
}

// copy upstream response headers minus hop/content-length and
// caller-named strips; set-cookie stays multi-valued.
function copyHeaders(res, strip = new Set()) {
  const out = new Headers();
  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie() : [];
  for (const [k, v] of res.headers.entries()) {
    const lk = k.toLowerCase();
    if (HOP.has(lk) || lk === 'content-length' || strip.has(lk)) continue;
    if (lk === 'set-cookie') continue;
    out.set(k, v);
  }
  for (const c of cookies) out.append('set-cookie', c);
  return out;
}

function forwardHeaders(req, stripExtra) {
  const headers = new Headers();
  for (const [k, v] of req.headers.entries()) {
    const lk = k.toLowerCase();
    if (HOP.has(lk) || stripExtra.has(lk)) continue;
    headers.set(k, v);
  }
  headers.set('x-forwarded-host', req.headers.get('host') || '');
  return headers;
}

function fwdQueryForModule(url, route, tenant, queryOverride) {
  let q = queryOverride;
  if (q == null) {
    q = url.search.replace(/^\?/, '');
    if ((route.strip_env_query || []).includes(tenant))
      q = q.split('&').filter(p => p && !p.startsWith('env=')).join('&');
  }
  return q ? '?' + q : '';
}

export function createRouter(cfg, port = 0, moduleHost = cfg._moduleHost || null) {
  let server = null;
  async function proxy(req, url, tenant, upstream, mode, source, cookies,
                       body, fallback = false) {
    const u = new URL(upstream);
    const headers = forwardHeaders(req, new Set(
      ['host', 'x-canonical-preview', 'content-length', 'x-casu-tenant', 'x-casu-env']));
    headers.set('x-canonical-preview', mode === 'preview' ? '1' : '0');
    headers.set('host', u.host);
    const canFb = tenant.kind === 'shell' && mode === 'preview' && !fallback
      && (req.method === 'GET' || req.method === 'HEAD');
    // header/body timeout split: preview budget bounds header
    // wait only (fallback decision); body inactivity gets the
    // tenant timeout.
    const bodyTimeout = tenant.timeout_s || 30;
    const headerTimeout = canFb ? (tenant.preview_timeout_ms ?? 10000) / 1000
      : bodyTimeout;
    let res, ctl;
    try {
      ({ res, ctl } = await upstreamFetch(
        new URL(url.pathname + url.search, u.origin).href,
        { method: req.method, headers, body, headerTimeoutS: headerTimeout }));
      if (canFb && res.status >= 500) {
        await res.body?.cancel();
        return proxy(req, url, tenant, tenant.prod, 'prod', source, cookies, body, true);
      }
    } catch {
      if (canFb)
        return proxy(req, url, tenant, tenant.prod, 'prod', source, cookies, body, true);
      return sendBytes(req, 502, 'host-router: upstream unavailable\n', 'text/plain',
        { 'x-served-from': mode, 'x-env-source': source });
    }
    const inject = tenant.badge_inject && mode === 'preview'
      && (res.headers.get('content-type') || '').includes('text/html')
      && req.method !== 'HEAD';
    const strip = new Set(mode === 'preview' ? ['x-robots-tag'] : []);
    const out = copyHeaders(res, strip);
    out.set('x-served-from', fallback ? 'prod-fallback' : mode);
    out.set('x-env-source', source);
    out.set('x-router', 'host-router');
    if (tenant.no_store) out.set('cache-control', 'no-store');
    for (const ck of cookies) out.append('set-cookie', ck);
    if (inject) {
      let data;
      try {
        data = await readAll(res, ctl, bodyTimeout);
      } catch {
        return sendBytes(req, 502, 'host-router: upstream unavailable\n', 'text/plain',
          { 'x-served-from': mode, 'x-env-source': source });
      }
      data = Buffer.from(injectBadge(data.toString('utf8')));
      out.delete('content-encoding');
      out.set('content-length', String(data.length));
      return new Response(data, { status: res.status, headers: out });
    }
    const noBody = res.status === 204 || res.status === 304 || req.method === 'HEAD';
    if (noBody) { await res.body?.cancel(); }
    return new Response(noBody ? null : streamBody(res, ctl, bodyTimeout),
      { status: res.status, headers: out });
  }

  async function proxyLazy(req, url, route, remainder, query, opts = {}) {
    const { forceEnv = null, queryOverride = null, source = null,
      cookies = null, fallbackEnv = null, body = null, servedFrom = null,
      canonicalPreview = null, noStore = false, timeoutS = null,
      previewTimeoutS = null } = opts;
    let env = query.get('env');
    if (forceEnv == null && env != null
        && !['prod', 'preview', 'dev'].includes(env))
      return sendBytes(req, 400, 'host-router: unknown env\n', 'text/plain',
        { 'x-router': 'host-router' });
    env = forceEnv || env || 'prod';
    if (remainder.startsWith('/__lazy/accounting'))
      return sendBytes(req, 403, 'host-router: accounting is loopback-only\n',
        'text/plain', { 'x-router': 'host-router' });
    const segment = remainder.replace(/^\//, '').split('/')[0];
    const tenant = (route.tenants || []).includes(segment) ? segment : '';
    if (segment && !tenant && segment !== '.deploy-token' && segment !== '__lazy')
      return sendBytes(req, 404, 'host-router: unknown lazy tenant\n', 'text/plain',
        { 'x-router': 'host-router' });
    // lazy-python-host retirement (2026-12-31): every tenant on
    // the /lazy-py route is a bun module now (canServe), so the
    // python shared-services host (:8146) has no tenants left.
    // its last two surfaces — __lazy/health and the host deploy
    // token — are answered here when the route declares
    // module_health/token_file. tenant paths dispatch to
    // modules below; the proxy fallthrough to :8146 stays as
    // rollback (start lazy-python-host, drop module_health).
    if (remainder === '/__lazy/health' && route.module_health && moduleHost) {
      const tenants = (route.tenants || [])
        .filter(t => moduleHost.canServe(t)).sort();
      const resident = moduleHost.accounting().tenants
        .filter(i => i.resident && tenants.includes(i.tenant))
        .map(i => `${i.tenant}/${i.env}`).sort();
      return sendBytes(req, 200, JSON.stringify({ ok: true,
        service: 'host-router', host: 'bun-module-host',
        tenants, resident }, null, 1) + '\n', 'application/json',
        { 'x-router': 'host-router', 'x-module-host': 'in-process',
          'cache-control': 'no-store' });
    }
    if (remainder === '/.deploy-token' && route.token_file
        && fs.existsSync(route.token_file))
      return sendBytes(req, 200, fs.readFileSync(route.token_file),
        'text/plain', { 'x-router': 'host-router',
          'cache-control': 'no-store' });
    // slice 2+5: module dispatch (in-process, or worker+native).
    // isolation process / worker+shim (or no manifest) falls
    // through to proxy below — never downgraded.
    if (moduleHost && tenant && moduleHost.canServe(tenant)
        && remainder !== '/__lazy/health'
        && !remainder.startsWith('/__lazy/')
        && segment !== '.deploy-token') {
      const hdrs = {};
      for (const [k, v] of req.headers.entries()) hdrs[k.toLowerCase()] = v;
      delete hdrs['x-casu-tenant']; delete hdrs['x-casu-env'];
      const mt = moduleHost.timeoutsFor(tenant);
      const explicitTimeout = timeoutS || (route.timeouts || {})[tenant]
        || null;
      const res = await moduleHost.dispatch(tenant, env, {
        method: req.method, path: remainder,
        search: fwdQueryForModule(url, route, tenant, queryOverride),
        headers: hdrs, body, modules_dir: cfg._modulesDir || null,
        property: hdrs['x-casu-property'] || null,
        client_ip: server?.requestIP(req)?.address || null,
        // timeout parity with proxy path: preview header budget
        // bounds the fallback decision, tenant timeout bounds
        // header (non-fallback) + body inactivity
        header_timeout_s: fallbackEnv
          ? (previewTimeoutS ?? mt.preview_header_s ?? 30)
          : (explicitTimeout ?? mt.header_s ?? null),
        body_timeout_s: explicitTimeout ?? mt.body_s ?? null });
      if (res) {
        if (fallbackEnv && res.status >= 500
            && (req.method === 'GET' || req.method === 'HEAD')) {
          await res.body?.cancel();
          return proxyLazy(req, url, route, remainder, query,
            { ...opts, forceEnv: fallbackEnv, servedFrom: 'prod-fallback',
              canonicalPreview: canonicalPreview != null ? '0' : null });
        }
        const out = new Headers(res.headers);
        out.delete('x-served-from'); out.delete('x-env-source');
        out.delete('x-router'); out.delete('content-length');
        if (cookies) for (const ck of cookies) out.append('set-cookie', ck);
        if (canonicalPreview === '1') out.delete('x-robots-tag');
        if (noStore) out.set('cache-control', 'no-store');
        out.set('x-served-from', servedFrom || env);
        out.set('x-env-source', source || (forceEnv ? 'host'
          : query.get('env') ? 'query' : 'default'));
        out.set('x-router', 'host-router');
        out.set('x-module-host', moduleHost.isolationOf(tenant));
        const noBody = res.status === 204 || res.status === 304
          || req.method === 'HEAD';
        if (noBody) await res.body?.cancel();
        return new Response(noBody ? null : res.body,
          { status: res.status, headers: out });
      }
    }
    const u = new URL(route.upstream);
    const headers = forwardHeaders(req, new Set(
      ['host', 'content-length', 'x-casu-tenant', 'x-casu-env', 'x-canonical-preview']));
    headers.set('x-casu-tenant', tenant);
    headers.set('x-casu-env', env);
    if (canonicalPreview != null)
      headers.set('x-canonical-preview', canonicalPreview);
    headers.set('host', u.host);
    let fwdQuery = queryOverride;
    if (fwdQuery == null) {
      fwdQuery = url.search.replace(/^\?/, '');
      if ((route.strip_env_query || []).includes(tenant))
        fwdQuery = fwdQuery.split('&')
          .filter(p => p && !p.startsWith('env=')).join('&');
    }
    const pathQ = remainder + (fwdQuery ? '?' + fwdQuery : '');
    const longLived = (route.streaming_paths || []).includes(remainder);
    const tenantTimeout = timeoutS || (route.timeouts || {})[tenant] || 30;
    const canFb = !!fallbackEnv && (req.method === 'GET' || req.method === 'HEAD');
    const headerTimeout = longLived ? 10
      : canFb ? (previewTimeoutS || 30) : tenantTimeout;
    const fbOpts = { ...opts, forceEnv: fallbackEnv, servedFrom: 'prod-fallback',
      canonicalPreview: canonicalPreview != null ? '0' : null };
    // host-mediated python tenant capture (producer sweep
    // 2026-12-31): on the rollback fallthrough, python tenants
    // run in-process in the separate lazy-python-host (:8146)
    // — host-router cannot see their stderr/tracebacks, and
    // reading the response
    // body would break streaming and could carry tenant
    // data. narrowest safe seam: upstream failure status
    // forwarded as tenant.error under the tenant property,
    // fields.module naming it, rate-bounded in ModuleHost.
    const capturePython = (outcome, status) => {
      if (moduleHost && tenant && u.port === '8146')
        moduleHost.tenantError(tenant, 'error',
          `python tenant ${tenant} upstream ${outcome}`,
          { env, outcome, ...(status ? { status } : {}) });
    };
    let res, ctl;
    try {
      ({ res, ctl } = await upstreamFetch(new URL(pathQ, u.origin).href,
        { method: req.method, headers, body, headerTimeoutS: headerTimeout }));
      if (canFb && res.status >= 500) {
        await res.body?.cancel();
        return proxyLazy(req, url, route, remainder, query, fbOpts);
      }
      if (res.status >= 500) capturePython('5xx', res.status);
    } catch {
      if (canFb) return proxyLazy(req, url, route, remainder, query, fbOpts);
      capturePython('unavailable', null);
      return sendBytes(req, 502, 'host-router: lazy host unavailable\n', 'text/plain',
        { 'x-served-from': env, 'x-router': 'host-router' });
    }
    const out = copyHeaders(res, new Set(['x-served-from', 'x-env-source', 'x-router']));
    if (cookies) for (const ck of cookies) out.append('set-cookie', ck);
    if (canonicalPreview === '1') out.delete('x-robots-tag');
    if (noStore) out.set('cache-control', 'no-store');
    out.set('x-served-from', servedFrom || env);
    out.set('x-env-source', source || (forceEnv ? 'host'
      : query.get('env') ? 'query' : 'default'));
    out.set('x-router', 'host-router');
    const noBody = res.status === 204 || res.status === 304 || req.method === 'HEAD';
    if (noBody) await res.body?.cancel();
    return new Response(
      noBody ? null : streamBody(res, ctl, longLived ? null : tenantTimeout),
      { status: res.status, headers: out });
  }

  function serveFileRoot(req, root, inner, cache = null, extra = null, htmlOnlyCache = false) {
    // caddy file_server parity: exact file or dir index.html,
    // else 404 (no spa fallback).
    let decoded;
    try { decoded = decodeURIComponent(inner); } catch { decoded = inner; }
    const norm = path.posix.normalize('/' + decoded.replace(/^\//, ''));
    let target = path.normalize(path.join(root, norm.replace(/^\//, '')));
    if (target !== root && !target.startsWith(root + path.sep))
      return sendBytes(req, 400, 'bad path\n', 'text/plain');
    try {
      if (fs.statSync(target).isDirectory())
        target = path.join(target, 'index.html');
    } catch { /* falls to 404 below */ }
    if (!fs.existsSync(target) || !fs.statSync(target).isFile())
      return sendBytes(req, 404, 'not found\n', 'text/plain',
        { 'x-router': 'host-router' });
    const ctype = TYPES[path.extname(target).toLowerCase()]
      || 'application/octet-stream';
    const hdrs = { 'x-router': 'host-router' };
    // shell_cache opt-in (profiling item 4): swr template for the
    // html shell only; sibling assets keep their own tiers.
    if (cache && (!htmlOnlyCache || ctype.startsWith('text/html')))
      hdrs['cache-control'] = cache;
    Object.assign(hdrs, extra || {});
    return sendBytes(req, 200, fs.readFileSync(target), ctype, hdrs);
  }

  async function proxyRaw(req, upstream, pathQs, body, extra = null) {
    const u = new URL(upstream);
    const headers = forwardHeaders(req, new Set(
      ['host', 'content-length', 'x-casu-tenant', 'x-casu-env']));
    headers.set('host', u.host);
    let res, ctl;
    try {
      ({ res, ctl } = await upstreamFetch(new URL(pathQs, u.origin).href,
        { method: req.method, headers, body, headerTimeoutS: 30 }));
    } catch {
      return sendBytes(req, 502, 'host-router: upstream unavailable\n', 'text/plain',
        { 'x-router': 'host-router' });
    }
    const out = copyHeaders(res, new Set(['x-router']));
    out.set('x-router', 'host-router');
    for (const [k, v] of Object.entries(extra || {})) out.set(k, v);
    const noBody = res.status === 204 || res.status === 304 || req.method === 'HEAD';
    if (noBody) await res.body?.cancel();
    return new Response(noBody ? null : streamBody(res, ctl, 30),
      { status: res.status, headers: out });
  }

  async function handleHostTenant(req, url, query, ht, body) {
    const p = url.pathname;
    const qs = url.search;
    if (ht.lazy_shell) {
      if (p === '/.deploy-token' && !query.get('env') && ht.token_file
          && fs.existsSync(ht.token_file))
        return sendBytes(req, 200, fs.readFileSync(ht.token_file), 'text/plain',
          { 'cache-control': 'no-store' });
      const slug = ht.slug || ht.tenant;
      let mode, source, cookies;
      if (ht.force_env) {
        mode = ht.force_env; source = 'host'; cookies = [];
      } else {
        let setCookie;
        [mode, source, setCookie] = resolveOverride(
          slug, query, req.headers.get('cookie'));
        if (mode == null)
          mode = await switchMode({ slug, mode_url: ht.mode_url });
        cookies = setCookie ? [setCookie] : [];
        if (ht.badge_cookie)
          cookies.push(`${ht.badge_cookie}=${mode}; Path=/; SameSite=Lax`);
        if (ht.expire_cookie)
          cookies.push(`${ht.expire_cookie}=; Max-Age=0; Path=/; SameSite=Lax`);
      }
      const fwd = url.search.replace(/^\?/, '').split('&')
        .filter(x => x && !x.startsWith('env=')).join('&');
      const route = { upstream: ht.lazy_upstream || 'http://127.0.0.1:8146',
        tenants: [ht.tenant] };
      return proxyLazy(req, url, route, '/' + ht.tenant + p, query, {
        forceEnv: mode, queryOverride: fwd, source, cookies, body,
        fallbackEnv: mode === 'preview' && !ht.force_env ? 'prod' : null,
        canonicalPreview: ht.canonical_preview
          ? (mode === 'preview' && !ht.force_env ? '1' : '0') : null,
        noStore: !!ht.no_store, timeoutS: ht.timeout_s || null,
        previewTimeoutS: ht.preview_timeout_s || null,
      });
    }
    for (const red of ht.redirects || []) {
      if (red.exact === p || (red.prefix && p.startsWith(red.prefix)))
        return sendBytes(req, red.status || 308, '', 'text/plain',
          { Location: red.to.replace('{uri}', p + qs),
            'x-router': 'host-router' });
    }
    const dq = ht.direct_query_redirect;
    if (dq && p === '/') {
      const vals = query.getAll(dq.param);
      if (vals.length === 1 && vals[0] === dq.value)
        return sendBytes(req, 302, '', 'text/plain',
          { Location: dq.to + qs, 'x-router': 'host-router' });
    }
    for (const st of ht.statics || []) {
      if ((st.exact || []).includes(p)
          || (st.prefixes || []).some(x => p.startsWith(x)))
        return serveFileRoot(req, st.root, p, st.cache || null);
    }
    for (const px of ht.proxy_prefixes || []) {
      if (p.startsWith(px.prefix))
        return proxyRaw(req, px.upstream, p + qs, body,
          px.no_store ? { 'cache-control': 'no-store' } : null);
    }
    const isFn = (ht.fn_exact || []).includes(p)
      || (ht.fn_prefixes || []).some(x => p.startsWith(x));
    if (isFn && ht.tenant) {
      const fwd = url.search.replace(/^\?/, '').split('&')
        .filter(x => x && !x.startsWith('env=')).join('&');
      const route = { upstream: ht.lazy_upstream || 'http://127.0.0.1:8147',
        tenants: [ht.tenant] };
      return proxyLazy(req, url, route, '/' + ht.tenant + p, query,
        { forceEnv: 'prod', queryOverride: fwd, body });
    }
    if (ht.shell_ssr) {
      const inner = (ht.shell_path_map || {})[p] || p;
      return proxyRaw(req, ht.shell_upstream || 'http://127.0.0.1:8008',
        '/ssr/' + ht.shell_ssr + inner + qs, body);
    }
    if (ht.shell_static_root)
      return serveFileRoot(req, ht.shell_static_root, p,
        ht.shell_cache || null, null, true);
    return sendBytes(req, 404, 'not found\n', 'text/plain',
      { 'x-router': 'host-router' });
  }

  function serveStatic(req, label, inner) {
    const dist = path.join(cfg.preview_root, label, 'dist');
    let decoded;
    try { decoded = decodeURIComponent(inner); } catch { decoded = inner; }
    const norm = path.posix.normalize('/' + decoded.replace(/^\//, ''));
    let target = path.normalize(path.join(dist, norm.replace(/^\//, '')));
    if (target !== dist && !target.startsWith(dist + path.sep))
      return sendBytes(req, 400, 'bad path\n', 'text/plain');
    const extra = { 'x-robots-tag': 'noindex, nofollow',
      'x-router': 'host-router', 'x-served-from': 'preview' };
    try {
      if (fs.statSync(target).isDirectory())
        target = path.join(target, 'index.html');
    } catch { /* below */ }
    if (fs.existsSync(target) && fs.statSync(target).isFile()) {
      const ctype = TYPES[path.extname(target).toLowerCase()]
        || 'application/octet-stream';
      extra['cache-control'] = ctype.startsWith('text/html')
        ? 'no-cache, must-revalidate' : 'no-cache';
      return sendBytes(req, 200, fs.readFileSync(target), ctype, extra);
    }
    const index = path.join(dist, 'index.html');
    if (!fs.existsSync(index)) {
      const canon = cfg.preview_labels[label];
      const body = '<!doctype html><meta name="robots" content="noindex, nofollow">'
        + `<title>${label} preview — nothing deployed yet</title>`
        + `<h1>${label} preview — nothing deployed yet</h1>`
        + (canon ? `<p>canonical: <a href="${canon}">${canon}</a></p>` : '');
      return sendBytes(req, inner === '/' ? 200 : 404, body,
        'text/html; charset=utf-8', extra);
    }
    if (!path.posix.basename(inner).includes('.')) {
      extra['cache-control'] = 'no-cache, must-revalidate';
      return sendBytes(req, 200, fs.readFileSync(index),
        'text/html; charset=utf-8', extra);
    }
    return sendBytes(req, 404, 'not found\n', 'text/plain', extra);
  }

  async function handle(req) {
    if (!METHODS.has(req.method))
      return sendBytes(req, 501, 'not implemented\n', 'text/plain');
    const url = new URL(req.url);
    const query = url.searchParams;
    const host = (req.headers.get('host') || '').split(':')[0].toLowerCase();
    const byHost = Object.fromEntries(cfg.tenants.map(t => [t.host, t]));
    // body read once, reused across fallback (python re-read
    // consumed rfile on shell fallback; get/head only, no body)
    let body = null;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const buf = Buffer.from(await req.arrayBuffer());
      body = buf.length ? buf : null;
    }
    if (url.pathname === '/.router-health')
      return sendBytes(req, 200, JSON.stringify({ ok: true,
        service: 'host-router', tenants: cfg.tenants.length,
        preview_labels: Object.keys(cfg.preview_labels).length }),
        'application/json');
    if (url.pathname === '/__modules/accounting') {
      const ip = server?.requestIP(req)?.address;
      if (!moduleHost)
        return sendBytes(req, 404, 'no module host\n', 'text/plain',
          { 'x-router': 'host-router' });
      if (!['127.0.0.1', '::1'].includes(ip))
        return sendBytes(req, 403, 'accounting is loopback-only\n',
          'text/plain', { 'x-router': 'host-router' });
      return sendBytes(req, 200,
        JSON.stringify(moduleHost.accounting(), null, 1) + '\n',
        'application/json', { 'cache-control': 'no-store' });
    }
    // enricher admin/store mounts (specs/enricher-modules.md):
    // /admin and /admin/store are their own modules, mounted
    // property-local (host declares property) and aggregated
    // (?property=<name>, infra sidebar). intercepted before
    // tenant dispatch so a host_dispatch property (paste)
    // does not swallow its own admin surface.
    if (moduleHost && (url.pathname === '/admin'
        || url.pathname.startsWith('/admin/')
        || url.pathname === '/admin/store'
        || url.pathname.startsWith('/admin/store/'))) {
      const isStore = url.pathname === '/admin/store'
        || url.pathname.startsWith('/admin/store/');
      const tenant = isStore ? 'store' : 'admin';
      // one canonical host owns callback + cookies: the api
      // face mount. property-local /admin entry (paste host,
      // infra tab links) redirects there preserving the path
      // and property, instead of minting a pending cookie on
      // a host the callback never lands on.
      if (host !== 'api.casuconsulto.click') {
        const ht0 = (cfg.host_tenants || []).find((h) => h.host === host);
        const prop = query.get('property')
          || moduleHost.moduleForHost(host) || ht0?.tenant || null;
        const q = new URLSearchParams(url.search);
        if (prop && !q.get('property')) q.set('property', prop);
        const qs = q.toString();
        return new Response(null, {
          status: req.method === 'GET' || req.method === 'HEAD' ? 303 : 308,
          headers: { location: 'https://api.casuconsulto.click/host-router'
            + url.pathname + (qs ? '?' + qs : ''),
            'cache-control': 'no-store', 'x-router': 'host-router' } });
      }
      if (moduleHost.canServe(tenant)) {
        const ht = (cfg.host_tenants || []).find((h) => h.host === host);
        const property = query.get('property')
          || moduleHost.moduleForHost(host)
          || ht?.tenant || null;
        const hdrs = {};
        for (const [k, v] of req.headers.entries())
          hdrs[k.toLowerCase()] = v;
        delete hdrs['x-casu-tenant']; delete hdrs['x-casu-env'];
        delete hdrs['x-casu-property'];
        const res = await moduleHost.dispatch(tenant, 'prod', {
          method: req.method, path: '/' + tenant + url.pathname,
          search: url.search, headers: hdrs, body,
          modules_dir: cfg._modulesDir || null, property,
          client_ip: server?.requestIP(req)?.address || null });
        if (res) {
          const out = new Headers(res.headers);
          out.set('x-router', 'host-router');
          out.set('x-module-host', moduleHost.isolationOf(tenant));
          out.set('cache-control', 'no-store');
          const noBody = res.status === 204 || res.status === 304
            || req.method === 'HEAD';
          if (noBody) await res.body?.cancel();
          return new Response(noBody ? null : res.body,
            { status: res.status, headers: out });
        }
      }
    }
    for (const route of cfg.lazy_routes || []) {
      const prefix = route.prefix;
      if (url.pathname === prefix || url.pathname.startsWith(prefix + '/'))
        return proxyLazy(req, url, route,
          url.pathname.slice(prefix.length) || '/', query, { body });
    }
    for (const ht of cfg.host_tenants || [])
      if (ht.host === host) return handleHostTenant(req, url, query, ht, body);
    // slice 6 enumeration dispatch: a module declaring this host
    // in its manifest serves it (paste), prod env forced, path
    // prefixed with the tenant segment module dispatch expects.
    // hosts with a host_tenant/shell entry above keep their shape.
    if (moduleHost) {
      const modName = moduleHost.moduleForHost(host);
      if (modName && !(cfg.tenants || []).some((t) => t.host === host)) {
        const route = { upstream: 'http://127.0.0.1:8146',
          tenants: [modName] };
        return proxyLazy(req, url, route, '/' + modName + url.pathname,
          query, { forceEnv: 'prod', queryOverride:
            url.search.replace(/^\?/, ''), body, source: 'host' });
      }
    }
    const tenant = byHost[host];
    if (url.pathname === '/.deploy-token' && !tenant && cfg.token_file
        && fs.existsSync(cfg.token_file))
      return sendBytes(req, 200, fs.readFileSync(cfg.token_file), 'text/plain',
        { 'cache-control': 'no-store' });
    if (tenant && tenant.kind === 'shell') {
      if (url.pathname === '/.deploy-token' && tenant.token_file
          && !query.get('env') && fs.existsSync(tenant.token_file))
        return sendBytes(req, 200, fs.readFileSync(tenant.token_file),
          'text/plain', { 'cache-control': 'no-store' });
      let [mode, source, setCookie] = resolveOverride(
        tenant.slug, query, req.headers.get('cookie'));
      mode = mode || await switchMode(tenant);
      const cookies = setCookie ? [setCookie] : [];
      if (tenant.badge_cookie)
        cookies.push(`${tenant.badge_cookie}=${mode}; Path=/; SameSite=Lax`);
      if (tenant.expire_cookie)
        cookies.push(`${tenant.expire_cookie}=; Max-Age=0; Path=/; SameSite=Lax`);
      const served = (tenant.always_prod_prefixes || [])
        .some(p => url.pathname.startsWith(p)) ? 'prod' : mode;
      return proxy(req, url, tenant,
        served === 'preview' ? tenant.preview : tenant.prod,
        served, source, cookies, body);
    }
    if (tenant && tenant.kind === 'proxy')
      return proxy(req, url, tenant, tenant.upstream, 'preview', 'host',
        [], body);
    let label = null, inner = url.pathname;
    if (host.endsWith('.preview.casuconsulto.click')) {
      const l = host.slice(0, -'.preview.casuconsulto.click'.length);
      if (l in cfg.preview_labels && !l.includes('.')) label = l;
    } else if (host === 'preview.casuconsulto.click') {
      const parts = url.pathname.split('/');
      if (parts.length > 1 && parts[1] in cfg.preview_labels) {
        label = parts[1];
        inner = '/' + parts.slice(2).join('/');
      }
    }
    if (label) return serveStatic(req, label, inner);
    return sendBytes(req, 404, 'not found\n', 'text/plain',
      { 'x-router': 'host-router' });
  }

  server = Bun.serve({
    hostname: '127.0.0.1', port,
    // long-lived streams (radio) outlive any idle cap; inactivity
    // bounds are ours, per tenant, above
    idleTimeout: 0,
    fetch: handle,
    error: () => new Response('host-router: internal error\n',
      { status: 500, headers: { 'x-router': 'host-router' } }),
  });
  if (moduleHost) {
    const startedAt = Date.now();
    setInterval(() => {
      moduleHost.evictIdle();
      // watchdog/recycle (slice 6): rss/uptime bound, idle only;
      // systemd Restart=always is the supervisor, caddy serves
      // statics during the restart. ROUTER_RECYCLE_RSS_MB=0 /
      // ROUTER_RECYCLE_UPTIME_S=0 disable a bound.
      const why = recycleDecision({
        rssMb: process.memoryUsage().rss / 1048576,
        rssLimitMb: Number(process.env.ROUTER_RECYCLE_RSS_MB ?? 160),
        uptimeS: (Date.now() - startedAt) / 1000,
        uptimeLimitS: Number(process.env.ROUTER_RECYCLE_UPTIME_S ?? 86400),
        inFlight: moduleHost.inFlight() });
      if (why) {
        console.log(`host-router recycle: ${why}`);
        server.stop(true);
        process.exit(0);
      }
    }, 5000).unref();
  }
  return server;
}

if (import.meta.main) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const configPath = process.env.ROUTER_CONFIG
    || path.join(here, 'router.json');
  const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  const port = Number(process.env.ROUTER_PORT || 8145);
  let moduleHost = null;
  if (process.env.ROUTER_MODULES === '1' || cfg.modules_enabled) {
    const dir = process.env.ROUTER_MODULES_DIR
      || cfg.modules_dir || path.join(here, 'modules');
    cfg._modulesDir = dir;
    const manifests = await enumerateModules(dir);
    // central logging producer tokens (spec central-logging
    // slice 3): token map file outside git, mode 600 on box;
    // absent/unreadable = local-only, never blocks boot. values
    // never logged, count only.
    let logsTokens = {};
    const tokensFile = process.env.CASU_LOGS_TOKENS_FILE
      || path.join(here, '..', 'logs-tokens.json');
    try {
      const parsed = JSON.parse(fs.readFileSync(tokensFile, 'utf8'));
      logsTokens = parsed.tokens || parsed || {};
    } catch { /* local-only logging */ }
    moduleHost = new ModuleHost(manifests, {
      hot_cap_mb: Number(process.env.ROUTER_MODULES_HOT_CAP_MB || 122),
      idle_ttl_s: Number(process.env.ROUTER_MODULES_IDLE_TTL_S || 720),
      logs_tokens: logsTokens,
      logs_url: process.env.CASU_LOGS_URL || undefined });
    console.log(`logs: producer tokens for ${
      Object.keys(logsTokens).length} properties`);
    console.log(`modules: ${manifests.map(m =>
      `${m.name}:${m.isolation}`).join(',')}`);
  }
  createRouter(cfg, port, moduleHost);
  console.log(`host-router :${port} tenants=${cfg.tenants.length}`);
}
