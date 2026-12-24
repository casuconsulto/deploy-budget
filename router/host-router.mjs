// host-router (one-box wave 1): one process folding canonical-shell x3
// (blog/aohell/tunes switch proxy), preview-host (static preview trees),
// ssr-host static/proxy path. routing table is config json generated
// from registry (router/generate-config.mjs), never hand-edited on box.
// semantics preserved from canonical-shell.mjs + preview_host.py:
// query>cookie>switch, x-served-from/x-env-source, x-canonical-preview
// overridden, badge cookie/inject, noindex on preview, deploy-token.
import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { resolveOverride, injectBadge } from '../shell/canonical-shell.mjs';

const CONFIG_PATH = process.env.ROUTER_CONFIG || new URL('./router.json', import.meta.url).pathname;
const PORT = Number(process.env.ROUTER_PORT || 8145);
export function loadConfig(p = CONFIG_PATH) { return JSON.parse(fs.readFileSync(p, 'utf8')); }

const TYPES = { '.js':'text/javascript; charset=utf-8','.mjs':'text/javascript; charset=utf-8','.css':'text/css; charset=utf-8','.json':'application/json; charset=utf-8','.svg':'image/svg+xml; charset=utf-8','.woff2':'font/woff2','.webmanifest':'application/manifest+json','.md':'text/plain; charset=utf-8','.txt':'text/plain; charset=utf-8','.html':'text/html; charset=utf-8','.png':'image/png','.jpg':'image/jpeg','.webp':'image/webp','.ico':'image/x-icon' };

async function switchMode(tenant) {
  const url = tenant.mode_url || `https://api.casuconsulto.click/budget/switch/${tenant.slug}/mode`;
  try { const m = await new Promise((resolve,reject)=>{ const u=new URL(url);
    const q=(u.protocol==='https:'?https:http).get(u,{timeout:2500},r=>{let b='';r.on('data',c=>b+=c);r.on('end',()=>{try{resolve(JSON.parse(b).mode)}catch{resolve(null)}});});
    q.on('timeout',()=>q.destroy(new Error('timeout'))); q.on('error',reject); });
    if (m==='preview'||m==='prod') return m; } catch {}
  return 'prod';
}

function proxy(req, res, tenant, upstream, mode, source, setCookies, isFallback=false) {
  const headers = { ...req.headers };
  delete headers['x-canonical-preview'];
  headers['x-canonical-preview'] = mode === 'preview' ? '1' : '0';
  headers['x-forwarded-host'] = req.headers.host || '';
  headers.host = upstream.host;
  const canFallback = tenant.kind==='shell' && mode==='preview' && !isFallback && (req.method==='GET'||req.method==='HEAD');
  let settled = false;
  const failOpen = () => { if (settled || res.headersSent) return false; settled = true; req.resume();
    proxy(req, res, tenant, new URL(tenant.prod), 'prod', source, setCookies, true); return true; };
  const up = http.request({ hostname: upstream.hostname, port: upstream.port, path: req.url, method: req.method, headers }, (upRes) => {
    if (canFallback && upRes.statusCode >= 500) { upRes.destroy(); failOpen(); return; }
    settled = true;
    const out = { ...upRes.headers };
    if (mode === 'preview') delete out['x-robots-tag'];
    out['x-served-from'] = isFallback ? 'prod-fallback' : mode;
    out['x-env-source'] = source;
    out['x-router'] = 'host-router';
    if (tenant.no_store) out['cache-control'] = 'no-store';
    const cookies = [...(out['set-cookie'] || []), ...setCookies];
    if (cookies.length) out['set-cookie'] = cookies;
    const inject = tenant.badge_inject && mode==='preview' && (out['content-type']||'').includes('text/html') && req.method!=='HEAD';
    if (!inject) { res.writeHead(upRes.statusCode, out); upRes.pipe(res); return; }
    const chunks=[]; upRes.on('data',c=>chunks.push(c)); upRes.on('end',()=>{
      const body = injectBadge(Buffer.concat(chunks).toString('utf8'));
      delete out['content-length']; delete out['content-encoding'];
      res.writeHead(upRes.statusCode, out); res.end(body); });
  });
  const timeout = tenant.preview_timeout_ms ?? 10000;
  if (canFallback && timeout > 0) up.setTimeout(timeout, () => { if (settled) return; up.destroy();
    if (!failOpen() && !res.headersSent) { res.writeHead(502,{'content-type':'text/plain','x-served-from':mode,'x-env-source':source}); res.end('host-router: upstream timeout\n'); } });
  up.on('error', () => { if (canFallback && failOpen()) return;
    if (settled) { if (res.headersSent) res.end(); return; }
    if (!res.headersSent) res.writeHead(502,{'content-type':'text/plain','x-served-from':mode,'x-env-source':source});
    res.end('host-router: upstream unavailable\n'); });
  req.pipe(up);
}

function serveStatic(req, res, cfg, label, inner) {
  const dist = path.join(cfg.preview_root, label, 'dist');
  const norm = path.posix.normalize('/' + decodeURIComponent(inner).replace(/^\/+/,''));
  let target = path.join(dist, norm);
  if (target !== dist && !target.startsWith(dist + path.sep)) { res.writeHead(400); return res.end('bad path\n'); }
  const send = (status, body, ctype) => { res.writeHead(status, {'content-type':ctype,'content-length':body.length,'x-robots-tag':'noindex, nofollow','cache-control': ctype.startsWith('text/html')?'no-cache, must-revalidate':'no-cache','x-router':'host-router','x-served-from':'preview'});
    res.end(req.method==='HEAD' ? '' : body); };
  try { if (fs.statSync(target).isDirectory()) target = path.join(target,'index.html'); } catch {}
  if (fs.existsSync(target) && fs.statSync(target).isFile())
    return send(200, fs.readFileSync(target), TYPES[path.extname(target).toLowerCase()] || 'application/octet-stream');
  const index = path.join(dist,'index.html');
  if (!fs.existsSync(index)) {
    const canonical = cfg.preview_labels[label];
    const body = Buffer.from(`<!doctype html><meta name="robots" content="noindex, nofollow"><title>${label} preview — nothing deployed yet</title><h1>${label} preview — nothing deployed yet</h1>${canonical?`<p>canonical: <a href="${canonical}">${canonical}</a></p>`:''}`);
    return send(inner==='/'?200:404, body, 'text/html; charset=utf-8');
  }
  if (!path.posix.basename(inner).includes('.')) return send(200, fs.readFileSync(index), 'text/html; charset=utf-8');
  return send(404, Buffer.from('not found\n'), 'text/plain');
}

export function createRouter(cfg) {
  const byHost = new Map(cfg.tenants.map(t => [t.host, t]));
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://router');
      const host = (req.headers.host||'').split(':')[0].toLowerCase();
      if (url.pathname === '/.router-health') { res.writeHead(200,{'content-type':'application/json'}); return res.end(JSON.stringify({ok:true,service:'host-router',tenants:cfg.tenants.length,preview_labels:Object.keys(cfg.preview_labels).length})); }
      if (url.pathname === '/.deploy-token' && cfg.token_file && fs.existsSync(cfg.token_file) && !byHost.has(host)) {
        res.writeHead(200,{'content-type':'text/plain','cache-control':'no-store'}); return res.end(req.method==='HEAD'?'':fs.readFileSync(cfg.token_file,'utf8')); }
      const tenant = byHost.get(host);
      if (tenant?.kind === 'shell') {
        if (url.pathname === '/.deploy-token' && tenant.token_file && !url.searchParams.get('env') && fs.existsSync(tenant.token_file)) {
          res.writeHead(200,{'content-type':'text/plain','cache-control':'no-store'}); return res.end(req.method==='HEAD'?'':fs.readFileSync(tenant.token_file,'utf8')); }
        const o = resolveOverride(tenant.slug, url.searchParams, req.headers.cookie);
        const mode = o.mode || await switchMode(tenant);
        const setCookies = [];
        if (o.setCookie) setCookies.push(o.setCookie);
        if (tenant.badge_cookie) setCookies.push(`${tenant.badge_cookie}=${mode}; Path=/; SameSite=Lax`);
        if (tenant.expire_cookie) setCookies.push(`${tenant.expire_cookie}=; Max-Age=0; Path=/; SameSite=Lax`);
        const alwaysProd = (tenant.always_prod_prefixes||[]).some(p=>url.pathname.startsWith(p));
        const served = alwaysProd ? 'prod' : mode;
        return proxy(req, res, tenant, new URL(served==='preview'?tenant.preview:tenant.prod), served, o.source, setCookies);
      }
      if (tenant?.kind === 'proxy') return proxy(req, res, tenant, new URL(tenant.upstream), 'preview', 'host', []);
      // preview static: <label>.preview... or preview.../<label>/...
      let label = null, inner = url.pathname;
      if (host.endsWith('.preview.casuconsulto.click')) { const l = host.slice(0,-'.preview.casuconsulto.click'.length); if (l in cfg.preview_labels && !l.includes('.')) label = l; }
      else if (host === 'preview.casuconsulto.click') { const parts = url.pathname.split('/'); if (parts[1] in cfg.preview_labels) { label = parts[1]; inner = '/' + parts.slice(2).join('/'); } }
      if (label) return serveStatic(req, res, cfg, label, inner);
      res.writeHead(404, {'content-type':'text/plain','x-router':'host-router'}); res.end('not found\n');
    } catch (e) { console.error('router error', e); if (!res.headersSent) res.writeHead(500); res.end('host-router error\n'); }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const cfg = loadConfig();
  createRouter(cfg).listen(PORT, '127.0.0.1', () => console.log(`host-router :${PORT} tenants=${cfg.tenants.length}`));
}
