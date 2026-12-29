// registry module (one-process bun estate slice 3): native
// port of registry-api/app.py. site-wide registry: one record
// per project plus categories/stats/now, sqlite (bun:sqlite,
// same schema/file), computed github section cached in-db,
// hub bundle + ssr fragment, bearer-token writes.
// handler (req, ctx); config from ctx.vars, never the process env.
// routes are inner paths (module host strips /registry);
// manifest/fragment links keep the public base, which is
// ctx.vars.REGISTRY_BASE or /registry — the python preview
// tenant served under /registry with prod-base links (named
// diff in tenant-hosts README), and that stays true here
// unless REGISTRY_BASE is set per env.
import fs from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { esc, innerPath, isPlainObject, isoCentral, jsonRespond,
  pyJson, respond, safeEqual, unsupportedMethod } from '../_shared.mjs';

const VERSION = '1.0';
const MAX_BODY_BYTES = 256 * 1024;
const GITHUB_USER = 'casuconsulto'; // the org; /users/<org>/repos serves it
const GITHUB_EXCLUSIONS = ['ozmos-343', '.github'];
const CARD_REPO_RE = /github\.com\/(?:casuconsulto|ozmos343)\/([^/?#]+)/;
const TONES = ['green', 'amber', 'plain'];
const ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS projects (
    id TEXT PRIMARY KEY,
    record_json TEXT NOT NULL,
    visible INTEGER NOT NULL DEFAULT 1,
    sort INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS meta (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS github_overrides (
    repo TEXT PRIMARY KEY,
    description TEXT,
    language TEXT,
    updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS github_cache (
    id INTEGER PRIMARY KEY CHECK (id = 1),
    fetched_at REAL NOT NULL,
    repos_json TEXT NOT NULL
);
`;

const base = (vars) => vars.REGISTRY_BASE || '/registry';
// registry json: ensure_ascii=False, indent=1, no trailing \n
const json = (status, obj, { cache = false, cors = true } = {}) =>
  jsonRespond(status, obj, { ensureAscii: false, trailingNewline: false,
    contentType: 'application/json; charset=utf-8',
    headers: { ...(cors ? { 'access-control-allow-origin': '*' } : {}),
      'cache-control': cache
        ? 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
        : 'no-store' } });
const send = (status, body, ctype, { cache = false, cors = false } = {}) =>
  respond(status, body, ctype,
    { ...(cors ? { 'access-control-allow-origin': '*' } : {}),
      'cache-control': cache
        ? 'public, max-age=60, s-maxage=300, stale-while-revalidate=600'
        : 'no-store' });
const err = (vars, code, msg) =>
  json(code, { error: msg, manifest: `${base(vars)}/manifest.json` });

const here = () => path.dirname(new URL(import.meta.url).pathname);
const dbPath = (vars) => vars.REGISTRY_DB
  || path.join(here(), 'data', 'registry.db');
const seedPath = (vars) => vars.REGISTRY_SEED
  || path.join(here(), 'seed.json');

function connect(vars) {
  const p = dbPath(vars);
  fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
  const db = new Database(p, { create: true });
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  seedIfEmpty(db, vars);
  return db;
}

function seedIfEmpty(db, vars) {
  // first-boot only: any existing record, seed file ignored
  const n = db.query('SELECT COUNT(*) AS c FROM projects').get().c;
  if (n) return;
  const p = seedPath(vars);
  if (!fs.existsSync(p)) return;
  const seed = JSON.parse(fs.readFileSync(p, 'utf8'));
  const ts = isoCentral();
  db.transaction(() => {
    for (const key of ['categories', 'stats', 'now'])
      db.query('INSERT OR REPLACE INTO meta (key, value_json) VALUES (?,?)')
        .run(key, pyJson(seed[key] || []));
    db.query('INSERT OR REPLACE INTO meta (key, value_json)'
      + " VALUES ('seed_updated',?)").run(pyJson(seed.updated || ''));
    db.query('INSERT OR REPLACE INTO meta (key, value_json)'
      + " VALUES ('seeded_at',?)").run(pyJson(ts));
    (seed.projects || []).forEach((rec, i) => {
      db.query('INSERT INTO projects (id, record_json, visible, sort,'
        + ' created_at, updated_at) VALUES (?,?,1,?,?,?)')
        .run(rec.id, pyJson(rec), i, ts, ts);
    });
    for (const [repo, o] of Object.entries(seed.githubOverrides || {}))
      db.query('INSERT INTO github_overrides (repo, description, language,'
        + ' updated_at) VALUES (?,?,?,?)')
        .run(repo, o.description ?? null, o.language ?? null, ts);
  })();
}

function metaGet(db, key, fallback = null) {
  const row = db.query('SELECT value_json FROM meta WHERE key=?').get(key);
  return row ? JSON.parse(row.value_json) : fallback;
}

function visibleProjects(db) {
  return db.query(
    'SELECT * FROM projects WHERE visible=1 ORDER BY sort, id').all()
    .map((row) => ({ ...JSON.parse(row.record_json),
      visible: true, sort: row.sort }));
}

function overridesMap(db) {
  const out = new Map();
  for (const r of db.query('SELECT * FROM github_overrides').all())
    out.set(r.repo, { description: r.description, language: r.language });
  return out;
}

export function cardLinks(rec) {
  if (Array.isArray(rec.links) && rec.links.length) return rec.links;
  return [rec.link, rec.repo].filter((l) => l && l.url);
}

export function computeGithubRows(projects, overrides, repos) {
  const cardRepos = new Set();
  for (const rec of projects)
    for (const link of cardLinks(rec)) {
      const m = CARD_REPO_RE.exec(link.url || '');
      if (m) cardRepos.add(m[1]);
    }
  const rows = repos.filter((r) =>
    (!r.visibility || r.visibility === 'PUBLIC')
    && !cardRepos.has(r.name) && !GITHUB_EXCLUSIONS.includes(r.name));
  rows.sort((a, b) => (b.pushedAt || '').localeCompare(a.pushedAt || ''));
  return rows.map((r) => {
    const o = (overrides instanceof Map ? overrides.get(r.name)
      : overrides[r.name]) || {};
    const language = o.language || r.language;
    return {
      name: r.name,
      language: language ? String(language).toUpperCase() : '',
      description: o.description || r.description || '',
      url: r.url || `https://github.com/${GITHUB_USER}/${r.name}`,
      pushedAt: r.pushedAt || '',
    };
  });
}

export async function fetchGithubRepos() {
  let url = `https://api.github.com/users/${GITHUB_USER}/repos`
    + '?per_page=100&type=owner';
  const repos = [];
  while (url) {
    const resp = await fetch(url, { headers: {
      accept: 'application/vnd.github+json',
      'user-agent': 'registry-api/1.0 (casuconsulto.click)' },
      signal: AbortSignal.timeout(10000) });
    if (!resp.ok) {
      // python urllib raises HTTPError with this str shape
      throw new Error(`HTTP Error ${resp.status}: ${resp.statusText}`);
    }
    const page = await resp.json();
    const link = resp.headers.get('link') || '';
    for (const r of page)
      repos.push({ name: r.name, description: r.description,
        language: r.language, url: r.html_url,
        pushedAt: r.pushed_at || '',
        visibility: r.private ? 'PRIVATE' : 'PUBLIC' });
    const m = /<([^>]+)>;\s*rel="next"/.exec(link);
    url = m ? m[1] : null;
  }
  return repos;
}

// one in-flight github refresh per db (python: per-instance
// lock + cache re-check); keyed by db path so envs don't share
const githubInFlight = new Map();

async function githubState(db, vars, fetcher) {
  const ttl = Number.parseInt(vars.REGISTRY_GITHUB_TTL || '900', 10);
  const read = () => db.query(
    'SELECT * FROM github_cache WHERE id=1').get();
  const fresh = (row) => row && Date.now() / 1000 - row.fetched_at < ttl;
  let row = read();
  if (fresh(row))
    return { repos: JSON.parse(row.repos_json), stale: false,
      fetched_at: row.fetched_at };
  const key = dbPath(vars);
  if (githubInFlight.has(key)) {
    await githubInFlight.get(key).catch(() => {});
    row = read();
    if (fresh(row))
      return { repos: JSON.parse(row.repos_json), stale: false,
        fetched_at: row.fetched_at };
  }
  const run = (async () => {
    try {
      return { repos: await fetcher() };
    } catch (exc) {
      return { error: exc };
    }
  })();
  githubInFlight.set(key, run);
  const { repos, error } = await run;
  githubInFlight.delete(key);
  if (error) {
    row = read();
    if (row)
      return { repos: JSON.parse(row.repos_json), stale: true,
        fetched_at: row.fetched_at, github_error: error.message };
    return { repos: [], stale: true, fetched_at: null,
      github_error: error.message };
  }
  const fetched = Date.now() / 1000;
  db.query('INSERT OR REPLACE INTO github_cache (id, fetched_at,'
    + ' repos_json) VALUES (1,?,?)').run(fetched, pyJson(repos));
  return { repos, stale: false, fetched_at: fetched };
}

async function githubPayload(db, vars, fetcher) {
  const projects = visibleProjects(db);
  const state = await githubState(db, vars, fetcher);
  const rows = computeGithubRows(projects, overridesMap(db), state.repos);
  const payload = { rows, count: rows.length, stale: state.stale };
  if (state.fetched_at)
    payload.fetched_at = isoCentral(new Date(state.fetched_at * 1000));
  if (state.github_error) payload.github_error = state.github_error;
  return payload;
}

function updatedLabel(db) {
  const seededAt = metaGet(db, 'seeded_at');
  const latest = db.query('SELECT MAX(updated_at) AS m FROM ('
    + ' SELECT updated_at FROM projects'
    + ' UNION ALL SELECT updated_at FROM github_overrides)').get().m;
  if (!latest || (seededAt && latest <= seededAt))
    return metaGet(db, 'seed_updated') || '';
  const d = new Date(latest);
  const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul',
    'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  // python strftime %b %-d, %Y on the stored central timestamp:
  // its own wall date, not a re-zoned one
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(latest);
  if (m) return `${months[Number(m[2]) - 1]} ${Number(m[3])}, ${m[1]}`;
  return `${months[d.getMonth()]} ${d.getDate()}, ${d.getFullYear()}`;
}

async function hubBundle(db, vars, fetcher) {
  const gh = await githubPayload(db, vars, fetcher);
  return {
    updated: updatedLabel(db),
    stats: metaGet(db, 'stats', []),
    categories: metaGet(db, 'categories', []),
    projects: visibleProjects(db),
    now: metaGet(db, 'now', []),
    githubOverrides: overridesMap(db),
    githubRows: gh.rows,
    githubStale: gh.stale,
  };
}

// -- validation ------------------------------------------------

function reqStr(rec, key, maxLen) {
  const v = rec[key];
  if (typeof v !== 'string' || !v.trim())
    throw new Error(`${key} is required`);
  if ([...v].length > maxLen)
    throw new Error(`${key} too long (max ${maxLen})`);
  return v;
}

function checkLink(link, where) {
  if (!isPlainObject(link))
    throw new Error(`${where} must be an object with label and url`);
  reqStr(link, 'label', 200);
  const url = reqStr(link, 'url', 1000);
  if (!/^https?:\/\//.test(url))
    throw new Error(`${where}.url must be http(s), got '${url}'`);
}

export function validateProject(rec, pathId, knownCategories) {
  if (!isPlainObject(rec) || !Object.keys(rec).length)
    throw new Error('record must be a json object');
  const rid = reqStr(rec, 'id', 100);
  if (!ID_RE.test(rid)) throw new Error(`id must be a slug, got '${rid}'`);
  if (rid !== pathId)
    throw new Error(`id '${rid}' does not match path id '${pathId}'`);
  reqStr(rec, 'title', 300);
  reqStr(rec, 'status', 300);
  reqStr(rec, 'summary', 4000);
  const cats = rec.categories;
  if (!Array.isArray(cats) || !cats.length
      || !cats.every((c) => typeof c === 'string'))
    throw new Error('categories is required (non-empty list)');
  const unknown = cats.filter((c) => !knownCategories.includes(c));
  if (unknown.length)
    throw new Error('unknown categories '
      + `[${unknown.map((c) => `'${c}'`).join(', ')}]; known: `
      + `[${knownCategories.map((c) => `'${c}'`).join(', ')}]`);
  if (rec.tone !== null && rec.tone !== undefined
      && !TONES.includes(rec.tone))
    throw new Error(`tone must be one of ('green', 'amber', 'plain')`);
  for (const key of ['details', 'tags']) {
    const v = rec[key];
    if (v !== null && v !== undefined
        && (!Array.isArray(v) || !v.every((i) => typeof i === 'string')))
      throw new Error(`${key} must be a list of strings`);
  }
  for (const key of ['link', 'repo'])
    if (rec[key] !== null && rec[key] !== undefined)
      checkLink(rec[key], key);
  if (rec.links !== null && rec.links !== undefined) {
    if (!Array.isArray(rec.links))
      throw new Error('links must be a list');
    rec.links.forEach((link, i) => checkLink(link, `links[${i}]`));
  }
  for (const key of ['featured', 'visible'])
    if (rec[key] !== null && rec[key] !== undefined
        && typeof rec[key] !== 'boolean')
      throw new Error(`${key} must be a boolean`);
  if (rec.sort !== null && rec.sort !== undefined
      && (typeof rec.sort === 'boolean' || !Number.isInteger(rec.sort)))
    throw new Error('sort must be an integer');
  if (rec.searchText !== null && rec.searchText !== undefined
      && typeof rec.searchText !== 'string')
    throw new Error('searchText must be a string');
  return rec;
}

export function validateOverride(payload) {
  if (!isPlainObject(payload) || !Object.keys(payload).length)
    throw new Error('override must be a json object');
  const extra = Object.keys(payload)
    .filter((k) => !['description', 'language'].includes(k)).sort();
  if (extra.length)
    throw new Error('overrides carry description/language only, not '
      + `[${extra.map((k) => `'${k}'`).join(', ')}]`);
  const out = {};
  for (const [key, cap] of [['description', 1000], ['language', 100]]) {
    const v = payload[key];
    if (v !== null && v !== undefined) {
      if (typeof v !== 'string' || [...v].length > cap)
        throw new Error(`${key} must be a string (max ${cap})`);
      out[key] = v;
    }
  }
  if (!Object.keys(out).length) throw new Error('nothing to override');
  return out;
}

// -- rendering -------------------------------------------------

const ARROW_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" '
  + 'stroke="currentColor" stroke-width="2.4" '
  + 'stroke-linecap="round" stroke-linejoin="round" '
  + 'aria-hidden="true"><path d="M7 17 17 7"/>'
  + '<path d="M9 7h8v8"/></svg>';

function catLabels(categories, rec) {
  const labels = Object.fromEntries(
    categories.map((c) => [c.id, c.label]));
  return (rec.categories || []).map((c) => labels[c] ?? c);
}

function searchText(categories, rec) {
  if (rec.searchText) return rec.searchText;
  const links = cardLinks(rec);
  const parts = [rec.title, rec.status, rec.summary,
    ...(rec.details || []), ...(rec.tags || []),
    ...catLabels(categories, rec)];
  if (links.length) parts.push(links[0].label);
  if (links.some((l) => CARD_REPO_RE.test(l.url || '')))
    parts.push('source github');
  return parts.filter(Boolean).join(' ').toLowerCase();
}

function badge(rec, indent) {
  const symbol = rec.tone === 'green' ? '● '
    : rec.tone === 'amber' ? '◆ ' : '◇ ';
  const cls = 'badge' + (rec.tone === 'amber' ? ' amber'
    : rec.tone === 'plain' ? ' plain' : '');
  return `${indent}<span class="${cls}">${esc(symbol + (rec.status || ''))}</span>`;
}

function tags(rec, indent) {
  return [indent + '<div class="tags">',
    ...(rec.tags || []).map((t) => `${indent}  <span class="tag">${esc(t)}</span>`),
    indent + '</div>'];
}

function linkHtml(link, indent) {
  if (!link || !link.url) return null;
  return `${indent}<a class="proj-link" href="${esc(link.url)}" `
    + `target="_blank" rel="noopener">${ARROW_SVG}${esc(link.label)}</a>`;
}

function renderCard(categories, rec, num) {
  const lines = [
    '      <article class="card" data-card="" '
      + `data-cat="${esc((rec.categories || []).join(' '))}" `
      + `data-search="${esc(searchText(categories, rec))}">`,
    '        <div class="card-top">',
    badge(rec, '          '),
    `          <span class="num">${String(num).padStart(2, '0')}</span>`,
    '        </div>',
    `        <h3>${esc(rec.title)}</h3>`,
    `        <p>${esc(rec.summary)}</p>`,
    '        <div class="detail">',
  ];
  for (const d of rec.details || []) lines.push(`          <p>${esc(d)}</p>`);
  for (const link of cardLinks(rec)) {
    const rendered = linkHtml(link, '          ');
    if (rendered) lines.push(rendered);
  }
  lines.push(...tags(rec, '          '), '        </div>', '      </article>');
  return lines;
}

function renderFeatured(categories, rec) {
  const lines = [
    '      <article class="featured" data-card="" '
      + `data-cat="${esc((rec.categories || []).join(' '))}" `
      + `data-search="${esc(searchText(categories, rec))}">`,
    '        <div>',
    badge(rec, '          '),
    `          <h3>${esc(rec.title)}</h3>`,
    `          <p>${esc(rec.summary)}</p>`,
  ];
  for (const d of rec.details || []) lines.push(`          <p>${esc(d)}</p>`);
  for (const link of cardLinks(rec)) {
    const rendered = linkHtml(link, '          ');
    if (rendered) lines.push(rendered);
  }
  lines.push(...tags(rec, '          '), '        </div>', '        <div>',
    '          <ul class="fact-list" aria-label="Project facts">',
    `            <li><b>Status</b><span>${esc(rec.status)}</span></li>`,
    '            <li><b>Filed under</b><span>'
      + `${esc(catLabels(categories, rec).join(', '))}</span></li>`,
    '            <li><b>Contains</b><span>'
      + `${esc((rec.tags || []).join(' · '))}</span></li>`,
    '          </ul>', '        </div>', '      </article>');
  return lines;
}

function hubCardsFragment(db, vars) {
  const categories = metaGet(db, 'categories', []);
  const projects = visibleProjects(db);
  const b = base(vars);
  const lines = ['<section class="registry-hub-cards" '
    + 'data-registry-fragment="hub-cards" data-version="1">'];
  projects.forEach((rec, i) => {
    lines.push(...(rec.featured ? renderFeatured(categories, rec)
      : renderCard(categories, rec, i + 1)));
  });
  lines.push(`  <p><small>from the <a href="${b}">registry</a> · `
    + `<a href="${b}/projects.json">projects json</a> · `
    + `<a href="${b}/projects.txt">projects txt</a> · `
    + `<a href="${b}/hub.json">hub bundle</a></small></p>`);
  lines.push('</section>');
  return lines.join('\n') + '\n';
}

function projectsTxt(projects) {
  const lines = [`registry projects — ${projects.length} visible`, ''];
  for (const rec of projects) {
    lines.push(`${rec.title} [${rec.id}]`);
    lines.push(`  ${rec.status || ''} · ${(rec.categories || []).join(', ')}`);
    lines.push(`  ${rec.summary || ''}`);
    for (const link of cardLinks(rec))
      lines.push(`  ${link.label}: ${link.url}`);
    lines.push('');
  }
  return lines.join('\n');
}

function githubTxt(payload) {
  const lines = [`github rows — ${payload.count} computed`
    + (payload.stale ? ' (stale: last-good snapshot)' : ''), ''];
  for (const r of payload.rows) {
    lines.push(`${r.name} [${r.language}] ${r.pushedAt}`);
    if (r.description) lines.push(`  ${r.description}`);
    lines.push(`  ${r.url}`);
  }
  return lines.join('\n') + '\n';
}

// -- http ------------------------------------------------------

function manifest(db, vars) {
  const b = base(vars);
  return {
    service: 'registry',
    version: VERSION,
    description: 'the site-wide registry for casuconsulto.click: '
      + 'one record per project, readable by every property, '
      + 'writable by its owner. the hub is consumer #1, not the '
      + 'landlord.',
    projects: visibleProjects(db).length,
    categories: metaGet(db, 'categories', []).map((c) => c.id),
    updated: updatedLabel(db),
    endpoints: {
      projects_json: `${b}/projects.json`,
      projects_txt: `${b}/projects.txt`,
      project_json: `${b}/projects/<id>.json`,
      project_txt: `${b}/projects/<id>.txt`,
      github_json: `${b}/github.json`,
      github_txt: `${b}/github.txt`,
      hub_json: `${b}/hub.json`,
      categories_json: `${b}/categories.json`,
      now_json: `${b}/now.json`,
      hub_cards_fragment: `${b}/fragments/hub-cards.html`,
      hub_cards_fragment_v1: `${b}/v1/fragments/hub-cards.html`,
      health: `${b}/health`,
    },
  };
}

async function get(db, vars, fetcher, req, p, url) {
  const b = base(vars);
  const fmt = url.searchParams.get('format') || '';
  if (p === '/.deploy-token') {
    const tokenFile = vars.REGISTRY_DEPLOY_TOKEN_FILE
      || path.join(here(), '.deploy-token');
    if (fs.existsSync(tokenFile) && fs.statSync(tokenFile).isFile())
      return send(200, fs.readFileSync(tokenFile, 'utf8').trim() + '\n',
        'text/plain; charset=utf-8', { cors: true });
    return err(vars, 404, 'no deploy token');
  }
  if (p === '/health') {
    const n = db.query(
      'SELECT COUNT(*) AS c FROM projects WHERE visible=1').get().c;
    return json(200, { ok: true, service: 'registry', projects: n });
  }
  if (p === '/' || p === '/manifest.json') {
    const m = manifest(db, vars);
    const wantsHtml = (req.headers.get('accept') || '').includes('text/html')
      && p === '/' && fmt !== 'json' && fmt !== 'txt';
    if (wantsHtml) {
      const links = Object.entries(m.endpoints)
        .map(([k, v]) => `<li><a href="${esc(v.split(' ')[0])}">${esc(k)}</a></li>`)
        .join('\n');
      const page = '<!doctype html><html><head><meta charset=utf-8>'
        + '<title>registry</title>'
        + '<link rel="alternate" type="application/json" '
        + `href="${b}/manifest.json">`
        + '<link rel="alternate" type="text/plain" '
        + `href="${b}/projects.txt"></head><body>`
        + '<h1>registry</h1>'
        + `<p>${esc(m.description)}</p>`
        + `<p>${m.projects} projects, updated ${esc(m.updated)}. `
        + 'counts computed, never hand-bumped; we have seen where '
        + 'that road goes and it goes stale within a day.</p>'
        + `<ul>${links}</ul></body></html>`;
      return send(200, page, 'text/html; charset=utf-8',
        { cache: true, cors: true });
    }
    if (fmt === 'txt') {
      const body = `registry — ${m.description}\n`
        + `${m.projects} projects, updated ${m.updated}\n\n`
        + Object.entries(m.endpoints)
          .map(([k, v]) => `${k}: ${v}`).join('\n') + '\n';
      return send(200, body, 'text/plain; charset=utf-8',
        { cache: true, cors: true });
    }
    return json(200, m, { cache: true });
  }
  if (['/projects.json', '/projects.txt', '/projects'].includes(p)) {
    const projects = visibleProjects(db);
    if (p.endsWith('.txt') || fmt === 'txt')
      return send(200, projectsTxt(projects),
        'text/plain; charset=utf-8', { cache: true, cors: true });
    const counts = new Map();
    for (const rec of projects)
      for (const c of rec.categories || [])
        counts.set(c, (counts.get(c) || 0) + 1);
    return json(200, { projects, count: projects.length,
      category_counts: counts, updated: updatedLabel(db) },
      { cache: true });
  }
  let m = /^\/projects\/([a-z0-9][a-z0-9-]*)\.(json|txt)$/.exec(p);
  if (m) {
    const [, pid, ext] = m;
    const row = db.query(
      'SELECT * FROM projects WHERE id=? AND visible=1').get(pid);
    if (!row) return err(vars, 404, `no such project: ${pid}`);
    const rec = { ...JSON.parse(row.record_json),
      visible: true, sort: row.sort };
    if (ext === 'txt' || fmt === 'txt')
      return send(200, projectsTxt([rec]),
        'text/plain; charset=utf-8', { cache: true, cors: true });
    return json(200, rec, { cache: true });
  }
  if (['/github.json', '/github.txt', '/github'].includes(p)) {
    const payload = await githubPayload(db, vars, fetcher);
    if (p.endsWith('.txt') || fmt === 'txt')
      return send(200, githubTxt(payload),
        'text/plain; charset=utf-8', { cache: true, cors: true });
    return json(200, payload, { cache: true });
  }
  if (p === '/hub.json')
    return json(200, await hubBundle(db, vars, fetcher), { cache: true });
  if (['/categories.json', '/categories.txt', '/categories'].includes(p)) {
    const cats = metaGet(db, 'categories', []);
    if (p.endsWith('.txt') || fmt === 'txt')
      return send(200,
        cats.map((c) => `${c.id}: ${c.label}`).join('\n') + '\n',
        'text/plain; charset=utf-8', { cache: true, cors: true });
    return json(200, { categories: cats }, { cache: true });
  }
  if (['/now.json', '/now.txt', '/now'].includes(p)) {
    const now = metaGet(db, 'now', []);
    if (p.endsWith('.txt') || fmt === 'txt')
      return send(200, now.map((r) => `${r.label || ''}: ${r.title || ''}\n`
        + `${r.text || ''}`).join('\n\n') + '\n',
        'text/plain; charset=utf-8', { cache: true, cors: true });
    return json(200, { now }, { cache: true });
  }
  if (p === '/fragments/hub-cards.html'
      || p === '/v1/fragments/hub-cards.html')
    return send(200, hubCardsFragment(db, vars),
      'text/html; charset=utf-8', { cache: true, cors: true });
  return err(vars, 404, 'no such route');
}

// true/false, or null when writes are not configured
function authed(req, vars) {
  const token = vars.REGISTRY_WRITE_TOKEN;
  if (!token) return null;
  const auth = req.headers.get('authorization') || '';
  const supplied = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return Boolean(supplied) && safeEqual(supplied, token);
}

function writeInner(db, vars, method, p, payload) {
  let m = /^\/projects\/([a-z0-9][a-z0-9-]*)$/.exec(p);
  if (m && method === 'PUT') {
    const pid = m[1];
    const known = metaGet(db, 'categories', []).map((c) => c.id);
    const rec = validateProject(payload, pid, known);
    const row = db.query('SELECT * FROM projects WHERE id=?').get(pid);
    const ts = isoCentral();
    let sort = rec.sort;
    if (sort === null || sort === undefined)
      sort = row ? row.sort : db.query(
        'SELECT COALESCE(MAX(sort),-1)+1 AS n FROM projects').get().n;
    const visible = rec.visible === false ? 0 : 1;
    const stored = Object.fromEntries(Object.entries(rec)
      .filter(([k]) => k !== 'visible' && k !== 'sort'));
    db.query('INSERT INTO projects (id, record_json, visible, sort,'
      + ' created_at, updated_at) VALUES (?,?,?,?,?,?)'
      + ' ON CONFLICT(id) DO UPDATE SET record_json=excluded.record_json,'
      + ' visible=excluded.visible, sort=excluded.sort,'
      + ' updated_at=excluded.updated_at')
      .run(pid, pyJson(stored), visible, sort,
        row ? row.created_at : ts, ts);
    return json(row ? 200 : 201, {
      recorded: { ...stored, visible: Boolean(visible), sort },
      confirmation: `project ${pid} recorded`,
    }, { cors: false });
  }
  if (m && method === 'DELETE') {
    const pid = m[1];
    const cur = db.query(
      'UPDATE projects SET visible=0, updated_at=? WHERE id=?')
      .run(isoCentral(), pid);
    if (!cur.changes) return err(vars, 404, `no such project: ${pid}`);
    return json(200, {
      confirmation: `project ${pid} hidden (soft delete; `
        + 'the record survives)',
    }, { cors: false });
  }
  m = new RegExp(`^/github-overrides/(${REPO_RE.source.slice(1, -1)})$`)
    .exec(p);
  if (m && method === 'PUT') {
    const repo = m[1];
    const override = validateOverride(payload);
    const row = db.query(
      'SELECT * FROM github_overrides WHERE repo=?').get(repo);
    const description = 'description' in override ? override.description
      : (row ? row.description : null);
    const language = 'language' in override ? override.language
      : (row ? row.language : null);
    db.query('INSERT OR REPLACE INTO github_overrides (repo, description,'
      + ' language, updated_at) VALUES (?,?,?,?)')
      .run(repo, description, language, isoCentral());
    return json(200, {
      recorded: { repo, description, language },
      confirmation: `github override for ${repo} recorded`,
    }, { cors: false });
  }
  return err(vars, 404, 'no such route');
}

export default async function handler(req, ctx) {
  const vars = ctx.vars || {};
  // ctx.githubFetcher: test seam only; module host never sets it
  const fetcher = ctx.githubFetcher || fetchGithubRepos;
  const { url, path: p } = innerPath(req);
  if (req.method === 'GET' || req.method === 'HEAD') {
    const db = connect(vars);
    try {
      const res = await get(db, vars, fetcher, req, p, url);
      return req.method === 'HEAD'
        ? new Response(null, { status: res.status, headers: res.headers })
        : res;
    } finally {
      db.close();
    }
  }
  if (req.method === 'PUT' || req.method === 'DELETE') {
    const auth = authed(req, vars);
    if (auth === null) return err(vars, 503, 'writes not configured');
    if (!auth) return err(vars, 401, 'bearer token required');
    let payload = {};
    if (req.method === 'PUT') {
      const body = Buffer.from(await req.arrayBuffer());
      try {
        if (body.length > MAX_BODY_BYTES)
          throw new Error('body too large');
        payload = JSON.parse(body.length ? body.toString('utf8') : '{}');
      } catch (e) {
        return err(vars, 400, e.message);
      }
    }
    const db = connect(vars);
    try {
      return writeInner(db, vars, req.method, p, payload);
    } catch (e) {
      return err(vars, 400, e.message);
    } finally {
      db.close();
    }
  }
  return unsupportedMethod(req.method);
}
