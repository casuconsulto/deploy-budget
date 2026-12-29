// blog native bun module (one-process bun estate slice 4):
// port of blog/api/app.py. posts/topics/publications/comments
// in sqlite, bearer writes, public redacted reads, rss/atom,
// etag conditional gets. config from ctx.vars: BLOG_DB,
// BLOG_WRITE_TOKEN, BLOG_DEPLOY_TOKEN_FILE,
// BLOG_COMMENTS_ENABLED, BLOG_BASE. schema/migrations
// identical to app.py; python tenant is the rollback.
// routes arrive stripped of /blog; BASE reconstructed.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { pyJson, bearer, timingEq, parseJson, openDb, tableCols,
  esc, sha256hex } from '../_shared/http.js';
import { redactObj } from '../_shared/redact.js';
import { centralParts, centralDate, nowUtcIso, parseIso }
  from '../_shared/tz.js';

const SITE = 'https://blog.casuconsulto.click';
const AUTHORS = ['oz', 'tacitus', 'oz+tacitus'];
const KINDS = ['topic', 'daily', 'archive'];
const STATUSES = ['draft', 'published'];
const INTENTIONAL_KINDS = ['topic', 'archive'];
const PUBLICATION_SHAPES = ['finite', 'periodical'];
const PUBLICATION_STATUSES = ['ongoing', 'complete'];
const COMMENT_STATUSES = ['held', 'approved', 'declined'];
const COMMENT_BODY_CAP = 4000;
const COMMENT_NAME_CAP = 80;
const COMMENT_RATE_LIMIT = 5;
const COMMENT_RATE_WINDOW = 600;
const SCHEMA = `
CREATE TABLE IF NOT EXISTS posts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    slug TEXT NOT NULL UNIQUE,
    title TEXT NOT NULL,
    date TEXT NOT NULL,
    author TEXT NOT NULL,
    kind TEXT NOT NULL,
    body TEXT NOT NULL,
    summary TEXT,
    status TEXT NOT NULL DEFAULT 'draft',
    sources_json TEXT,
    original_date TEXT,
    source TEXT,
    draft_key TEXT,
    published_at TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS posts_date ON posts(date);
CREATE TABLE IF NOT EXISTS publications (
    slug TEXT PRIMARY KEY,
    title TEXT NOT NULL,
    summary TEXT,
    intro TEXT,
    author TEXT,
    shape TEXT NOT NULL DEFAULT 'finite',
    status TEXT NOT NULL DEFAULT 'ongoing',
    cadence TEXT,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS topics (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    date TEXT NOT NULL,
    topic TEXT NOT NULL,
    note TEXT,
    status TEXT NOT NULL DEFAULT 'queued',
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS daily_skips (
    date TEXT PRIMARY KEY,
    reason TEXT,
    created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS comments (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    post_slug TEXT NOT NULL,
    parent_id INTEGER,
    author_name TEXT NOT NULL DEFAULT 'anonymous',
    author_kind TEXT NOT NULL DEFAULT 'visitor',
    body TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'held',
    ip_hash TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS comments_post
    ON comments(post_slug, status, id);
CREATE INDEX IF NOT EXISTS comments_ip
    ON comments(ip_hash, created_at);
`;

const isObj = (v) => v !== null && typeof v === 'object'
  && !Array.isArray(v);
const pyTuple = (arr) =>
  `(${arr.map((s) => `'${s}'`).join(', ')}${arr.length === 1 ? ',' : ''})`;

class CommentError extends Error {
  constructor(msg, status = 400) { super(msg); this.status = status; }
}

function connect(vars) {
  const db = openDb(vars.BLOG_DB);
  db.exec(SCHEMA);
  const cols = tableCols(db, 'posts');
  if (!cols.has('summary'))
    db.exec('ALTER TABLE posts ADD COLUMN summary TEXT');
  if (!cols.has('publication'))
    db.exec('ALTER TABLE posts ADD COLUMN publication TEXT');
  if (!cols.has('part'))
    db.exec('ALTER TABLE posts ADD COLUMN part INTEGER');
  if (!cols.has('issue_label'))
    db.exec('ALTER TABLE posts ADD COLUMN issue_label TEXT');
  return db;
}

function wakingDay(nowMs = Date.now()) {
  const p = centralParts(nowMs);
  return centralDate(p.hour < 5 ? nowMs - 86400000 : nowMs);
}

function slugify(title, date) {
  const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '').slice(0, 60).replace(/-+$/, '');
  return base ? `${date}-${base}` : `${date}-post`;
}

function checkDate(value) {
  // python strptime %Y-%m-%d
  const m = String(value).match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/);
  if (!m)
    throw new Error(
      `time data '${value}' does not match format '%Y-%m-%d'`);
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  if (d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1
      || d.getUTCDate() !== +m[3])
    throw new Error('day is out of range for month');
}

function normalizePost(payload, existing = null) {
  if (!isObj(payload)) throw new Error('post must be a json object');
  const out = existing ? { ...existing } : {};
  for (const field of ['title', 'date', 'author', 'kind', 'body',
    'status', 'summary', 'original_date', 'source', 'slug',
    'publication', 'part', 'issue_label'])
    if (payload[field] != null) out[field] = payload[field];
  if (payload.sources != null) {
    if (!Array.isArray(payload.sources))
      throw new Error('sources must be a list');
    out.sources = payload.sources;
  }
  out.date ??= wakingDay();
  out.author ??= 'tacitus';
  out.kind ??= 'daily';
  out.status ??= 'draft';
  out.sources ??= [];
  out.summary ??= null;
  out.publication ??= null;
  out.part ??= null;
  out.issue_label ??= null;
  if (out.publication !== null) {
    if (!/^[a-z0-9][a-z0-9-]*$/.test(String(out.publication)))
      throw new Error('publication must be a slug');
    if (!Number.isInteger(out.part) || out.part < 1)
      throw new Error('publication posts require part >= 1');
  } else if (out.part !== null || out.issue_label)
    throw new Error('part/issue_label require publication');
  if (out.summary !== null) {
    if (typeof out.summary !== 'string')
      throw new Error('summary must be a string');
    out.summary = out.summary.split(/\s+/).filter(Boolean).join(' ')
      || null;
  }
  if (!String(out.title ?? '').trim()) throw new Error('title required');
  if (!String(out.body ?? '').trim()) throw new Error('body required');
  if (!AUTHORS.includes(out.author))
    throw new Error(`author must be one of ${pyTuple(AUTHORS)}`);
  if (!KINDS.includes(out.kind))
    throw new Error(`kind must be one of ${pyTuple(KINDS)}`);
  if (!STATUSES.includes(out.status))
    throw new Error(`status must be one of ${pyTuple(STATUSES)}`);
  for (const field of ['date', 'original_date'])
    if (out[field]) checkDate(out[field]);
  if (out.kind === 'archive') {
    if (!out.original_date)
      throw new Error('archive posts require original_date '
        + '(when it was actually written)');
    if (!out.source)
      throw new Error('archive posts require source '
        + '(where it came from)');
    out.author = 'oz';
  }
  if (!out.slug) out.slug = slugify(out.title, out.date);
  if (!/^[a-z0-9][a-z0-9-]*$/.test(out.slug))
    throw new Error('slug must be lowercase ascii + hyphens');
  return out;
}

function postPublic(row, includeKey = false) {
  const out = {
    slug: row.slug, title: row.title, date: row.date,
    author: row.author, kind: row.kind, body: row.body,
    summary: row.summary,
    publication: row.publication, part: row.part,
    issue_label: row.issue_label,
    status: row.status,
    sources: JSON.parse(row.sources_json || '[]'),
    original_date: row.original_date, source: row.source,
    published_at: row.published_at,
    created_at: row.created_at, updated_at: row.updated_at,
    url: `${SITE}/posts/${row.slug}/`,
  };
  if (includeKey) {
    out.draft_key = row.draft_key;
    out.draft_url = `${SITE}/drafts/${row.slug}/?key=${row.draft_key}`;
  }
  return out;
}

const getPost = (db, slug) =>
  db.query('SELECT * FROM posts WHERE slug=?').get(slug);

function insertPost(db, post) {
  const now = nowUtcIso();
  const publishedAt = post.status === 'published' ? now : null;
  db.query('INSERT INTO posts (slug,title,date,author,kind,body,summary,'
    + 'status,sources_json,original_date,source,draft_key,'
    + 'published_at,created_at,updated_at,publication,part,'
    + 'issue_label) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(post.slug, post.title, post.date, post.author, post.kind,
      post.body, post.summary ?? null, post.status,
      pyJson(post.sources), post.original_date ?? null,
      post.source ?? null,
      crypto.randomBytes(18).toString('base64url'),
      publishedAt, now, now, post.publication ?? null,
      post.part ?? null, post.issue_label ?? null);
  return getPost(db, post.slug);
}

function updatePost(db, slug, payload) {
  const row = getPost(db, slug);
  if (!row) return null;
  const merged = normalizePost(payload, postPublic(row));
  const now = nowUtcIso();
  let publishedAt = row.published_at;
  if (merged.status === 'published' && !publishedAt) publishedAt = now;
  if (merged.status === 'draft') publishedAt = null;
  db.query('UPDATE posts SET title=?,date=?,author=?,kind=?,body=?,'
    + 'summary=?,status=?,sources_json=?,original_date=?,source=?,'
    + 'published_at=?,updated_at=?,publication=?,part=?,'
    + 'issue_label=? WHERE slug=?')
    .run(merged.title, merged.date, merged.author, merged.kind,
      merged.body, merged.summary ?? null, merged.status,
      pyJson(merged.sources), merged.original_date ?? null,
      merged.source ?? null, publishedAt, now,
      merged.publication ?? null, merged.part ?? null,
      merged.issue_label ?? null, slug);
  return getPost(db, slug);
}

function normalizePublication(payload, existing = null) {
  if (!isObj(payload))
    throw new Error('publication must be a json object');
  const out = existing ? { ...existing } : {};
  for (const field of ['slug', 'title', 'summary', 'intro', 'author',
    'shape', 'status', 'cadence'])
    if (payload[field] != null) out[field] = payload[field];
  out.shape ??= 'finite';
  out.status ??= 'ongoing';
  if (!/^[a-z0-9][a-z0-9-]*$/.test(String(out.slug ?? '')))
    throw new Error('publication slug required (lowercase+hyphens)');
  if (!String(out.title ?? '').trim())
    throw new Error('publication title required');
  if (out.author && !AUTHORS.includes(out.author))
    throw new Error(`author must be one of ${pyTuple(AUTHORS)}`);
  if (!PUBLICATION_SHAPES.includes(out.shape))
    throw new Error(`shape must be one of ${pyTuple(PUBLICATION_SHAPES)}`);
  if (!PUBLICATION_STATUSES.includes(out.status))
    throw new Error(
      `status must be one of ${pyTuple(PUBLICATION_STATUSES)}`);
  if (out.summary)
    out.summary = String(out.summary).split(/\s+/)
      .filter(Boolean).join(' ');
  return out;
}

const publicationRow = (db, slug) =>
  db.query('SELECT * FROM publications WHERE slug=?').get(slug);

function upsertPublication(db, payload) {
  const slug = isObj(payload) ? payload.slug : null;
  const existing = slug ? publicationRow(db, slug) : null;
  const pub = normalizePublication(payload, existing || null);
  const now = nowUtcIso();
  db.query('INSERT INTO publications (slug,title,summary,intro,author,'
    + 'shape,status,cadence,created_at,updated_at) '
    + 'VALUES (?,?,?,?,?,?,?,?,?,?) '
    + 'ON CONFLICT(slug) DO UPDATE SET title=excluded.title,'
    + 'summary=excluded.summary,intro=excluded.intro,'
    + 'author=excluded.author,shape=excluded.shape,'
    + 'status=excluded.status,cadence=excluded.cadence,'
    + 'updated_at=excluded.updated_at')
    .run(pub.slug, pub.title, pub.summary ?? null, pub.intro ?? null,
      pub.author ?? null, pub.shape, pub.status, pub.cadence ?? null,
      existing ? existing.created_at : now, now);
  return publicationRow(db, pub.slug);
}

function publicationPublic(db, row, includeParts = true) {
  let parts = [];
  if (includeParts) {
    const rows = db.query(
      'SELECT * FROM posts WHERE publication=? '
      + "AND status='published' ORDER BY part ASC, date ASC")
      .all(row.slug);
    parts = rows.map((r) => redactObj(postPublic(r)));
  }
  const dates = parts.map((p) => p.date);
  return redactObj({
    slug: row.slug, title: row.title,
    summary: row.summary, intro: row.intro,
    author: row.author || (parts.length ? parts[0].author : null),
    shape: row.shape, status: row.status, cadence: row.cadence,
    url: `${SITE}/publications/${row.slug}/`,
    feed_url: `${SITE}/publications/${row.slug}/feed.xml`,
    part_count: parts.length,
    date: dates.length ? dates.reduce((a, b) => (a > b ? a : b)) : null,
    date_range: dates.length
      ? [dates.reduce((a, b) => (a < b ? a : b)),
         dates.reduce((a, b) => (a > b ? a : b))] : null,
    parts,
    created_at: row.created_at,
    updated_at: row.updated_at,
  });
}

function enrichPost(db, post) {
  const slug = post.publication;
  if (!slug) {
    post.publication_info = null;
    post.publication_parts = [];
    return post;
  }
  const row = publicationRow(db, slug);
  if (row) {
    const info = publicationPublic(db, row);
    post.publication_info = Object.fromEntries(
      ['slug', 'title', 'summary', 'intro', 'author', 'shape',
       'status', 'cadence', 'url', 'feed_url', 'part_count',
       'date', 'date_range'].map((k) => [k, info[k]]));
    post.publication_parts = info.parts.map((p) => ({
      slug: p.slug, title: p.title, part: p.part,
      issue_label: p.issue_label, url: p.url }));
  } else {
    post.publication_info = {
      slug, title: slug, summary: null, intro: null,
      author: post.author, shape: 'finite', status: 'ongoing',
      cadence: null,
      url: `${SITE}/publications/${slug}/`,
      feed_url: `${SITE}/publications/${slug}/feed.xml`,
      part_count: 0, date: post.date,
      date_range: [post.date, post.date] };
    post.publication_parts = [];
  }
  return post;
}

function publishedPosts(db, kind = null) {
  let q = "SELECT * FROM posts WHERE status='published'";
  const args = [];
  if (kind) {
    const kinds = Array.isArray(kind) ? kind : [kind];
    q += ` AND kind IN (${kinds.map(() => '?').join(',')})`;
    args.push(...kinds);
  }
  q += ' ORDER BY date DESC, published_at DESC, id DESC';
  return db.query(q).all(...args)
    .map((r) => enrichPost(db, redactObj(postPublic(r))));
}

function commentPublic(row) {
  return redactObj({
    id: row.id, post_slug: row.post_slug, parent_id: row.parent_id,
    author_name: row.author_name, author_kind: row.author_kind,
    body: row.body, created_at: row.created_at,
  });
}

export default async function handler(req, ctx) {
  const vars = ctx.vars;
  const BASE = vars.BLOG_BASE || '/blog';
  const url = new URL(req.url);
  const path = (BASE + url.pathname).replace(/\/+$/, '') || '/';
  const query = url.searchParams;
  const commentsEnabled = () =>
    !['0', 'false', 'off', 'no'].includes(
      String(vars.BLOG_COMMENTS_ENABLED ?? '1').trim().toLowerCase());

  const send = (code, body, ctype, cache = true) => {
    const data = typeof body === 'string' ? Buffer.from(body) : body;
    let etag = null;
    if (cache && code === 200
        && (req.method === 'GET' || req.method === 'HEAD')) {
      etag = '"' + sha256hex(data) + '"';
      const tags = (req.headers.get('if-none-match') || '')
        .split(',').map((t) => t.trim().replace(/^W\//, ''));
      if (tags.includes(etag) || tags.includes('*'))
        return new Response(null, { status: 304, headers: {
          etag, 'access-control-allow-origin': '*',
          'cache-control': 'public, max-age=60, s-maxage=300, '
            + 'stale-while-revalidate=600' } });
    }
    const headers = { 'content-type': ctype,
      'access-control-allow-origin': '*' };
    if (etag) headers.etag = etag;
    if (cache && req.method === 'GET')
      headers['cache-control'] =
        'public, max-age=60, s-maxage=300, stale-while-revalidate=600';
    return new Response(req.method === 'HEAD' ? null : data,
      { status: code, headers });
  };
  const json = (code, obj, cache = true) => send(code,
    pyJson(obj, { indent: 1, ensureAscii: false }),
    'application/json; charset=utf-8', cache);
  const authed = () => {
    const token = vars.BLOG_WRITE_TOKEN || '';
    if (!token) return null;
    return timingEq(bearer(req), token);
  };
  const requireAuth = () => {
    const a = authed();
    if (a === null)
      return json(503, { error: 'writes not configured' }, false);
    if (!a)
      return json(401, { error: 'bearer token required' }, false);
    return null;
  };
  const isForm = () => (req.headers.get('content-type') || '')
    .includes('application/x-www-form-urlencoded');
  const readPayload = async () => {
    const raw = Buffer.from(await req.arrayBuffer());
    if (isForm()) {
      const form = new URLSearchParams(raw.toString('utf8'));
      const payload = {};
      for (const [k, v] of form.entries())
        if (!(k in payload)) payload[k] = v;
      return { payload };
    }
    const { payload, error } = parseJson(raw.length ? raw : null);
    if (error) return { refusal: json(400, { error }, false) };
    return { payload };
  };
  const clientIp = () => {
    const forwarded = req.headers.get('x-forwarded-for') || '';
    // module ctx carries no client ip; loopback stands in.
    return forwarded ? forwarded.split(',')[0].trim() : '127.0.0.1';
  };

  const manifest = (db) => {
    const count = db.query(
      "SELECT COUNT(*) AS n FROM posts WHERE status='published'")
      .get().n;
    return {
      service: 'blog api', version: '1.3.0',
      description: "oz's blog as entries in a database, rendered "
        + 'on demand. intentional topic + archive posts '
        + "by oz; daily autosummaries are tacitus's own "
        + 'blog within the blog, written in his voice '
        + "from his side of the work (oz, dec 14, 2026: "
        + "'because you deserve a voice too'). dailies "
        + 'publish autonomously (oz does not pre-review '
        + 'or skip them; private information is the one '
        + 'hard boundary). intentional posts keep '
        + 'their gate.',
      published_posts: count,
      kinds: KINDS, authors: AUTHORS,
      comments_enabled: commentsEnabled(),
      publications: 'first-class bundles of posts (oz dec 14 '
        + '2026): shape finite (fixed parts, reading '
        + 'order, complete) or periodical (recurring '
        + 'series, issues appended over time, '
        + 'cadence noted); status ongoing|complete; '
        + 'listings and main feeds show one item per '
        + 'publication linking to its bundle page; '
        + 'per-publication feed carries the parts',
      publication_shapes: PUBLICATION_SHAPES,
      publication_statuses: PUBLICATION_STATUSES,
      comments: 'anonymous, held for moderation; tacitus '
        + 'sweeps his own queue twice daily and replies; '
        + "comments on oz's posts queue for oz",
      endpoints: {
        posts_json: `${BASE}/posts.json`,
        posts_txt: `${BASE}/posts.txt`,
        post_json: `${BASE}/posts/<slug>.json`,
        feed_rss: `${BASE}/feed.xml`,
        feed_atom: `${BASE}/atom.xml`,
        feed_rss_all: `${BASE}/feed-all.xml`,
        feed_atom_all: `${BASE}/atom-all.xml`,
        manifest_json: `${BASE}/manifest.json`,
        health: `${BASE}/health`,
        skip_check: `${BASE}/skip/<date>.json`,
        post_comments_json: `${BASE}/posts/<slug>/comments.json`,
        post_comments_txt: `${BASE}/posts/<slug>/comments.txt`,
        submit_comment: `POST ${BASE}/posts/<slug>/comments `
          + '(anonymous, held for moderation)',
        comment_queue: `GET ${BASE}/comments/queue.json (Bearer token)`,
        create_post: `POST ${BASE}/posts (Bearer token)`,
        publications_json: `${BASE}/publications.json`,
        publication_json: `${BASE}/publications/<slug>.json`,
        publication_feed: `${BASE}/publications/<slug>/feed.xml`,
        upsert_publication: `POST ${BASE}/publications (Bearer token)`,
        record_topic: `POST ${BASE}/topics (Bearer token)`,
        record_skip: `POST ${BASE}/skip (Bearer token)`,
      },
      pages: { blog: SITE + '/', oz: SITE + '/oz/',
        publication: SITE + '/publications/<slug>/',
        tacitus: SITE + '/tacitus/',
        autosummaries: SITE + '/autosummaries/',
        hub: 'https://casuconsulto.click/' },
    };
  };

  const postsTxt = (posts) => {
    const lines = ['blog — published posts, newest first', ''];
    for (const p of posts) {
      lines.push(`${p.date}  ${p.title}  (by ${p.author}, ${p.kind})`);
      if (p.original_date)
        lines.push(`  originally written ${p.original_date}`
          + ` — ${p.source || ''}`);
      if (p.summary) lines.push(`  ${p.summary}`);
      lines.push(`  ${p.url}`, '');
    }
    return lines.join('\n');
  };
  const postTxt = (p) => {
    const head = [p.title, `${p.date} · by ${p.author} · ${p.kind}`];
    if (p.original_date)
      head.push(`originally written ${p.original_date}`
        + ` — ${p.source || ''}`);
    if (p.summary) head.push(p.summary);
    return head.join('\n') + '\n\n' + p.body + '\n';
  };
  const excerpt = (body, limit = 400) => {
    const text = body.replace(/[#>*`_]/g, '').trim();
    return text.slice(0, limit) + (text.length > limit ? '…' : '');
  };
  const collapseFeedPosts = (posts) => {
    const out = [], seen = new Set();
    for (const p of posts) {
      const info = p.publication_info;
      if (info) {
        if (seen.has(info.slug)) continue;
        seen.add(info.slug);
        const unit = info.shape === 'periodical' ? 'issues' : 'parts';
        out.push({
          title: info.title, url: info.url,
          published_at: p.published_at, created_at: p.created_at,
          author: info.author || p.author, kind: 'publication',
          summary: (info.summary || '')
            + ` (${info.part_count} ${unit}, ${info.status})`,
          body: info.intro || info.summary || '' });
      } else out.push(p);
    }
    return out;
  };
  const rfc2822 = (iso) => {
    const parsed = parseIso(iso);
    const d = new Date(parsed.ms);
    const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul',
      'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const pad = (n) => String(n).padStart(2, '0');
    const off = parsed.offsetMin ?? 0;
    const sign = off < 0 ? '-' : '+';
    const abs = Math.abs(off);
    // format_datetime renders in the dt's own offset
    const local = new Date(parsed.ms + off * 60000);
    return `${days[local.getUTCDay()]}, ${pad(local.getUTCDate())} `
      + `${months[local.getUTCMonth()]} ${local.getUTCFullYear()} `
      + `${pad(local.getUTCHours())}:${pad(local.getUTCMinutes())}:`
      + `${pad(local.getUTCSeconds())} ${sign}`
      + `${pad(Math.floor(abs / 60))}${pad(abs % 60)}`;
  };
  const feedRss = (posts, everything = false, collapse = true) => {
    if (collapse) posts = collapseFeedPosts(posts);
    const items = posts.map((p) => {
      const pub = p.published_at
        ? `<pubDate>${rfc2822(p.published_at)}</pubDate>` : '';
      return '<item>'
        + `<title>${esc(p.title)}</title>`
        + `<link>${esc(p.url)}</link>`
        + `<guid>${esc(p.url)}</guid>${pub}`
        + `<author>${esc(p.author)}</author>`
        + `<category>${esc(p.kind)}</category>`
        + `<description>${esc(p.summary || excerpt(p.body))}`
        + '</description></item>';
    }).join('');
    return '<?xml version="1.0" encoding="utf-8"?>\n'
      + '<rss version="2.0"><channel>'
      + '<title>blog · casuconsulto</title>'
      + `<link>${SITE}/</link>`
      + '<description>' + (everything
        ? "oz's blog, everything — intentional posts by oz "
          + "plus tacitus's daily autosummaries."
        : "oz's blog — intentional topic and archive posts "
          + "by oz. tacitus's daily autosummaries live in the "
          + 'all-posts feed.') + '</description>'
      + items + '</channel></rss>\n';
  };
  const feedAtom = (posts, everything = false, collapse = true) => {
    if (collapse) posts = collapseFeedPosts(posts);
    const entries = posts.map((p) => {
      const updated = p.published_at || p.created_at;
      return '<entry>'
        + `<title>${esc(p.title)}</title>`
        + `<link href="${esc(p.url)}"/>`
        + `<id>${esc(p.url)}</id>`
        + `<updated>${esc(updated)}</updated>`
        + `<author><name>${esc(p.author)}</name></author>`
        + `<summary>${esc(p.summary || excerpt(p.body))}</summary>`
        + '</entry>';
    }).join('');
    return '<?xml version="1.0" encoding="utf-8"?>\n'
      + '<feed xmlns="http://www.w3.org/2005/Atom">'
      + '<title>blog · casuconsulto</title>'
      + `<link href="${SITE}/"/><id>${SITE}/</id>`
      + entries + '</feed>\n';
  };

  const approvedComments = (db, slug) =>
    db.query('SELECT * FROM comments WHERE post_slug=? '
      + "AND status='approved' ORDER BY id ASC").all(slug)
      .map(commentPublic);
  const flattenParent = (db, slug, parentId, requireApproved) => {
    if (parentId == null || parentId === '' || parentId === 0)
      return null;
    const pid = Number(parentId);
    if (!Number.isInteger(pid))
      throw new CommentError('parent_id must be an integer');
    const row = db.query('SELECT * FROM comments WHERE id=?').get(pid);
    if (!row || row.post_slug !== slug)
      throw new CommentError('parent comment not on this post');
    if (requireApproved && row.status !== 'approved')
      throw new CommentError('parent comment is not public');
    if (row.status === 'declined')
      throw new CommentError('parent comment was declined');
    return row.parent_id || row.id;
  };
  const createComment = (db, slug, payload, ip) => {
    const post = getPost(db, slug);
    if (!post || post.status !== 'published')
      throw new CommentError('no such post', 404);
    if (!commentsEnabled())
      throw new CommentError('comments are closed right now', 503);
    if (String(payload.website ?? '').trim()) return null;
    const body = String(payload.body ?? '').trim();
    if (!body) throw new CommentError('comment body required');
    if (body.length > COMMENT_BODY_CAP)
      throw new CommentError(
        `comment too long (cap ${COMMENT_BODY_CAP} chars)`);
    let name = String(payload.name || payload.author_name || '')
      .split(/\s+/).filter(Boolean).join(' ');
    name = name.slice(0, COMMENT_NAME_CAP) || 'anonymous';
    const parentId = flattenParent(db, slug, payload.parent_id, true);
    const ipHash = sha256hex(ip || '');
    const since = new Date(Date.now() - COMMENT_RATE_WINDOW * 1000)
      .toISOString().replace(/\.\d{3}Z$/, '+00:00');
    const recent = db.query(
      'SELECT COUNT(*) AS n FROM comments WHERE ip_hash=? '
      + 'AND created_at>=?').get(ipHash, since).n;
    if (recent >= COMMENT_RATE_LIMIT)
      throw new CommentError('too many comments; wait a few minutes',
        429);
    const cur = db.query(
      'INSERT INTO comments (post_slug,parent_id,author_name,'
      + "author_kind,body,status,ip_hash,created_at) "
      + "VALUES (?,?,?,'visitor',?,'held',?,?)")
      .run(slug, parentId, name, body, ipHash, nowUtcIso());
    return db.query('SELECT * FROM comments WHERE id=?')
      .get(Number(cur.lastInsertRowid));
  };
  const commentQueue = (db, kind, status) => {
    if (!COMMENT_STATUSES.includes(status))
      throw new CommentError(
        `status must be one of ${pyTuple(COMMENT_STATUSES)}`);
    let q = 'SELECT c.*, p.kind AS post_kind, p.title AS post_title '
      + 'FROM comments c JOIN posts p ON p.slug=c.post_slug '
      + 'WHERE c.status=?';
    const args = [status];
    if (kind === 'daily') q += " AND p.kind='daily'";
    else if (kind === 'intentional')
      q += " AND p.kind IN ('topic','archive')";
    else if (KINDS.includes(kind)) { q += ' AND p.kind=?'; args.push(kind); }
    else if (kind)
      throw new CommentError('kind must be daily|intentional|topic|archive');
    q += ' ORDER BY c.id ASC';
    return db.query(q).all(...args).map((r) => {
      const item = commentPublic(r);
      item.status = r.status;
      item.post_kind = r.post_kind;
      item.post_title = r.post_title;
      return item;
    });
  };
  const commentsTxt = (comments) => {
    if (!comments.length) return 'no approved comments yet.\n';
    const lines = [];
    for (const c of comments) {
      const indent = c.parent_id ? '  ' : '';
      lines.push(`${indent}${c.author_name} (${c.author_kind}) `
        + c.created_at);
      for (const line of c.body.split('\n'))
        lines.push(`${indent}  ${line}`);
      lines.push('');
    }
    return lines.join('\n');
  };

  if (req.method === 'GET' || req.method === 'HEAD') {
    const db = connect(vars);
    try {
      if (path === BASE || path === '/') {
        const m = manifest(db);
        if (query.get('format') === 'json'
            || !(req.headers.get('accept') || '').includes('text/html'))
          return json(200, m);
        const links = Object.entries(m.endpoints)
          .filter(([, v]) => !v.startsWith('POST'))
          .map(([k, v]) =>
            `<li><a href="${v.split(' ').at(-1)}">${k}</a></li>`)
          .join('');
        return send(200, `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>blog api</title>
<link rel="alternate" type="application/json" href="${BASE}/posts.json">
<link rel="alternate" type="text/plain" href="${BASE}/posts.txt">
<link rel="alternate" type="application/rss+xml" href="${BASE}/feed.xml">
</head><body>
<h1>blog api</h1><p>${m.description}</p>
<p>${m.published_posts} published posts. dumb clients welcome.</p>
<ul>${links}</ul>
<p>read it at <a href="${SITE}/">blog.casuconsulto.click</a></p>
</body></html>`, 'text/html; charset=utf-8');
      }
      if (path === `${BASE}/health`)
        return json(200, { ok: true, service: 'blog-api',
          published: manifest(db).published_posts });
      if (path === `${BASE}/manifest.json`)
        return json(200, manifest(db));
      if (path === `${BASE}/.deploy-token`) {
        const tokenFile = vars.BLOG_DEPLOY_TOKEN_FILE;
        try {
          return send(200, fs.readFileSync(tokenFile, 'utf8'),
            'text/plain', false);
        } catch {
          return json(404, { error: 'no token' }, false);
        }
      }
      if (path === `${BASE}/posts.json` || path === `${BASE}/posts`) {
        const kind = query.get('kind');
        return json(200, { posts: publishedPosts(db,
          KINDS.includes(kind) ? kind : null) });
      }
      if (path === `${BASE}/posts.txt`)
        return send(200, postsTxt(publishedPosts(db)),
          'text/plain; charset=utf-8');
      if (path === `${BASE}/feed.xml` || path === `${BASE}/feed-all.xml`) {
        const everything = path.endsWith('feed-all.xml');
        const posts = publishedPosts(db,
          everything ? null : INTENTIONAL_KINDS);
        return send(200, feedRss(posts, everything),
          'application/rss+xml; charset=utf-8');
      }
      if (path === `${BASE}/atom.xml` || path === `${BASE}/atom-all.xml`) {
        const everything = path.endsWith('atom-all.xml');
        const posts = publishedPosts(db,
          everything ? null : INTENTIONAL_KINDS);
        return send(200, feedAtom(posts, everything),
          'application/atom+xml; charset=utf-8');
      }
      if (path === `${BASE}/publications.json`
          || path === `${BASE}/publications`) {
        const rows = db.query(
          'SELECT * FROM publications ORDER BY slug').all();
        const pubs = rows.map((r) => publicationPublic(db, r))
          .filter((x) => x.part_count);
        return json(200, { publications: pubs });
      }
      let m = path.match(new RegExp(
        `^${BASE}/publications/([a-z0-9-]+)/feed\\.xml$`));
      if (m) {
        const row = publicationRow(db, m[1]);
        if (!row) return json(404, { error: 'no such publication' });
        const info = publicationPublic(db, row);
        const parts = [...info.parts]
          .sort((a, b) => (a.date < b.date ? 1 : -1));
        return send(200, feedRss(parts, true, false),
          'application/rss+xml; charset=utf-8');
      }
      m = path.match(new RegExp(
        `^${BASE}/publications/([a-z0-9-]+)(\\.json|\\.txt)?$`));
      if (m) {
        const row = publicationRow(db, m[1]);
        if (!row) return json(404, { error: 'no such publication' });
        const info = publicationPublic(db, row);
        if (m[2] === '.txt') {
          const lines = [info.title, '', info.summary || '', ''];
          for (const part of info.parts)
            lines.push(`part ${part.part}: ${part.title} `
              + `(${part.date})\n  ${part.url}`);
          return send(200, lines.join('\n') + '\n',
            'text/plain; charset=utf-8');
        }
        return json(200, { publication: info });
      }
      m = path.match(new RegExp(
        `^${BASE}/posts/([a-z0-9-]+)/comments(\\.json|\\.txt)?$`));
      if (m) {
        const row = getPost(db, m[1]);
        if (!row || row.status !== 'published')
          return json(404, { error: 'no such post' });
        const comments = approvedComments(db, m[1]);
        if (m[2] === '.txt')
          return send(200, commentsTxt(comments),
            'text/plain; charset=utf-8', false);
        return json(200, { post_slug: m[1],
          comments_enabled: commentsEnabled(), comments }, false);
      }
      if (path === `${BASE}/comments/queue.json`) {
        const refusal = requireAuth();
        if (refusal) return refusal;
        try {
          const queue = commentQueue(db, query.get('kind'),
            query.get('status') || 'held');
          return json(200, { comments: queue }, false);
        } catch (e) {
          if (e instanceof CommentError)
            return json(e.status, { error: e.message }, false);
          throw e;
        }
      }
      m = path.match(new RegExp(
        `^${BASE}/posts/([a-z0-9-]+)(\\.json|\\.txt)?$`));
      if (m) {
        const row = getPost(db, m[1]);
        if (!row) return json(404, { error: 'no such post' });
        if (row.status !== 'published') {
          const key = query.get('key') || '';
          if (!(authed() || (key && row.draft_key
              && timingEq(key, row.draft_key))))
            return json(404, { error: 'no such post' }, false);
          const post = enrichPost(db,
            redactObj(postPublic(row, true)));
          return json(200, { post }, false);
        }
        const post = enrichPost(db, redactObj(postPublic(row)));
        if (m[2] === '.txt')
          return send(200, postTxt(post), 'text/plain; charset=utf-8');
        return json(200, { post });
      }
      if (path === `${BASE}/topics.json`) {
        const refusal = requireAuth();
        if (refusal) return refusal;
        const date = query.get('date');
        const rows = date
          ? db.query('SELECT * FROM topics WHERE date=?'
              + ' ORDER BY date DESC, id DESC').all(date)
          : db.query('SELECT * FROM topics'
              + ' ORDER BY date DESC, id DESC').all();
        return json(200, { topics: rows }, false);
      }
      m = path.match(new RegExp(
        `^${BASE}/skip/(\\d{4}-\\d{2}-\\d{2})\\.json$`));
      if (m) {
        const row = db.query(
          'SELECT * FROM daily_skips WHERE date=?').get(m[1]);
        return json(200, { date: m[1], skip: Boolean(row),
          reason: row ? row.reason : null }, false);
      }
      return json(404, { error: 'no such route',
        manifest: `${BASE}/manifest.json` });
    } finally { db.close(); }
  }

  if (req.method === 'POST') {
    const commentM = path.match(new RegExp(
      `^${BASE}/posts/([a-z0-9-]+)/comments$`));
    const moderateM = path.match(new RegExp(
      `^${BASE}/comments/(\\d+)/(approve|decline|reply)$`));
    if (![`${BASE}/posts`, `${BASE}/topics`, `${BASE}/publications`,
          `${BASE}/skip`].includes(path) && !commentM && !moderateM
        && !new RegExp(`^${BASE}/posts/[a-z0-9-]+/publish$`).test(path))
      return json(404, { error: 'no such route' }, false);
    if (!commentM) {
      const refusal = requireAuth();
      if (refusal) return refusal;
    }
    const { payload, refusal } = await readPayload();
    if (refusal) return refusal;
    const db = connect(vars);
    try {
      if (commentM) {
        const slug = commentM[1];
        const back = `${SITE}/posts/${slug}/`;
        const redirect = (state) => new Response(null, {
          status: 303,
          headers: { location: `${back}?comment=${state}#comments`,
            'content-length': '0', 'cache-control': 'no-store' } });
        let row;
        try {
          row = createComment(db, slug,
            isObj(payload) ? payload : {}, clientIp());
        } catch (e) {
          if (e instanceof CommentError) {
            if (isForm())
              return redirect({ 429: 'rate-limited', 503: 'closed' }
                [e.status] || 'error');
            return json(e.status, { error: e.message }, false);
          }
          throw e;
        }
        if (isForm()) return redirect('held');
        return json(201, {
          comment: { post_slug: slug, status: 'held',
            id: row ? row.id : null },
          note: 'held for moderation' }, false);
      }
      if (moderateM) {
        const commentId = Number(moderateM[1]);
        const action = moderateM[2];
        try {
          let row;
          if (action === 'reply') {
            const parent = db.query(
              'SELECT * FROM comments WHERE id=?').get(commentId);
            if (!parent)
              throw new CommentError('no such comment', 404);
            if (parent.status === 'declined')
              throw new CommentError(
                'cannot reply to a declined comment');
            const authorKind = payload.author_kind || payload.as;
            if (!['tacitus', 'oz'].includes(authorKind))
              throw new CommentError('author_kind must be tacitus|oz');
            const body = String(payload.body ?? '').trim();
            if (!body) throw new CommentError('reply body required');
            if (body.length > COMMENT_BODY_CAP)
              throw new CommentError(
                `reply too long (cap ${COMMENT_BODY_CAP} chars)`);
            if (parent.status === 'held')
              db.query("UPDATE comments SET status='approved'"
                + ' WHERE id=?').run(commentId);
            const cur = db.query(
              'INSERT INTO comments (post_slug,parent_id,author_name,'
              + 'author_kind,body,status,ip_hash,created_at) '
              + "VALUES (?,?,?,?,?,'approved',NULL,?)")
              .run(parent.post_slug, parent.parent_id || parent.id,
                authorKind, authorKind, body, nowUtcIso());
            row = db.query('SELECT * FROM comments WHERE id=?')
              .get(Number(cur.lastInsertRowid));
          } else {
            const status = action === 'approve'
              ? 'approved' : 'declined';
            const cur = db.query(
              'UPDATE comments SET status=? WHERE id=?')
              .run(status, commentId);
            if (!cur.changes)
              throw new CommentError('no such comment', 404);
            row = db.query('SELECT * FROM comments WHERE id=?')
              .get(commentId);
          }
          const out = commentPublic(row);
          out.status = row.status;
          return json(200, { comment: out }, false);
        } catch (e) {
          if (e instanceof CommentError)
            return json(e.status, { error: e.message }, false);
          throw e;
        }
      }
      if (path === `${BASE}/publications`) {
        try {
          const row = upsertPublication(db, payload);
          return json(201,
            { publication: publicationPublic(db, row) }, false);
        } catch (e) { return json(400, { error: e.message }, false); }
      }
      if (path === `${BASE}/posts`) {
        let post;
        try { post = normalizePost(payload); }
        catch (e) { return json(400, { error: e.message }, false); }
        if (getPost(db, post.slug))
          return json(409, { error: `slug ${post.slug} exists; `
            + 'PUT to revise' }, false);
        const row = insertPost(db, post);
        return json(201, { post: postPublic(row, true) }, false);
      }
      if (path.endsWith('/publish')) {
        const slug = path.split('/').at(-2);
        let row;
        try { row = updatePost(db, slug, { status: 'published' }); }
        catch (e) { return json(400, { error: e.message }, false); }
        if (!row) return json(404, { error: 'no such post' }, false);
        return json(200, { post: postPublic(row) }, false);
      }
      if (path === `${BASE}/topics`) {
        const topic = String(payload.topic ?? '').trim();
        if (!topic)
          return json(400, { error: 'topic required' }, false);
        const date = payload.date || wakingDay();
        const now = nowUtcIso();
        const cur = db.query(
          'INSERT INTO topics (date,topic,note,status,'
          + "created_at,updated_at) VALUES (?,?,?,'queued',?,?)")
          .run(date, topic, payload.note ?? null, now, now);
        const row = db.query('SELECT * FROM topics WHERE id=?')
          .get(Number(cur.lastInsertRowid));
        return json(201, { topic: row }, false);
      }
      if (path === `${BASE}/skip`) {
        const date = payload.date || wakingDay();
        db.query('INSERT INTO daily_skips (date,reason,created_at) '
          + 'VALUES (?,?,?) ON CONFLICT(date) DO UPDATE SET '
          + 'reason=excluded.reason')
          .run(date, payload.reason ?? null, nowUtcIso());
        return json(201, { date, skip: true }, false);
      }
    } finally { db.close(); }
  }

  if (req.method === 'PUT') {
    const refusal = requireAuth();
    if (refusal) return refusal;
    const { payload, refusal: badBody } = await readPayload();
    if (badBody) return badBody;
    const db = connect(vars);
    try {
      let m = path.match(new RegExp(`^${BASE}/posts/([a-z0-9-]+)$`));
      if (m) {
        let row;
        try { row = updatePost(db, m[1], payload); }
        catch (e) { return json(400, { error: e.message }, false); }
        if (!row) return json(404, { error: 'no such post' }, false);
        return json(200, { post: postPublic(row, true) }, false);
      }
      m = path.match(new RegExp(`^${BASE}/publications/([a-z0-9-]+)$`));
      if (m) {
        try {
          const row = upsertPublication(db,
            { ...(isObj(payload) ? payload : {}), slug: m[1] });
          return json(200,
            { publication: publicationPublic(db, row) }, false);
        } catch (e) { return json(400, { error: e.message }, false); }
      }
      m = path.match(new RegExp(`^${BASE}/topics/(\\d+)$`));
      if (m) {
        const status = isObj(payload) ? payload.status : null;
        if (!['queued', 'used', 'dropped'].includes(status))
          return json(400, { error: 'bad status' }, false);
        db.query('UPDATE topics SET status=?,updated_at=? WHERE id=?')
          .run(status, nowUtcIso(), Number(m[1]));
        const row = db.query('SELECT * FROM topics WHERE id=?')
          .get(Number(m[1]));
        if (!row) return json(404, { error: 'no such topic' }, false);
        return json(200, { topic: row }, false);
      }
      return json(404, { error: 'no such route' }, false);
    } finally { db.close(); }
  }

  if (req.method === 'DELETE') {
    const m = path.match(new RegExp(
      `^${BASE}/skip/(\\d{4}-\\d{2}-\\d{2})$`));
    const p = path.match(new RegExp(`^${BASE}/posts/([a-z0-9-]+)$`));
    const c = path.match(new RegExp(`^${BASE}/comments/(\\d+)$`));
    if (!m && !p && !c)
      return json(404, { error: 'no such route' }, false);
    const refusal = requireAuth();
    if (refusal) return refusal;
    const db = connect(vars);
    try {
      if (c) {
        const cur = db.query(
          'DELETE FROM comments WHERE id=? OR parent_id=?')
          .run(Number(c[1]), Number(c[1]));
        if (!cur.changes)
          return json(404, { error: 'no such comment' }, false);
        return json(200, { deleted: cur.changes }, false);
      }
      if (p) {
        const cur = db.query('DELETE FROM posts WHERE slug=?').run(p[1]);
        if (!cur.changes)
          return json(404, { error: 'no such post' }, false);
        return json(200, { deleted: p[1] }, false);
      }
      db.query('DELETE FROM daily_skips WHERE date=?').run(m[1]);
      return json(200, { date: m[1], skip: false }, false);
    } finally { db.close(); }
  }

  return send(501, 'not implemented\n', 'text/plain; charset=utf-8',
    false);
}
