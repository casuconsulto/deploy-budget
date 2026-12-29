// digest module (one-process bun estate slice 3): native port
// of digest-api/app.py. daily tech digest editions in sqlite
// (bun:sqlite, same schema/file as the python tenant): public
// reads, bearer-token ingest, upsert by date.
// handler (req, ctx); config from ctx.vars, never the process env.
// routes are inner paths (module host strips /digest).
import fs from 'node:fs';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { esc, innerPath, isPlainObject, isoUtc, jsonRespond,
  respond, safeEqual, unsupportedMethod } from '../_shared.mjs';

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_BODY = 2 * 1024 * 1024;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS editions (
    date TEXT PRIMARY KEY,
    overview TEXT NOT NULL,
    notes TEXT,
    generated_at TEXT NOT NULL,
    ingested_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS stories (
    edition_date TEXT NOT NULL REFERENCES editions(date),
    rank INTEGER NOT NULL,
    title TEXT NOT NULL,
    url TEXT NOT NULL,
    discussion_url TEXT,
    source TEXT NOT NULL,
    points INTEGER,
    comments INTEGER,
    category TEXT NOT NULL,
    summary TEXT NOT NULL,
    key_detail TEXT,
    PRIMARY KEY (edition_date, rank)
);
CREATE TABLE IF NOT EXISTS projects (
    edition_date TEXT NOT NULL REFERENCES editions(date),
    idx INTEGER NOT NULL,
    name TEXT NOT NULL,
    url TEXT,
    description TEXT NOT NULL,
    PRIMARY KEY (edition_date, idx)
);
`;

const json = (status, obj) => jsonRespond(status, obj);

function dbPath(vars) {
  return vars.DIGEST_DB
    || path.join(path.dirname(new URL(import.meta.url).pathname),
      'data', 'digest.db');
}

function connect(vars) {
  const p = dbPath(vars);
  fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
  const db = new Database(p, { create: true });
  db.exec('PRAGMA busy_timeout = 5000');
  db.exec(SCHEMA);
  return db;
}

function str(v, field, required = true) {
  if (v === null || v === undefined) {
    if (required) throw new Error(`${field} is required`);
    return null;
  }
  if (typeof v !== 'string') throw new Error(`${field} must be a string`);
  return v;
}

function intOrNone(v, field) {
  if (v === null || v === undefined) return null;
  if (typeof v === 'boolean' || !Number.isInteger(v))
    throw new Error(`${field} must be an integer or null`);
  return v;
}

export function normalizeEdition(payload) {
  if (isPlainObject(payload) && isPlainObject(payload.edition))
    payload = payload.edition;
  if (!isPlainObject(payload))
    throw new Error('edition must be a json object');
  const date = str(payload.date, 'date');
  if (!DATE_RE.test(date)) throw new Error('date must be YYYY-MM-DD');
  const storiesIn = payload.stories;
  const projectsIn = 'projects' in payload ? payload.projects : [];
  if (!Array.isArray(storiesIn) || !storiesIn.length)
    throw new Error('stories must be a non-empty list');
  if (!Array.isArray(projectsIn))
    throw new Error('projects must be a list');
  const stories = storiesIn.map((s, i) => {
    if (!isPlainObject(s)) throw new Error(`stories[${i}] must be an object`);
    const rank = 'rank' in s ? s.rank : i + 1;
    if (typeof rank === 'boolean' || !Number.isInteger(rank) || rank < 1)
      throw new Error(`stories[${i}].rank must be a positive integer`);
    return {
      rank,
      title: str(s.title, `stories[${i}].title`),
      url: str(s.url, `stories[${i}].url`),
      discussionUrl: str(s.discussionUrl, `stories[${i}].discussionUrl`, false),
      source: str(s.source, `stories[${i}].source`),
      points: intOrNone(s.points, `stories[${i}].points`),
      comments: intOrNone(s.comments, `stories[${i}].comments`),
      category: str(s.category, `stories[${i}].category`),
      summary: str(s.summary, `stories[${i}].summary`),
      keyDetail: str(s.keyDetail, `stories[${i}].keyDetail`, false),
    };
  });
  if (new Set(stories.map((s) => s.rank)).size !== stories.length)
    throw new Error('story ranks must be unique within an edition');
  stories.sort((a, b) => a.rank - b.rank);
  const projects = projectsIn.map((p, i) => {
    if (!isPlainObject(p)) throw new Error(`projects[${i}] must be an object`);
    return {
      name: str(p.name, `projects[${i}].name`),
      url: str(p.url, `projects[${i}].url`, false),
      description: str(p.description, `projects[${i}].description`),
    };
  });
  return {
    date,
    overview: str(payload.overview, 'overview'),
    notes: str(payload.notes, 'notes', false),
    generatedAt: str(payload.generatedAt, 'generatedAt'),
    stories,
    projects,
  };
}

function upsertEdition(db, ed) {
  const existed = db.query('SELECT 1 AS x FROM editions WHERE date=?')
    .get(ed.date);
  const now = isoUtc();
  db.transaction(() => {
    db.query('DELETE FROM stories WHERE edition_date=?').run(ed.date);
    db.query('DELETE FROM projects WHERE edition_date=?').run(ed.date);
    db.query('INSERT INTO editions (date, overview, notes, generated_at,'
      + ' ingested_at) VALUES (?,?,?,?,?)'
      + ' ON CONFLICT(date) DO UPDATE SET overview=excluded.overview,'
      + ' notes=excluded.notes, generated_at=excluded.generated_at,'
      + ' ingested_at=excluded.ingested_at')
      .run(ed.date, ed.overview, ed.notes, ed.generatedAt, now);
    const insStory = db.query('INSERT INTO stories (edition_date, rank,'
      + ' title, url, discussion_url, source, points, comments, category,'
      + ' summary, key_detail) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
    for (const s of ed.stories)
      insStory.run(ed.date, s.rank, s.title, s.url, s.discussionUrl,
        s.source, s.points, s.comments, s.category, s.summary, s.keyDetail);
    const insProject = db.query('INSERT INTO projects (edition_date, idx,'
      + ' name, url, description) VALUES (?,?,?,?,?)');
    ed.projects.forEach((p, i) =>
      insProject.run(ed.date, i, p.name, p.url, p.description));
  })();
  return !existed;
}

function loadEdition(db, date) {
  const row = db.query('SELECT * FROM editions WHERE date=?').get(date);
  if (!row) return null;
  const stories = db.query(
    'SELECT * FROM stories WHERE edition_date=? ORDER BY rank')
    .all(date).map((r) => ({
      rank: r.rank, title: r.title, url: r.url,
      discussionUrl: r.discussion_url, source: r.source,
      points: r.points, comments: r.comments, category: r.category,
      summary: r.summary, keyDetail: r.key_detail,
    }));
  const projects = db.query(
    'SELECT * FROM projects WHERE edition_date=? ORDER BY idx')
    .all(date).map((r) => ({
      name: r.name, url: r.url, description: r.description,
    }));
  return { date: row.date, overview: row.overview, notes: row.notes,
    generatedAt: row.generated_at, stories, projects };
}

function archive(db) {
  return db.query('SELECT e.date, e.overview, e.generated_at,'
    + ' (SELECT COUNT(*) FROM stories s WHERE s.edition_date=e.date)'
    + '   AS story_count,'
    + ' (SELECT COUNT(*) FROM projects p WHERE p.edition_date=e.date)'
    + '   AS project_count'
    + ' FROM editions e ORDER BY e.date DESC').all()
    .map((r) => ({ date: r.date, overview: r.overview,
      generatedAt: r.generated_at, storyCount: r.story_count,
      projectCount: r.project_count }));
}

function latestPayload(db) {
  const arch = archive(db);
  if (!arch.length)
    return { edition: null, previousEdition: null, archive: [] };
  return { edition: loadEdition(db, arch[0].date),
    previousEdition: arch.length > 1 ? loadEdition(db, arch[1].date) : null,
    archive: arch };
}

const MANIFEST = {
  service: 'digest-api',
  description: 'daily tech digest editions; public reads, '
    + 'bearer-token ingest',
  endpoints: {
    'GET /digest/health': 'liveness + edition count/latest date',
    'GET /digest/latest.json': 'dashboard shape {edition, '
      + 'previousEdition, archive}',
    'GET /digest/editions.json': 'archive list, newest first',
    'GET /digest/editions/<YYYY-MM-DD>.json': 'one edition',
    'POST /digest/editions': 'ingest one edition (bearer token), '
      + 'upsert by date',
  },
};

function authorized(req, vars) {
  const token = vars.DIGEST_WRITE_TOKEN || '';
  if (!token) return false;
  return safeEqual(req.headers.get('authorization') || '',
    `Bearer ${token}`);
}

export default async function handler(req, ctx) {
  const vars = ctx.vars || {};
  const { path: p } = innerPath(req);
  if (req.method === 'GET') {
    const db = connect(vars);
    try {
      if (p === '/') {
        if ((req.headers.get('accept') || '').includes('text/html')) {
          const items = Object.entries(MANIFEST.endpoints)
            .map(([k, v]) => `<li><code>${esc(k)}</code> — ${esc(v)}</li>`)
            .join('');
          return respond(200,
            '<!doctype html><title>digest api</title>'
            + '<h1>digest api</h1><p>daily tech digest editions; '
            + `public reads, bearer-token ingest.</p><ul>${items}</ul>`,
            'text/html; charset=utf-8');
        }
        return json(200, MANIFEST);
      }
      if (p === '/health') {
        const arch = archive(db);
        return json(200, { ok: true, service: 'digest-api',
          editions: arch.length,
          latest: arch.length ? arch[0].date : null });
      }
      if (p === '/manifest.json') return json(200, MANIFEST);
      if (p === '/latest.json') {
        const payload = latestPayload(db);
        if (payload.edition === null)
          return json(404, { ok: false, error: 'no editions yet' });
        return json(200, payload);
      }
      if (p === '/editions.json')
        return json(200, { editions: archive(db) });
      if (p === '/.deploy-token') {
        const tokenFile = vars.DEPLOY_TOKEN_FILE
          || path.join(path.dirname(new URL(import.meta.url).pathname),
            '.deploy-token');
        try {
          return respond(200, fs.readFileSync(tokenFile),
            'text/plain; charset=utf-8');
        } catch {
          return json(404, { ok: false, error: 'no deploy token' });
        }
      }
      const m = p.match(/^\/editions\/(\d{4}-\d{2}-\d{2})\.json$/);
      if (m) {
        const ed = loadEdition(db, m[1]);
        if (ed === null)
          return json(404, { ok: false, error: 'no such edition' });
        return json(200, { edition: ed });
      }
      return json(404, { ok: false, error: 'not found' });
    } finally {
      db.close();
    }
  }
  if (req.method === 'POST') {
    if (p !== '/editions')
      return json(404, { ok: false, error: 'not found' });
    if (!authorized(req, vars))
      return json(401, { ok: false, error: 'unauthorized' });
    const body = Buffer.from(await req.arrayBuffer());
    if (body.length <= 0 || body.length > MAX_BODY)
      return json(413, { ok: false, error: 'bad body size' });
    let ed;
    try {
      ed = normalizeEdition(JSON.parse(body.toString('utf8')));
    } catch (e) {
      return json(400, { ok: false, error: e.message });
    }
    const db = connect(vars);
    let created;
    try {
      created = upsertEdition(db, ed);
    } finally {
      db.close();
    }
    return json(created ? 201 : 200, { ok: true, date: ed.date, created,
      storyCount: ed.stories.length, projectCount: ed.projects.length });
  }
  return unsupportedMethod(req.method);
}
