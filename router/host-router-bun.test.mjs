// bun host-router parity tests: port of host-router.test.mjs
// (shell/preview/ssr) + tenant-hosts/test_router_lazy.py (lazy
// dispatch, canonical host tenants, lazy_shell, streaming),
// plus header-timeout fallback and body-inactivity abort.
// run: bun test router/host-router-bun.test.mjs
import { test, expect, beforeAll, afterAll } from 'bun:test';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRouter } from './host-router-bun.mjs';

const seen = [];
let upstream, upPort, router, port, statics, previewRoot;

function listen(s) {
  return new Promise(r => s.listen(0, '127.0.0.1', () => r(s.address().port)));
}
function req(p, { host = '127.0.0.1', method = 'GET', headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const q = http.request({ hostname: '127.0.0.1', port, path: p, method,
      headers: { host, ...headers } }, s => {
      const chunks = [];
      s.on('data', c => chunks.push(c));
      s.on('end', () => resolve({ status: s.statusCode, headers: s.headers,
        rawHeaders: s.rawHeaders, body: Buffer.concat(chunks).toString() }));
      s.on('error', reject);
    });
    q.on('error', reject);
    if (body) q.write(body);
    q.end();
  });
}
const cookiesOf = r => r.rawHeaders.filter((_, i) => i % 2 === 0
  && r.rawHeaders[i].toLowerCase() === 'set-cookie')
  .map((_, j) => r.rawHeaders[r.rawHeaders.findIndex(
    (h, i) => i % 2 === 0 && h.toLowerCase() === 'set-cookie'
      && r.rawHeaders.slice(0, i).filter((x, k) => k % 2 === 0
        && x.toLowerCase() === 'set-cookie').length === j) + 1]);

beforeAll(async () => {
  upstream = http.createServer((q, s) => {
    seen.push([q.url, q.headers]);
    if (q.url.startsWith('/switch-mode')) {
      s.writeHead(200, { 'content-type': 'application/json' });
      return s.end(JSON.stringify({ mode: 'preview' }));
    }
    if ((q.url.startsWith('/ransom/fail500') || q.url.startsWith('/aohell/fail500'))
        && q.headers['x-casu-env'] === 'preview') {
      s.writeHead(503, { 'content-type': 'text/plain' });
      return s.end('boom');
    }
    if (q.url.startsWith('/aohell/slowheaders')
        && q.headers['x-casu-env'] === 'preview') {
      return setTimeout(() => { s.writeHead(200); s.end('slow'); }, 600);
    }
    if (q.url.startsWith('/aohell/stream')) {
      s.writeHead(200, { 'content-type': 'text/html', 'x-aohell-canon': 'miss' });
      s.write('first-');
      return setTimeout(() => s.end('second'), 350);
    }
    if (q.url.startsWith('/player/radio.mp3')) {
      s.writeHead(200, { 'content-type': 'audio/mpeg' });
      s.write('frame1;');
      return setTimeout(() => s.end('frame2;'), 200);
    }
    if (q.url.startsWith('/digest/echo')) {
      let b = '';
      q.on('data', c => b += c);
      return q.on('end', () => {
        s.writeHead(200, { 'content-type': 'text/plain' });
        s.end('echo:' + b);
      });
    }
    const hdrs = { 'content-type': 'application/json' };
    if (q.url.startsWith('/blog-web')) {
      hdrs['x-robots-tag'] = 'noindex';
      hdrs['cache-control'] = 'public, max-age=60';
    }
    s.writeHead(200, hdrs);
    s.end(JSON.stringify({ ok: true }));
  });
  upPort = await listen(upstream);
  const up = `http://127.0.0.1:${upPort}`;

  statics = fs.mkdtempSync(path.join(os.tmpdir(), 'router-statics-'));
  fs.mkdirSync(path.join(statics, 'assets'));
  fs.writeFileSync(path.join(statics, 'assets/x.css'), 'body{}');
  fs.writeFileSync(path.join(statics, 'index.html'), '<title>shell</title>');
  fs.writeFileSync(path.join(statics, '.deploy-token'), 'token=blog-shell-test\n');

  previewRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'router-preview-'));
  fs.mkdirSync(path.join(previewRoot, 'rng/dist'), { recursive: true });
  fs.writeFileSync(path.join(previewRoot, 'rng/dist/index.html'), '<h1>rng</h1>');

  const prod = http.createServer((q, s) => {
    s.writeHead(200, { 'x-robots-tag': 'noindex' });
    s.end('prod ' + q.headers['x-canonical-preview']);
  });
  const prev = http.createServer((q, s) => {
    s.writeHead(200, { 'content-type': 'text/html', 'x-robots-tag': 'noindex' });
    s.end('<body>prev</body>');
  });
  const [pp, pv] = await Promise.all([listen(prod), listen(prev)]);
  globalThis.__shellServers = [prod, prev];

  const cfg = {
    preview_root: previewRoot, token_file: '',
    preview_labels: { rng: 'https://rng.casuconsulto.click/',
      empty: 'https://empty.casuconsulto.click/' },
    tenants: [
      { kind: 'shell', host: 'tunes.casuconsulto.click', slug: 'tunes',
        prod: `http://127.0.0.1:${pp}`, preview: `http://127.0.0.1:${pv}`,
        badge_inject: true, always_prod_prefixes: ['/api/player/'],
        mode_url: 'http://127.0.0.1:9/mode' },
      { kind: 'proxy', host: 'suno-explorer.preview.casuconsulto.click',
        upstream: up }],
    lazy_routes: [
      { prefix: '/lazy-py', upstream: up,
        tenants: ['agenda', 'digest', 'aohell'],
        timeouts: { aohell: 240 }, strip_env_query: ['aohell'] },
      { prefix: '/lazy-node', upstream: up, tenants: ['player'],
        streaming_paths: ['/player/radio.mp3'] }],
    host_tenants: [
      { host: 'rng.example', tenant: 'rng', lazy_upstream: up,
        fn_prefixes: ['/api/', '/s/'], shell_ssr: 'rng', shell_upstream: up,
        direct_query_redirect: { param: 'direct', value: '1', to: '/api/direct' } },
      { host: 'daily.example', tenant: 'daily', lazy_upstream: up,
        fn_prefixes: ['/cad-pems/'], fn_exact: ['/', '/cad-pems'],
        shell_static_root: statics },
      { host: 'ransom.example', tenant: 'ransom', lazy_shell: true,
        lazy_upstream: up, mode_url: up + '/switch-mode' },
      { host: 'ransom.preview.example', tenant: 'ransom', lazy_shell: true,
        force_env: 'preview', lazy_upstream: up },
      { host: 'blog.example', tenant: 'blog-web', slug: 'blog',
        lazy_shell: true, canonical_preview: true, no_store: true,
        expire_cookie: 'blog-env-mode',
        token_file: path.join(statics, '.deploy-token'),
        mode_url: up + '/switch-mode', lazy_upstream: up },
      { host: 'blog.preview.example', tenant: 'blog-web', slug: 'blog',
        lazy_shell: true, force_env: 'preview', canonical_preview: true,
        lazy_upstream: up },
      { host: 'aohell.example', tenant: 'aohell', slug: 'aohell',
        lazy_shell: true, canonical_preview: true, no_store: true,
        badge_cookie: 'aohell-env-mode', timeout_s: 240,
        preview_timeout_s: 0.25, mode_url: up + '/switch-mode',
        lazy_upstream: up },
      { host: 'dash.example', tenant: 'dashboard', lazy_upstream: up,
        fn_prefixes: ['/api/'], shell_ssr: 'dashboard', shell_upstream: up,
        statics: [{ prefixes: ['/assets/'], root: statics }] }],
  };
  router = createRouter(cfg, 0);
  port = router.port;
});

afterAll(() => {
  router.stop(true);
  upstream.close();
  for (const s of globalThis.__shellServers) s.close();
});

test('health + 404', async () => {
  let r = await req('/.router-health', { host: 'x' });
  expect(r.status).toBe(200);
  expect(JSON.parse(r.body).service).toBe('host-router');
  r = await req('/', { host: 'nope.casuconsulto.click' });
  expect(r.status).toBe(404);
});

test('shell switch/cookie/badge/always-prod', async () => {
  let r = await req('/?env=preview', { host: 'tunes.casuconsulto.click' });
  expect(r.headers['x-served-from']).toBe('preview');
  expect(r.body).toContain('casu-preview-badge');
  expect(r.headers['x-robots-tag']).toBeUndefined();
  r = await req('/api/player/x?env=preview', { host: 'tunes.casuconsulto.click' });
  expect(r.headers['x-served-from']).toBe('prod');
  expect(r.body).toContain('prod 0');
  r = await req('/', { host: 'tunes.casuconsulto.click',
    headers: { cookie: 'casu-env-tunes=preview' } });
  expect(r.headers['x-env-source']).toBe('cookie');
});

test('preview static trees + empty label + proxy tenant', async () => {
  let r = await req('/deep/route', { host: 'rng.preview.casuconsulto.click' });
  expect(r.body).toContain('rng');
  expect(r.headers['x-robots-tag']).toBe('noindex, nofollow');
  r = await req('/rng/', { host: 'preview.casuconsulto.click' });
  expect(r.body).toContain('rng');
  r = await req('/', { host: 'empty.preview.casuconsulto.click' });
  expect(r.body).toContain('nothing deployed yet');
  r = await req('/anything', { host: 'suno-explorer.preview.casuconsulto.click' });
  expect(r.status).toBe(200);
  expect(r.headers['x-served-from']).toBe('preview');
});

test('lazy env asserted, client spoof stripped, post body forwarded', async () => {
  seen.length = 0;
  let r = await req('/lazy-py/digest/health',
    { headers: { 'x-casu-env': 'preview', 'x-casu-tenant': 'agenda' } });
  expect(r.status).toBe(200);
  expect(seen.at(-1)[0]).toBe('/digest/health');
  expect(seen.at(-1)[1]['x-casu-env']).toBe('prod');
  expect(seen.at(-1)[1]['x-casu-tenant']).toBe('digest');
  expect(r.headers['x-served-from']).toBe('prod');
  r = await req('/lazy-py/digest/health?env=preview');
  expect(seen.at(-1)[1]['x-casu-env']).toBe('preview');
  expect(r.headers['x-env-source']).toBe('query');
  r = await req('/lazy-py/digest/echo', { method: 'POST', body: 'hello' });
  expect(r.body).toBe('echo:hello');
});

test('unknown env/tenant/accounting refused, deploy-token segment allowed', async () => {
  expect((await req('/lazy-py/digest/health?env=staging')).status).toBe(400);
  expect((await req('/lazy-py/nope/health')).status).toBe(404);
  expect((await req('/lazy-py/__lazy/accounting')).status).toBe(403);
  expect((await req('/lazy-py/.deploy-token')).status).toBe(200);
});

test('host fn prod forced, env stripped; ssr shell; direct redirect', async () => {
  seen.length = 0;
  let r = await req('/api/generate?seed=42&env=preview',
    { host: 'rng.example', headers: { 'x-casu-env': 'preview' } });
  expect(r.status).toBe(200);
  expect(seen.at(-1)[0]).toBe('/rng/api/generate?seed=42');
  expect(seen.at(-1)[1]['x-casu-tenant']).toBe('rng');
  expect(seen.at(-1)[1]['x-casu-env']).toBe('prod');
  expect(r.headers['x-env-source']).toBe('host');
  r = await req('/page?x=1', { host: 'rng.example' });
  expect(seen.at(-1)[0]).toBe('/ssr/rng/page?x=1');
  r = await req('/?direct=1', { host: 'rng.example' });
  expect(r.status).toBe(302);
  expect(r.headers.location).toBe('/api/direct?direct=1');
});

test('daily root fn, static else, traversal refused', async () => {
  seen.length = 0;
  let r = await req('/', { host: 'daily.example' });
  expect(r.status).toBe(200);
  expect(seen.at(-1)[0]).toBe('/daily/');
  r = await req('/index.html', { host: 'daily.example' });
  expect(r.body).toContain('shell');
  expect((await req('/nope.png', { host: 'daily.example' })).status).toBe(404);
  expect((await req('/%2e%2e/etc/passwd', { host: 'daily.example' })).status)
    .toBeGreaterThanOrEqual(400);
});

test('lazy streaming passthrough progressive', async () => {
  seen.length = 0;
  const t0 = Date.now();
  const firstChunkAt = await new Promise((resolve, reject) => {
    const q = http.request({ hostname: '127.0.0.1', port,
      path: '/lazy-node/player/radio.mp3' }, s => {
      expect(s.statusCode).toBe(200);
      expect(s.headers['content-type']).toBe('audio/mpeg');
      expect(s.headers['x-router']).toBe('host-router');
      let first = null, all = '';
      s.on('data', c => { if (first === null) first = Date.now() - t0; all += c; });
      s.on('end', () => resolve({ first, all }));
    });
    q.on('error', reject);
    q.end();
  });
  expect(firstChunkAt.first).toBeLessThan(150);
  expect(firstChunkAt.all).toBe('frame1;frame2;');
  expect(seen.at(-1)[1]['x-casu-tenant']).toBe('player');
});

test('lazy_shell query/cookie/switch/clear', async () => {
  seen.length = 0;
  let r = await req('/?env=preview', { host: 'ransom.example' });
  expect(seen.at(-1)[0]).toBe('/ransom/');
  expect(seen.at(-1)[1]['x-casu-env']).toBe('preview');
  expect(r.headers['x-env-source']).toBe('query');
  expect(cookiesOf(r).join()).toContain('casu-env-ransom=preview');
  r = await req('/health', { host: 'ransom.example',
    headers: { cookie: 'casu-env-ransom=prod' } });
  expect(seen.at(-1)[1]['x-casu-env']).toBe('prod');
  expect(r.headers['x-env-source']).toBe('cookie');
  r = await req('/health', { host: 'ransom.example' });
  expect(seen.at(-1)[1]['x-casu-env']).toBe('preview');
  expect(r.headers['x-env-source']).toBe('switch');
  r = await req('/?env=clear', { host: 'ransom.example',
    headers: { cookie: 'casu-env-ransom=prod' } });
  expect(cookiesOf(r).join()).toContain('casu-env-ransom=;');
});

test('lazy_shell forced preview host + 5xx fallback', async () => {
  seen.length = 0;
  let r = await req('/health?env=prod', { host: 'ransom.preview.example' });
  expect(seen.at(-1)[1]['x-casu-env']).toBe('preview');
  expect(r.headers['x-env-source']).toBe('host');
  r = await req('/fail500?env=preview', { host: 'ransom.example' });
  expect(r.status).toBe(200);
  expect(r.headers['x-served-from']).toBe('prod-fallback');
  expect(seen.at(-1)[1]['x-casu-env']).toBe('prod');
});

test('blog canonical parity: slug, key preserved, noindex strip, token', async () => {
  seen.length = 0;
  let r = await req('/drafts/x/?key=sekrit&env=preview',
    { host: 'blog.example', headers: { 'x-canonical-preview': '0' } });
  expect(r.status).toBe(200);
  expect(seen.at(-1)[0]).toBe('/blog-web/drafts/x/?key=sekrit');
  expect(seen.at(-1)[1]['x-casu-tenant']).toBe('blog-web');
  expect(seen.at(-1)[1]['x-casu-env']).toBe('preview');
  expect(seen.at(-1)[1]['x-canonical-preview']).toBe('1');
  expect(r.headers['x-robots-tag']).toBeUndefined();
  expect(r.headers['cache-control']).toBe('no-store');
  expect(cookiesOf(r).join()).toContain('casu-env-blog=preview');
  expect(cookiesOf(r).join()).toContain('blog-env-mode=;');
  r = await req('/?env=prod', { host: 'blog.preview.example' });
  expect(seen.at(-1)[1]['x-casu-env']).toBe('preview');
  expect(seen.at(-1)[1]['x-canonical-preview']).toBe('0');
  expect(r.headers['x-robots-tag']).toBe('noindex');
  expect(r.headers['cache-control']).toBe('public, max-age=60');
  seen.length = 0;
  r = await req('/.deploy-token?cb=1', { host: 'blog.example' });
  expect(r.status).toBe(200);
  expect(r.body).toBe('token=blog-shell-test\n');
  expect(seen.length).toBe(0);
});

test('host statics before shell', async () => {
  seen.length = 0;
  const r = await req('/assets/x.css', { host: 'dash.example' });
  expect(r.status).toBe(200);
  expect(r.body).toContain('body{}');
  expect(seen.length).toBe(0);
});

test('aohell streaming progressive, env stripped from artifact key', async () => {
  seen.length = 0;
  const t0 = Date.now();
  const got = await new Promise((resolve, reject) => {
    const q = http.request({ hostname: '127.0.0.1', port,
      path: '/lazy-py/aohell/stream?env=preview&_a=x' }, s => {
      let first = null, all = '';
      s.on('data', c => { if (first === null) first = Date.now() - t0; all += c; });
      s.on('end', () => resolve({ first, all, status: s.statusCode }));
    });
    q.on('error', reject);
    q.end();
  });
  expect(got.status).toBe(200);
  expect(got.all).toBe('first-second');
  expect(got.first).toBeLessThan(200);
  expect(seen.at(-1)[0]).toBe('/aohell/stream?_a=x');
  expect(seen.at(-1)[1]['x-casu-env']).toBe('preview');
});

test('aohell badge cookie, no-store, 503 fallback, header-timeout fallback', async () => {
  seen.length = 0;
  let r = await req('/stream', { host: 'aohell.example' });
  expect(r.status).toBe(200);
  expect(r.body).toBe('first-second');
  expect(seen.at(-1)[1]['x-casu-env']).toBe('preview');
  expect(seen.at(-1)[1]['x-canonical-preview']).toBe('1');
  expect(cookiesOf(r).join()).toContain('aohell-env-mode=preview');
  expect(r.headers['cache-control']).toBe('no-store');
  expect(r.headers['x-served-from']).toBe('preview');
  seen.length = 0;
  r = await req('/fail500', { host: 'aohell.example' });
  expect(r.status).toBe(200);
  expect(r.headers['x-served-from']).toBe('prod-fallback');
  expect(seen.filter(([p]) => p.startsWith('/aohell'))
    .map(([, h]) => h['x-casu-env'])).toEqual(['preview', 'prod']);
  // preview headers slower than preview_timeout_s (0.25) -> prod
  r = await req('/slowheaders', { host: 'aohell.example' });
  expect(r.status).toBe(200);
  expect(r.headers['x-served-from']).toBe('prod-fallback');
});

test('module_health route answers __lazy/health + token, no upstream', async () => {
  // lazy-python-host retirement: bun module host is the tenant
  // host; health/token must not fall through to :8146.
  const tokenFile = path.join(statics, 'lazy-host-token');
  fs.writeFileSync(tokenFile, 'token=lazy-host-test\n');
  const fakeModules = {
    canServe: t => ['agenda', 'aohell'].includes(t),
    accounting: () => ({ tenants: [
      { tenant: 'agenda', env: 'prod', resident: true },
      { tenant: 'agenda', env: 'preview', resident: false },
      { tenant: 'other', env: 'prod', resident: true } ] }),
  };
  const r2 = createRouter({
    preview_root: previewRoot, token_file: '', preview_labels: {},
    tenants: [], host_tenants: [],
    lazy_routes: [{ prefix: '/lazy-py',
      upstream: 'http://127.0.0.1:9', // dead: proves no proxy
      module_health: true, token_file: tokenFile,
      tenants: ['agenda', 'aohell', 'ghost'] }],
  }, 0, fakeModules);
  try {
    const get = p => fetch(`http://127.0.0.1:${r2.port}${p}`);
    let res = await get('/lazy-py/__lazy/health');
    expect(res.status).toBe(200);
    expect(res.headers.get('x-module-host')).toBe('in-process');
    const health = await res.json();
    expect(health).toEqual({ ok: true, service: 'host-router',
      host: 'bun-module-host', tenants: ['agenda', 'aohell'],
      resident: ['agenda/prod'] });
    res = await get('/lazy-py/.deploy-token');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('token=lazy-host-test\n');
    expect(res.headers.get('cache-control')).toBe('no-store');
  } finally { r2.stop(true); }
});
