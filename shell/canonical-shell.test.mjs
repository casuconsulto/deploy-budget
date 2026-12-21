// node --test shell/canonical-shell.test.mjs
import test from 'node:test';
import assert from 'node:assert';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { resolveOverride, injectBadge } from './canonical-shell.mjs';

test('resolveOverride precedence + aliases', () => {
  const q = (s) => new URLSearchParams(s);
  assert.equal(resolveOverride('aohell', q('env=dev'), '').mode, 'preview');
  assert.equal(resolveOverride('aohell', q('env=development'), '').mode, 'preview');
  assert.equal(resolveOverride('aohell', q('env=prod'), 'casu-env-aohell=preview').mode, 'prod');
  assert.equal(resolveOverride('aohell', q(''), 'casu-env-aohell=preview').source, 'cookie');
  assert.equal(resolveOverride('aohell', q('env=clear'), 'casu-env-aohell=preview').mode, null);
  assert.match(resolveOverride('aohell', q('env=clear'), '').setCookie, /Max-Age=0/);
  assert.equal(resolveOverride('aohell', q('env=bogus'), '').mode, null);
  assert.equal(resolveOverride('aohell', q(''), 'casu-env-blog=preview').mode, null);
});

test('injectBadge once, before </body>', () => {
  const out = injectBadge('<html><body>hi</body></html>');
  assert.match(out, /casu-preview-badge.*<\/body>/s);
  assert.equal(injectBadge(out), out);
});

function listen(server) {
  return new Promise((r) => server.listen(0, '127.0.0.1',
    () => r(server.address().port)));
}

test('proxy: switch, badge cookie, streaming post, fail-open', async (t) => {
  let switchMode = 'preview';
  const modeSrv = http.createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ mode: switchMode }));
  });
  const origin = (name) => http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      // preview failure shapes (tunes 501, dec 20 2026)
      if (name === 'preview' && req.url === '/broken') {
        res.writeHead(501, { 'content-type': 'application/json' });
        res.end('{"ok":false}');
        return;
      }
      if (name === 'preview' && req.url === '/hang') return; // never
      res.setHeader('content-type', 'text/html');
      res.setHeader('x-robots-tag', 'noindex');
      // chunked stream: two writes with a tick between
      res.write(`<body>${name} ${req.method} ${body} `
        + `xcp=${req.headers['x-canonical-preview']}`);
      setTimeout(() => res.end(' tail</body>'), 20);
    });
  });
  const prodSrv = origin('prod'); const prevSrv = origin('preview');
  const prodPort = await listen(prodSrv);
  const prevPort = await listen(prevSrv);
  const modePort = await listen(modeSrv);
  const shellPort = 18091;
  const child = spawn('node', ['shell/canonical-shell.mjs'], {
    cwd: new URL('..', import.meta.url).pathname,
    env: { ...process.env, SHELL_SLUG: 'aohell', SHELL_PORT: String(shellPort),
      SHELL_PROD: `http://127.0.0.1:${prodPort}`,
      SHELL_PREVIEW: `http://127.0.0.1:${prevPort}`,
      SHELL_MODE_URL: `http://127.0.0.1:${modePort}/mode`,
      SHELL_PREVIEW_TIMEOUT_MS: '300',
      SHELL_BADGE_COOKIE: 'aohell-env-mode', SHELL_NO_STORE: '1' },
    stdio: 'inherit',
  });
  t.after(() => { child.kill(); modeSrv.close(); prodSrv.close(); prevSrv.close(); });
  for (let i = 0; i < 50; i++) {
    try { await fetch(`http://127.0.0.1:${shellPort}/`, { method: 'HEAD' }); break; }
    catch { await new Promise((r) => setTimeout(r, 200)); }
  }
  const base = `http://127.0.0.1:${shellPort}`;

  // switch=preview: preview origin, badge cookie, noindex stripped
  let r = await fetch(base + '/');
  assert.equal(r.headers.get('x-served-from'), 'preview');
  assert.equal(r.headers.get('x-robots-tag'), null);
  assert.match(r.headers.get('set-cookie') || '', /aohell-env-mode=preview/);
  assert.match(await r.text(), /preview GET .*xcp=1 tail/);

  // ?env=prod override wins + sticks; spoofed header overridden
  r = await fetch(base + '/?env=prod',
    { headers: { 'x-canonical-preview': '1' } });
  assert.equal(r.headers.get('x-served-from'), 'prod');
  assert.match(r.headers.get('set-cookie') || '', /casu-env-aohell=prod/);
  assert.match(await r.text(), /prod GET .*xcp=0 tail/);

  // POST body + streaming preserved to preview (aohell connect shape)
  r = await fetch(base + '/_aohell/connect', { method: 'POST', body: 'dial' });
  assert.match(await r.text(), /preview POST dial/);

  // preview 501 on GET fails open to prod (tunes shell 501 fix)
  r = await fetch(base + '/broken');
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('x-served-from'), 'prod-fallback');
  assert.match(await r.text(), /prod GET .*xcp=0 tail/);

  // preview 501 on POST is never replayed to prod
  r = await fetch(base + '/broken', { method: 'POST', body: 'dial' });
  assert.equal(r.status, 501);
  assert.equal(r.headers.get('x-served-from'), 'preview');
  await r.text();

  // preview hang (no headers in budget) fails open, fast
  const t0 = Date.now();
  r = await fetch(base + '/hang');
  assert.equal(r.headers.get('x-served-from'), 'prod-fallback');
  assert.ok(Date.now() - t0 < 5000, 'hang fallback must not hang');
  await r.text();

  // switch flips to prod: next request follows, no redeploy
  switchMode = 'prod';
  r = await fetch(base + '/');
  assert.equal(r.headers.get('x-served-from'), 'prod');
  await r.text();
});
