// blog-web native bun module (one-process bun estate
// slice 4): port of blog/web/app.py + render.py. ssr front
// door; data fetched from the blog api per request (both
// envs read the prod api), drafts via key link only, pill
// when previewing. config from ctx.vars: BLOG_API_BASE,
// BLOG_WEB_ENV, BLOG_TOKEN_FILE, BLOG_WRITE_TOKEN,
// BLOG_WEB_ROOT (tenant code tree: assets + boot snippet).
// routes arrive stripped of /blog-web (lazy_shell hosts map
// canonical paths onto it in the router).
import fs from 'node:fs';
import path from 'node:path';
import { pyJson } from '../_shared/http.js';
import { makeRenderer } from './render.js';

const CONTENT_TYPES = { '.css': 'text/css', '.js': 'text/javascript',
  '.woff2': 'font/woff2', '.png': 'image/png',
  '.svg': 'image/svg+xml', '.ico': 'image/x-icon',
  '.json': 'application/json', '.txt': 'text/plain',
  '.webmanifest': 'application/manifest+json' };
const PILL = '<a href="?env=clear" style="position:fixed;'
  + 'right:calc(12px + env(safe-area-inset-right));'
  + 'bottom:calc(12px + env(safe-area-inset-bottom));z-index:9999;'
  + 'background:#ff00c8;color:#fff;padding:6px 12px;'
  + 'border-radius:999px;font:12px/1.4 monospace;'
  + 'text-decoration:none;box-shadow:0 2px 10px rgba(0,0,0,.45)">'
  + '(under development)</a>';

const bootCache = new Map();
function bootSnippet(root) {
  const p = path.join(root, 'boot-snippet.html');
  try {
    const st = fs.statSync(p);
    const stamp = `${st.mtimeMs}:${st.size}`;
    const hit = bootCache.get(p);
    if (hit && hit.stamp === stamp) return hit.text;
    const text = fs.readFileSync(p, 'utf8');
    bootCache.set(p, { stamp, text });
    return text;
  } catch { return ''; }
}

class ApiHttpError extends Error {
  constructor(code) { super(`api http ${code}`); this.code = code; }
}

export default async function handler(req, ctx) {
  const vars = ctx.vars;
  const apiBase = vars.BLOG_API_BASE
    || 'https://api.casuconsulto.click/blog';
  const webEnv = vars.BLOG_WEB_ENV || 'preview';
  const root = vars.BLOG_WEB_ROOT || '';
  const render = makeRenderer(bootSnippet(root));
  const url = new URL(req.url);
  const pathName = url.pathname;
  const query = url.searchParams;
  const previewing = webEnv === 'preview'
    || req.headers.get('x-canonical-preview') === '1';

  const send = (code, body, ctype = 'text/html; charset=utf-8',
                cache = false) => {
    const headers = { 'content-type': ctype,
      'cache-control': typeof cache === 'string' ? cache
        : cache ? 'public, max-age=60, must-revalidate' : 'no-store' };
    if (webEnv === 'preview'
        && req.headers.get('x-canonical-preview') !== '1')
      headers['x-robots-tag'] = 'noindex';
    return new Response(req.method === 'HEAD' ? null : body,
      { status: code, headers });
  };
  const page = (code, htmlText) => send(code,
    previewing ? htmlText.replace('</body>', PILL + '</body>')
      : htmlText);

  // one retry chain on transient api failure (sibling tenant
  // admission 503s); per-request read, not a cache.
  const apiFetch = async (apiPath, accept = 'application/json') => {
    let last = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt)
        await new Promise((r) => setTimeout(r, 400 * attempt));
      const headers = { accept };
      if (vars.BLOG_WRITE_TOKEN)
        headers.authorization = `Bearer ${vars.BLOG_WRITE_TOKEN}`;
      try {
        const resp = await fetch(apiBase + apiPath, {
          headers, signal: AbortSignal.timeout(8000) });
        if (resp.status >= 400) {
          await resp.body?.cancel();
          if (![502, 503, 504].includes(resp.status))
            throw new ApiHttpError(resp.status);
          last = new ApiHttpError(resp.status);
          continue;
        }
        return Buffer.from(await resp.arrayBuffer());
      } catch (e) {
        if (e instanceof ApiHttpError
            && ![502, 503, 504].includes(e.code)) throw e;
        last = e;
      }
    }
    throw last;
  };
  const apiGet = async (apiPath) =>
    JSON.parse((await apiFetch(apiPath)).toString('utf8'));

  if (req.method !== 'GET' && req.method !== 'HEAD')
    return send(501, 'not implemented\n', 'text/plain; charset=utf-8');

  try {
    if (pathName === '/' || pathName === '/index.html') {
      const posts = (await apiGet('/posts.json')).posts;
      return page(200, render.renderIndex(posts));
    }
    if (pathName === '/health')
      return send(200, pyJson({ ok: true, service: 'blog-web',
        env: webEnv }), 'application/json');
    if (pathName === '/.deploy-token') {
      try {
        return send(200,
          fs.readFileSync(vars.BLOG_TOKEN_FILE, 'utf8'), 'text/plain');
      } catch {
        return send(404, 'no token', 'text/plain');
      }
    }
    if (['/tacitus', '/tacitus/', '/autosummaries',
         '/autosummaries/'].includes(pathName)) {
      const posts = (await apiGet('/posts.json')).posts;
      return page(200, render.renderAutosummaries(posts));
    }
    if (pathName === '/oz' || pathName === '/oz/') {
      const posts = (await apiGet('/posts.json')).posts;
      return page(200, render.renderOz(posts));
    }
    if (['/feed.xml', '/atom.xml', '/feed-all.xml',
         '/atom-all.xml'].includes(pathName)) {
      return send(200, await apiFetch(pathName, '*/*'),
        pathName.endsWith('feed.xml')
          || pathName.endsWith('feed-all.xml')
          ? 'application/rss+xml; charset=utf-8'
          : 'application/atom+xml; charset=utf-8');
    }
    let m = pathName.match(/^\/publications\/([a-z0-9-]+)\/feed\.xml$/);
    if (m)
      return send(200,
        await apiFetch(`/publications/${m[1]}/feed.xml`, '*/*'),
        'application/rss+xml; charset=utf-8');
    m = pathName.match(/^\/publications\/([a-z0-9-]+)\/?$/);
    if (m) {
      const info = (await apiGet(`/publications/${m[1]}.json`))
        .publication;
      return page(200, render.renderPublication(info, info.parts));
    }
    m = pathName.match(/^\/posts\/([a-z0-9-]+)\/?$/);
    if (m) {
      const post = (await apiGet(`/posts/${m[1]}.json`)).post;
      let comments = [];
      try {
        comments = (await apiGet(`/posts/${m[1]}/comments.json`))
          .comments;
      } catch { comments = []; }
      return page(200, render.renderPost(post, {
        comments, commentState: query.get('comment') }));
    }
    m = pathName.match(/^\/drafts\/([a-z0-9-]+)\/?$/);
    if (m) {
      const key = encodeURIComponent(query.get('key') || '');
      const post = (await apiGet(`/posts/${m[1]}.json?key=${key}`)).post;
      return page(200, render.renderPost(post,
        { draft: post.status !== 'published' }));
    }
    if (pathName.startsWith('/assets/')) {
      const rel = decodeURIComponent(pathName.slice('/assets/'.length));
      const assetsDir = path.join(root, 'assets');
      const full = path.normalize(path.join(assetsDir, rel));
      if (!full.startsWith(assetsDir)
          || !fs.existsSync(full) || !fs.statSync(full).isFile())
        return send(404, 'not found', 'text/plain');
      const ext = path.extname(full);
      const cache = ext === '.woff2'
        ? 'public, max-age=86400, stale-while-revalidate=604800'
        : true;
      return send(200, fs.readFileSync(full),
        CONTENT_TYPES[ext] || 'application/octet-stream', cache);
    }
    return page(404, render.page('not found · blog',
      "<h1>not found</h1><p>that page isn't here. "
      + '<a href="/">the blog is</a>.</p>'));
  } catch (e) {
    if (e instanceof ApiHttpError && e.code === 404)
      return page(404, render.page('not found · blog',
        '<h1>not found</h1><p>no such post (or it\'s '
        + 'still a draft behind the gate). '
        + '<a href="/">the blog is here</a>.</p>'));
    if (e instanceof ApiHttpError)
      return page(502, render.page('blog api unreachable',
        '<h1>the data store is unreachable</h1><p>the api '
        + 'answered with an error. the static fallback exists '
        + 'locally for exactly this.</p>'));
    return page(502, render.page('blog api unreachable',
      '<h1>the data store is unreachable</h1><p>try '
      + 'again shortly.</p>'));
  }
}
