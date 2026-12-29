// slice 4 parity: blog bun module vs blog/api/app.py.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import handler from './modules/blog/index.js';
import { startPythonTenant, both, ctxFor, tmpDir, normalize }
  from './slice4-testutil.mjs';

let py, ctx;
const auth = { authorization: 'Bearer fixture-token' };

beforeAll(async () => {
  const pyDir = tmpDir('blog-py'), jsDir = tmpDir('blog-js');
  for (const d of [pyDir, jsDir])
    fs.writeFileSync(path.join(d, '.deploy-token'), 'fixture-deploy\n');
  py = await startPythonTenant({
    dir: path.join(process.env.HOME, 'workspace', 'blog', 'api'),
    env: { BLOG_DB: path.join(pyDir, 'blog.db'),
      BLOG_WRITE_TOKEN: 'fixture-token',
      BLOG_DEPLOY_TOKEN_FILE: path.join(pyDir, '.deploy-token') } });
  ctx = ctxFor({ BLOG_DB: path.join(jsDir, 'blog.db'),
    BLOG_WRITE_TOKEN: 'fixture-token',
    BLOG_DEPLOY_TOKEN_FILE: path.join(jsDir, '.deploy-token') });
});
afterAll(() => py.stop());

async function parity(spec) {
  const { py: p, js: j } = await both(py.base, handler, ctx, {
    ...spec, pyPath: '/blog' + spec.jsPath });
  expect(j.status).toBe(p.status);
  expect(normalize(j.text)).toBe(normalize(p.text));
  return { py: p, js: j };
}

test('empty reads', async () => {
  await parity({ jsPath: '/health' });
  await parity({ jsPath: '/manifest.json' });
  await parity({ jsPath: '/?format=json' });
  await parity({ jsPath: '/', headers: { accept: 'text/html' } });
  await parity({ jsPath: '/posts.json' });
  await parity({ jsPath: '/posts.txt' });
  await parity({ jsPath: '/feed.xml' });
  await parity({ jsPath: '/atom.xml' });
  await parity({ jsPath: '/feed-all.xml' });
  await parity({ jsPath: '/publications.json' });
  await parity({ jsPath: '/.deploy-token' });
  await parity({ jsPath: '/skip/2026-12-20.json' });
  await parity({ jsPath: '/nope' });
});

test('posts lifecycle + feeds + etag', async () => {
  await parity({ method: 'POST', jsPath: '/posts', headers: auth,
    body: { title: 'fixture post', date: '2026-12-20', author: 'oz',
      kind: 'topic', body: 'hello **world**', summary: 'a summary',
      status: 'published' } });
  await parity({ method: 'POST', jsPath: '/posts', headers: auth,
    body: { title: 'fixture post', date: '2026-12-20', author: 'oz',
      kind: 'topic', body: 'dupe' } });
  await parity({ method: 'POST', jsPath: '/posts', headers: auth,
    body: { title: 'daily thing', date: '2026-12-21',
      body: 'daily body', status: 'published' } });
  const draft = await parity({ method: 'POST', jsPath: '/posts',
    headers: auth,
    body: { title: 'secret draft', date: '2026-12-22',
      body: 'not yet' } });
  await parity({ jsPath: '/posts/2026-12-22-secret-draft.json' });
  const pyKey = draft.py.json().post.draft_key;
  const jsKey = draft.js.json().post.draft_key;
  const { py: p, js: j } = await both(py.base, handler, ctx, {
    pyPath: `/blog/posts/2026-12-22-secret-draft.json?key=${pyKey}`,
    jsPath: `/posts/2026-12-22-secret-draft.json?key=${jsKey}` });
  expect(j.status).toBe(p.status);
  expect(normalize(j.text)).toBe(normalize(p.text));
  await parity({ jsPath: '/posts.json' });
  await parity({ jsPath: '/posts.json?kind=daily' });
  await parity({ jsPath: '/posts.txt' });
  await parity({ jsPath: '/posts/2026-12-20-fixture-post.json' });
  await parity({ jsPath: '/posts/2026-12-20-fixture-post.txt' });
  await parity({ jsPath: '/feed.xml' });
  await parity({ jsPath: '/atom.xml' });
  await parity({ jsPath: '/feed-all.xml' });
  await parity({ jsPath: '/atom-all.xml' });
  // etag conditional: each side's own etag revalidates to 304
  const first = await parity({ jsPath: '/posts.json' });
  const pyEtag = first.py.headers.get('etag');
  const jsEtag = first.js.headers.get('etag');
  expect(pyEtag).toBeTruthy();
  expect(jsEtag).toBeTruthy();
  const reval = await both(py.base, handler, ctx, {
    pyPath: '/blog/posts.json', jsPath: '/posts.json',
    headers: {} });
  expect(reval.py.status).toBe(200);
  const py304 = await fetch(py.base + '/blog/posts.json',
    { headers: { 'if-none-match': pyEtag, connection: 'close' } });
  expect(py304.status).toBe(304);
  const js304 = await handler(new Request(
    'http://modules.local/posts.json',
    { headers: { 'if-none-match': jsEtag } }), ctx);
  expect(js304.status).toBe(304);
  await parity({ method: 'POST',
    jsPath: '/posts/2026-12-22-secret-draft/publish', headers: auth,
    body: {} });
  await parity({ method: 'PUT',
    jsPath: '/posts/2026-12-20-fixture-post', headers: auth,
    body: { summary: 'updated summary' } });
});

test('publications + topics + skip', async () => {
  await parity({ method: 'POST', jsPath: '/publications',
    headers: auth,
    body: { slug: 'fixture-series', title: 'fixture series',
      summary: 'a bundle', shape: 'finite' } });
  await parity({ method: 'POST', jsPath: '/posts', headers: auth,
    body: { title: 'part one', date: '2026-12-18', author: 'oz',
      kind: 'topic', body: 'first part', status: 'published',
      publication: 'fixture-series', part: 1 } });
  await parity({ jsPath: '/publications.json' });
  await parity({ jsPath: '/publications/fixture-series.json' });
  await parity({ jsPath: '/publications/fixture-series.txt' });
  await parity({ jsPath: '/publications/fixture-series/feed.xml' });
  await parity({ jsPath: '/feed.xml' });
  await parity({ method: 'POST', jsPath: '/topics', headers: auth,
    body: { topic: 'a topic', date: '2026-12-23' } });
  await parity({ jsPath: '/topics.json', headers: auth });
  await parity({ method: 'PUT', jsPath: '/topics/1', headers: auth,
    body: { status: 'used' } });
  await parity({ method: 'POST', jsPath: '/skip', headers: auth,
    body: { date: '2026-12-24', reason: 'rest' } });
  await parity({ jsPath: '/skip/2026-12-24.json' });
  await parity({ method: 'DELETE', jsPath: '/skip/2026-12-24',
    headers: auth });
});

test('comments intake + moderation', async () => {
  const slug = '2026-12-20-fixture-post';
  await parity({ method: 'POST', jsPath: `/posts/${slug}/comments`,
    body: { body: 'nice post', name: 'guest' } });
  await parity({ method: 'POST', jsPath: `/posts/${slug}/comments`,
    body: { body: 'spam', website: 'http://x' } });
  await parity({ method: 'POST', jsPath: `/posts/${slug}/comments`,
    body: { body: '' } });
  await parity({ jsPath: `/posts/${slug}/comments.json` });
  await parity({ jsPath: '/comments/queue.json', headers: auth });
  await parity({ method: 'POST', jsPath: '/comments/1/reply',
    headers: auth, body: { author_kind: 'tacitus', body: 'thanks' } });
  await parity({ jsPath: `/posts/${slug}/comments.json` });
  await parity({ jsPath: `/posts/${slug}/comments.txt` });
  await parity({ method: 'POST', jsPath: `/posts/${slug}/comments`,
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: 'body=form+comment&name=formy' });
  await parity({ jsPath: '/comments/queue.json', headers: auth });
  await parity({ method: 'DELETE', jsPath: '/comments/1',
    headers: auth });
  await parity({ jsPath: `/posts/${slug}/comments.json` });
});
