// slice 4 parity: blog-web bun module vs blog/web/app.py,
// both rendering from one stub api fixture, byte compare.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import handler from './modules/blog-web/index.js';
import { startPythonTenant, both, ctxFor, tmpDir }
  from './slice4-testutil.mjs';

const post = {
  slug: '2026-12-20-fixture-post', title: 'fixture post',
  date: '2026-12-20', author: 'oz', kind: 'topic',
  body: 'hello **world**\n\n- one\n- two\n\n> quoted\n\n'
    + 'a [link](https://example.com) and `code`.[^n]\n\n[^n]: note',
  summary: 'a summary', publication: null, part: null,
  issue_label: null, status: 'published', sources: [],
  original_date: null, source: null,
  published_at: '2026-12-20T18:00:00+00:00',
  created_at: '2026-12-20T18:00:00+00:00',
  updated_at: '2026-12-20T18:00:00+00:00',
  url: 'https://blog.casuconsulto.click/posts/2026-12-20-fixture-post/',
  publication_info: null, publication_parts: [],
};
const daily = { ...post, slug: '2026-12-21-daily', title: 'daily thing',
  date: '2026-12-21', author: 'tacitus', kind: 'daily',
  body: 'this is a generated daily summary of the work.',
  summary: null,
  url: 'https://blog.casuconsulto.click/posts/2026-12-21-daily/' };
const part = { ...post, slug: '2026-12-18-part-one', title: 'part one',
  date: '2026-12-18', publication: 'fixture-series', part: 1,
  url: 'https://blog.casuconsulto.click/posts/2026-12-18-part-one/',
  publication_info: { slug: 'fixture-series', title: 'fixture series',
    summary: 'a bundle', intro: null, author: 'oz', shape: 'finite',
    status: 'ongoing', cadence: null,
    url: 'https://blog.casuconsulto.click/publications/fixture-series/',
    feed_url: 'https://blog.casuconsulto.click/publications/fixture-series/feed.xml',
    part_count: 1, date: '2026-12-18',
    date_range: ['2026-12-18', '2026-12-18'] },
  publication_parts: [{ slug: '2026-12-18-part-one', title: 'part one',
    part: 1, issue_label: null,
    url: 'https://blog.casuconsulto.click/posts/2026-12-18-part-one/' }] };
const publication = { slug: 'fixture-series', title: 'fixture series',
  summary: 'a bundle', intro: 'intro *text*', author: 'oz',
  shape: 'finite', status: 'ongoing', cadence: null,
  url: 'https://blog.casuconsulto.click/publications/fixture-series/',
  feed_url: 'https://blog.casuconsulto.click/publications/fixture-series/feed.xml',
  part_count: 1, date: '2026-12-18',
  date_range: ['2026-12-18', '2026-12-18'], parts: [part],
  created_at: '2026-12-18T18:00:00+00:00',
  updated_at: '2026-12-18T18:00:00+00:00' };
const comments = [{ id: 1, post_slug: post.slug, parent_id: null,
  author_name: 'guest', author_kind: 'visitor', body: 'nice post',
  created_at: '2026-12-20T19:00:00+00:00' }];

let py, ctx, api;

beforeAll(async () => {
  api = Bun.serve({ port: 0, hostname: '127.0.0.1', fetch(req) {
    const p = new URL(req.url).pathname;
    const json = (obj) => new Response(JSON.stringify(obj),
      { headers: { 'content-type': 'application/json' } });
    if (p === '/blog/posts.json')
      return json({ posts: [daily, post, part] });
    if (p === `/blog/posts/${post.slug}.json`) return json({ post });
    if (p === `/blog/posts/${daily.slug}.json`)
      return json({ post: daily });
    if (p === `/blog/posts/${post.slug}/comments.json`)
      return json({ post_slug: post.slug, comments_enabled: true,
        comments });
    if (p === '/blog/publications/fixture-series.json')
      return json({ publication });
    if (p === '/blog/feed.xml' || p === '/blog/feed-all.xml'
        || p === '/blog/publications/fixture-series/feed.xml')
      return new Response('<rss>fixture</rss>\n',
        { headers: { 'content-type': 'application/rss+xml' } });
    if (p === '/blog/atom.xml')
      return new Response('<feed>fixture</feed>\n',
        { headers: { 'content-type': 'application/atom+xml' } });
    return new Response('{"error":"no such post"}', { status: 404 });
  } });
  const apiBase = `http://127.0.0.1:${api.port}/blog`;
  const dir = tmpDir('blogweb');
  fs.writeFileSync(path.join(dir, '.deploy-token'), 'fixture-deploy\n');
  const webRoot = path.join(process.env.HOME, 'workspace', 'blog', 'web');
  py = await startPythonTenant({ dir: webRoot, env: {
    BLOG_API_BASE: apiBase, BLOG_WEB_ENV: 'preview',
    BLOG_TOKEN_FILE: path.join(dir, '.deploy-token') } });
  ctx = ctxFor({ BLOG_API_BASE: apiBase, BLOG_WEB_ENV: 'preview',
    BLOG_TOKEN_FILE: path.join(dir, '.deploy-token'),
    BLOG_WEB_ROOT: webRoot });
});
afterAll(() => { py.stop(); api.stop(true); });

async function parity(spec) {
  const { py: p, js: j } = await both(py.base, handler, ctx, {
    ...spec, pyPath: spec.jsPath });
  expect(j.status).toBe(p.status);
  expect(j.text).toBe(p.text);
  return { py: p, js: j };
}

test('pages render byte-identical', async () => {
  await parity({ jsPath: '/' });
  await parity({ jsPath: '/oz/' });
  await parity({ jsPath: '/tacitus/' });
  await parity({ jsPath: '/autosummaries/' });
  await parity({ jsPath: `/posts/${post.slug}/` });
  await parity({ jsPath: `/posts/${post.slug}/?comment=held` });
  await parity({ jsPath: `/posts/${daily.slug}/` });
  await parity({ jsPath: '/publications/fixture-series/' });
  await parity({ jsPath: '/posts/no-such/' });
  await parity({ jsPath: '/nope' });
});

test('feeds, health, token, assets', async () => {
  await parity({ jsPath: '/feed.xml' });
  await parity({ jsPath: '/atom.xml' });
  await parity({ jsPath: '/publications/fixture-series/feed.xml' });
  await parity({ jsPath: '/health' });
  await parity({ jsPath: '/.deploy-token' });
  await parity({ jsPath: '/assets/site.css' });
  await parity({ jsPath: '/assets/favicon.svg' });
  await parity({ jsPath: '/assets/nope.css' });
  await parity({ jsPath: '/assets/../app.py' });
});
