// cads native bun module (one-process bun estate slice 4):
// port of cads-api app.py + capture.py registry/confirmation.
// the battery: eight dimensions 0-10 + PEMS, entries in
// sqlite rendered on demand, public reads redacted at serve
// time (../_shared/redact.js), token guards writes only.
// config from ctx.vars: CADS_DB, CADS_WRITE_TOKEN,
// CADS_DEPLOY_TOKEN_FILE. schema/migrations identical to
// app.py so the python tenant stays a working rollback on
// the same db. routes arrive stripped of /cads; BASE is
// reconstructed so routing and links match app.py verbatim.
import fs from 'node:fs';
import { jsonRes, textRes, pyJson, bearer, timingEq, parseJson,
  openDb, tableCols, csvText, sha256hex } from '../_shared/http.js';
import { redactObj } from '../_shared/redact.js';
import { parseIso, isoformatParsed, centralDate, centralTime,
  nowCentralIso, nowUtcIso } from '../_shared/tz.js';

const BASE = '/cads';
const PEMS_NAMES = ['Physical', 'Emotional', 'Mental', 'Spiritual'];
const REGISTRY = [
  { name: 'Cravings', emoji: '💉', ascii: 'C', pair: 'Satisfaction',
    polarity: 'negative', column: 'cravings', label: 'craving' },
  { name: 'Anxiety', emoji: '😬', ascii: 'A', pair: 'Comfort',
    polarity: 'negative', column: 'anxiety', label: 'anxiety' },
  { name: 'Depression', emoji: '😔', ascii: 'D', pair: 'Inspiration',
    polarity: 'negative', column: 'depression', label: 'depression' },
  { name: 'Discontent', emoji: '⏭️', ascii: 'S', pair: 'Contentment',
    polarity: 'negative', column: 'skip', label: 'discontent' },
  { name: 'Satisfaction', emoji: '😌', ascii: null, pair: 'Cravings',
    polarity: 'positive', column: 'satisfaction', label: 'satisfaction' },
  { name: 'Comfort', emoji: '🫠', ascii: null, pair: 'Anxiety',
    polarity: 'positive', column: 'comfort', label: 'comfort' },
  { name: 'Inspiration', emoji: '✨', ascii: null, pair: 'Depression',
    polarity: 'positive', column: 'inspiration', label: 'inspiration' },
  { name: 'Contentment', emoji: '▶️', ascii: null, pair: 'Discontent',
    polarity: 'positive', column: 'contentment', label: 'contentment' },
];
const DIM_NAMES = REGISTRY.map((d) => d.name);
const DIMENSIONS = Object.fromEntries(
  REGISTRY.filter((d) => d.ascii).map((d) => [d.ascii, d.name]));
const LEGACY_NAMES = { Skip: 'Discontent', skip: 'Discontent' };
const LEGEND = REGISTRY.map((d) => `${d.emoji} ${d.label}`).join(' · ');
const DEFINITIONS = {
  Cravings: '0-10 (💉)',
  Anxiety: '0-10 (😬)',
  Depression: '0-10 (😔)',
  Discontent: "0-10, desire to change the way i'm feeling (⏭️); "
    + 'named skip dec 11-14 2026, renamed discontent dec 14',
  Satisfaction: "0-10 (😌), craving's inverse",
  Comfort: "0-10 (🫠), anxiety's inverse",
  Inspiration: "0-10 (✨), depression's inverse",
  Contentment: "0-10 (▶️), discontent's inverse",
};
const DEFAULT_MEASURES = {
  battery: REGISTRY.map((d) => ({ name: d.name, emoji: d.emoji,
    label: d.label, polarity: d.polarity, pair: d.pair,
    ascii: d.ascii, definition: DEFINITIONS[d.name] })),
  legend: LEGEND,
  CADS: {
    Cravings: '0-10 (💉)', Anxiety: '0-10 (😬)',
    Depression: '0-10 (😔)', Discontent: DEFINITIONS.Discontent,
    Skip: DEFINITIONS.Discontent, Satisfaction: '0-10 (😌)',
    Comfort: '0-10 (🫠)', Inspiration: '0-10 (✨)',
    Contentment: '0-10 (▶️)',
  },
  PEMS: Object.fromEntries(PEMS_NAMES.map((n) => [n, 'freeform'])),
  process: 'freeform note, only when he writes about something '
    + 'to process alongside his answers',
};
const SCHEMA = `
CREATE TABLE IF NOT EXISTS entries (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    date TEXT NOT NULL,
    cravings INTEGER, anxiety INTEGER, depression INTEGER, skip INTEGER,
    satisfaction INTEGER, comfort INTEGER,
    inspiration INTEGER, contentment INTEGER,
    pems_json TEXT, process TEXT, note TEXT,
    extra_json TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS entries_ts ON entries(timestamp);
CREATE TABLE IF NOT EXISTS problems (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id INTEGER NOT NULL REFERENCES entries(id),
    problem_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS measures (
    key TEXT PRIMARY KEY,
    value_json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS lifelog (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    timestamp TEXT NOT NULL,
    date TEXT NOT NULL,
    entry_json TEXT NOT NULL,
    dedupe_key TEXT NOT NULL UNIQUE,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS lifelog_ts ON lifelog(timestamp);
CREATE TABLE IF NOT EXISTS journal_revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    entry_id INTEGER NOT NULL REFERENCES entries(id),
    action TEXT NOT NULL,
    previous_process TEXT, previous_note TEXT,
    new_process TEXT, related_entry_id INTEGER,
    created_at TEXT NOT NULL
);
`;

function connect(vars) {
  const db = openDb(vars.CADS_DB);
  db.exec(SCHEMA);
  const cols = tableCols(db, 'entries');
  for (const col of ['satisfaction', 'comfort', 'inspiration',
                     'contentment'])
    if (!cols.has(col))
      db.exec(`ALTER TABLE entries ADD COLUMN ${col} INTEGER`);
  if (db.query('SELECT COUNT(*) AS n FROM measures').get().n === 0)
    db.query("INSERT INTO measures VALUES ('measures', ?)")
      .run(pyJson(DEFAULT_MEASURES));
  return db;
}

const isObj = (v) => v !== null && typeof v === 'object'
  && !Array.isArray(v);

function normalizeEntry(payload) {
  if (!isObj(payload)) throw new Error('entry must be a json object');
  const scores = Object.fromEntries(DIM_NAMES.map((n) => [n, null]));
  const sources = [];
  for (const key of ['CADS', 'CAD', 'scores'])
    if (isObj(payload[key])) sources.push(payload[key]);
  sources.push(payload);
  for (const src of sources) {
    for (const name of DIM_NAMES)
      if (src[name] != null) scores[name] = src[name];
    for (const [legacy, name] of Object.entries(LEGACY_NAMES))
      if (src[legacy] != null) scores[name] = src[legacy];
    for (const [letter, name] of Object.entries(DIMENSIONS))
      if (src[letter] != null) scores[name] = src[letter];
  }
  for (const [name, value] of Object.entries(scores)) {
    if (value === null) continue;
    if (typeof value !== 'number' || !Number.isInteger(value))
      throw new Error(`${name} must be an integer 0-10`);
    if (value < 0 || value > 10)
      throw new Error(`${name}=${value} is outside 0-10`);
  }
  let pems = payload.PEMS || payload.pems || {};
  if (!isObj(pems)) throw new Error('PEMS must be an object');
  pems = Object.fromEntries(Object.entries(pems)
    .filter(([k, v]) => PEMS_NAMES.includes(k) && v));
  const process = payload.process || null;
  const note = payload.note || null;
  if (!Object.values(scores).some((v) => v !== null)
      && !Object.keys(pems).length && !process)
    throw new Error('entry has no scores, PEMS, or process — '
      + 'nothing to record');
  let timestamp, ms;
  if (payload.timestamp) {
    const parsed = parseIso(String(payload.timestamp).replace('Z', 'Z'));
    if (!parsed)
      throw new Error(`Invalid isoformat string: '${payload.timestamp}'`);
    timestamp = isoformatParsed(parsed);
    ms = parsed.ms;
  } else {
    timestamp = nowCentralIso();
    ms = Date.now();
  }
  const known = new Set(['CADS', 'CAD', 'scores', 'PEMS', 'pems',
    'process', 'note', 'timestamp', 'date', 'time', 'problems',
    ...DIM_NAMES, ...Object.keys(DIMENSIONS),
    ...Object.keys(LEGACY_NAMES)]);
  const extra = Object.fromEntries(Object.entries(payload)
    .filter(([k]) => !known.has(k)));
  for (const key of ['CADS', 'CAD'])
    if (isObj(payload[key]))
      for (const [k, v] of Object.entries(payload[key]))
        if (!DIM_NAMES.includes(k) && !(k in DIMENSIONS)
            && !(k in LEGACY_NAMES))
          extra[k] = v;
  const problems = payload.problems || [];
  if (!Array.isArray(problems)) throw new Error('problems must be a list');
  return { timestamp, date: centralDate(ms), time: centralTime(ms),
    scores, pems: Object.keys(pems).length ? pems : null,
    process, note, extra: Object.keys(extra).length ? extra : null,
    problems };
}

function insertEntry(db, entry) {
  const cur = db.query(
    'INSERT INTO entries (timestamp, date, cravings, anxiety,'
    + ' depression, skip, satisfaction, comfort, inspiration,'
    + ' contentment, pems_json, process, note, extra_json,'
    + ' created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(entry.timestamp, entry.date,
      entry.scores.Cravings, entry.scores.Anxiety,
      entry.scores.Depression, entry.scores.Discontent,
      entry.scores.Satisfaction, entry.scores.Comfort,
      entry.scores.Inspiration, entry.scores.Contentment,
      entry.pems ? pyJson(entry.pems) : null,
      entry.process, entry.note,
      entry.extra ? pyJson(entry.extra) : null,
      nowUtcIso());
  const entryId = Number(cur.lastInsertRowid);
  for (const problem of entry.problems)
    db.query('INSERT INTO problems (entry_id, problem_json) VALUES (?,?)')
      .run(entryId, pyJson(problem));
  return entryId;
}

function entryPublic(row, problems) {
  const parsed = parseIso(row.timestamp);
  const out = {
    id: row.id,
    timestamp: row.timestamp,
    date: row.date,
    time: centralTime(parsed.ms),
    scores: Object.fromEntries(
      REGISTRY.map((d) => [d.name, row[d.column]])),
    CADS: { Cravings: row.cravings, Anxiety: row.anxiety,
      Depression: row.depression, Skip: row.skip,
      Discontent: row.skip },
  };
  if (row.pems_json) out.PEMS = JSON.parse(row.pems_json);
  if (row.process) out.process = row.process;
  if (row.note) out.note = row.note;
  if (row.extra_json) Object.assign(out, JSON.parse(row.extra_json));
  if (problems.length) out.problems = problems;
  return out;
}

function allEntries(db) {
  const problems = {};
  for (const p of db.query(
      'SELECT entry_id, problem_json FROM problems ORDER BY id').all())
    (problems[p.entry_id] ||= []).push(JSON.parse(p.problem_json));
  const rows = db.query(
    'SELECT * FROM entries ORDER BY timestamp, id').all();
  return redactObj(rows.map((r) => entryPublic(r, problems[r.id] || [])));
}

function auditJournal(db, entryId, action, prevProcess, prevNote,
                      newProcess, relatedEntryId = null) {
  db.query('INSERT INTO journal_revisions (entry_id, action,'
    + ' previous_process, previous_note, new_process,'
    + ' related_entry_id, created_at) VALUES (?,?,?,?,?,?,?)')
    .run(entryId, action, prevProcess, prevNote, newProcess,
      relatedEntryId, nowUtcIso());
}

function attachJournal(db, entryId, process, noteMarker) {
  const row = db.query('SELECT * FROM entries WHERE id=?').get(entryId);
  if (!row) return false;
  auditJournal(db, entryId, 'attach', row.process, row.note, process);
  if (noteMarker === undefined)
    db.query('UPDATE entries SET process=? WHERE id=?')
      .run(process, entryId);
  else
    db.query('UPDATE entries SET process=?, note=? WHERE id=?')
      .run(process, noteMarker, entryId);
  return true;
}

function mergeJournal(db, targetId, sourceId) {
  if (targetId === sourceId)
    throw new Error('cannot merge an entry into itself');
  const target = db.query('SELECT * FROM entries WHERE id=?').get(targetId);
  const source = db.query('SELECT * FROM entries WHERE id=?').get(sourceId);
  if (!target || !source) return null;
  const extra = source.extra_json ? JSON.parse(source.extra_json) : {};
  if (extra.merged_into === targetId && target.process)
    return 'already_merged';
  if (!source.process)
    throw new Error('source entry has no journal to merge');
  if (target.process && target.process !== source.process)
    throw new Error('target already has a different journal; '
      + 'refusing to clobber');
  auditJournal(db, targetId, 'merge_in', target.process, target.note,
    source.process, sourceId);
  auditJournal(db, sourceId, 'merge_out', source.process, source.note,
    null, targetId);
  db.query('UPDATE entries SET process=? WHERE id=?')
    .run(source.process, targetId);
  Object.assign(extra, { merged_into: targetId, tombstone: true,
    merged_at: nowUtcIso() });
  db.query('UPDATE entries SET process=NULL, note=?, extra_json=?'
    + ' WHERE id=?').run(
    `journal merged into entry ${targetId} `
    + `(discourse SPEC 3.10); tombstone kept, audit trail `
    + `authenticated at /cads/entries/${sourceId}/journal/revisions`,
    pyJson(extra), sourceId);
  return 'merged';
}

function normalizeLifelog(payload) {
  if (!isObj(payload))
    throw new Error('lifelog entry must be a json object');
  if (!(payload.body || payload.summary || payload.title))
    throw new Error('lifelog entry has no body/summary/title');
  let timestamp, ms;
  if (payload.timestamp) {
    const parsed = parseIso(String(payload.timestamp));
    if (!parsed)
      throw new Error(`Invalid isoformat string: '${payload.timestamp}'`);
    timestamp = isoformatParsed(parsed);
    ms = parsed.ms;
  } else {
    timestamp = nowCentralIso();
    ms = Date.now();
  }
  const entry = { ...payload, timestamp };
  entry.date ??= centralDate(ms);
  entry.time ??= centralTime(ms);
  return entry;
}

// python json.dumps(sort_keys=True) for the dedupe canonical
function sortKeysJson(v) {
  if (Array.isArray(v)) return v.map(sortKeysJson);
  if (isObj(v))
    return Object.fromEntries(Object.keys(v).sort()
      .map((k) => [k, sortKeysJson(v[k])]));
  return v;
}

function insertLifelog(db, entry) {
  const canonical = pyJson(sortKeysJson(entry), { ensureAscii: false });
  const key = entry.timestamp + ':' + sha256hex(canonical);
  const cur = db.query(
    'INSERT OR IGNORE INTO lifelog'
    + ' (timestamp, date, entry_json, dedupe_key, created_at)'
    + ' VALUES (?,?,?,?,?)')
    .run(entry.timestamp, entry.date, canonical, key, nowUtcIso());
  return cur.changes > 0;
}

function allLifelog(db) {
  const rows = db.query(
    'SELECT entry_json FROM lifelog ORDER BY timestamp, id').all();
  return redactObj(rows.map((r) => JSON.parse(r.entry_json)));
}

function getMeasures(db) {
  const row = db.query(
    "SELECT value_json FROM measures WHERE key='measures'").get();
  return row ? JSON.parse(row.value_json) : DEFAULT_MEASURES;
}

function latest(db) {
  const out = {};
  for (const d of REGISTRY) {
    const row = db.query(
      `SELECT ${d.column} AS v, timestamp FROM entries`
      + ` WHERE ${d.column} IS NOT NULL`
      + ' ORDER BY timestamp DESC, id DESC LIMIT 1').get();
    out[d.name] = row ? { value: row.v, timestamp: row.timestamp }
      : { value: null, timestamp: null };
  }
  return out;
}

function manifest(db) {
  const count = db.query('SELECT COUNT(*) AS n FROM entries').get().n;
  const lifelogCount =
    db.query('SELECT COUNT(*) AS n FROM lifelog').get().n;
  return {
    service: 'the battery (cads/pems api)',
    version: '2.1.0',
    description: "oz's battery: craving/anxiety/depression/"
      + 'discontent and their positive inverses '
      + 'satisfaction/comfort/inspiration/contentment, '
      + 'each 0-10, + PEMS. entries in a database, '
      + 'rendered on demand. no prebaked assets.',
    entries: count,
    lifelog_entries: lifelogCount,
    dimensions: REGISTRY.map((d) => ({ name: d.name, emoji: d.emoji,
      label: d.label, polarity: d.polarity, pair: d.pair,
      ascii: d.ascii })),
    legend: LEGEND,
    endpoints: {
      entries_json: `${BASE}/entries.json`,
      entries_csv: `${BASE}/entries.csv`,
      entries_txt: `${BASE}/entries.txt`,
      measures_json: `${BASE}/measures.json`,
      measures_csv: `${BASE}/measures.csv`,
      measures_txt: `${BASE}/measures.txt`,
      latest_json: `${BASE}/latest.json`,
      manifest_json: `${BASE}/manifest.json`,
      health: `${BASE}/health`,
      lifelog_json: `${BASE}/lifelog.json`,
      record: `POST ${BASE}/entries (Bearer token)`,
      record_lifelog: `POST ${BASE}/lifelog (Bearer token)`,
      attach_journal: `PUT ${BASE}/entries/<id>/journal (Bearer token)`,
      merge_journal: `POST ${BASE}/entries/<id>/journal/merge`
        + ' (Bearer token)',
      journal_revisions: `GET ${BASE}/entries/<id>/journal/revisions`
        + ' (Bearer token)',
    },
    pages: {
      daily: 'https://daily.casuconsulto.click/',
      hub: 'https://casuconsulto.click/cad-pems/',
    },
  };
}

function entriesCsv(entries) {
  const rows = [['id', 'timestamp', 'date', 'time', 'cravings',
    'anxiety', 'depression', 'skip', 'discontent',
    'satisfaction', 'comfort', 'inspiration',
    'contentment', 'physical',
    'emotional', 'mental', 'spiritual', 'process', 'note']];
  for (const e of entries) {
    const pems = e.PEMS || {};
    const sc = e.scores || e.CADS;
    rows.push([e.id, e.timestamp, e.date, e.time,
      sc.Cravings, sc.Anxiety, sc.Depression, e.CADS.Skip,
      sc.Discontent ?? e.CADS.Skip,
      sc.Satisfaction, sc.Comfort, sc.Inspiration, sc.Contentment,
      pems.Physical || '', pems.Emotional || '',
      pems.Mental || '', pems.Spiritual || '',
      e.process || '', e.note || '']);
  }
  return csvText(rows);
}

function entriesTxt(entries) {
  const lines = ['the battery — entries, each dimension 0-10, '
    + 'partial entries show —', LEGEND, ''];
  for (const e of entries) {
    const sc = e.scores || e.CADS;
    const fmt = (name) => {
      let v = sc[name];
      if (v == null && name === 'Discontent') v = e.CADS.Skip;
      return v == null ? '—' : String(v);
    };
    lines.push(`${e.date} ${e.time}  `
      + REGISTRY.map((d) => `${d.emoji}${fmt(d.name)}`).join(' '));
    for (const name of PEMS_NAMES)
      if ((e.PEMS || {})[name]) lines.push(`  ${name}: ${e.PEMS[name]}`);
    if (e.process) lines.push(`  process: ${e.process}`);
    if (e.note) lines.push(`  note: ${e.note}`);
    lines.push('');
  }
  return lines.join('\n');
}

function measuresCsv(measures) {
  const rows = [['group', 'name', 'definition']];
  for (const [group, items] of Object.entries(measures)) {
    if (isObj(items))
      for (const [name, definition] of Object.entries(items))
        rows.push([group, name, definition]);
    else if (Array.isArray(items))
      for (const d of items) rows.push([group, d.name, d.definition]);
    else rows.push([group, '', items]);
  }
  return csvText(rows);
}

function measuresTxt(measures) {
  const lines = ['the battery — measures', LEGEND, ''];
  for (const [group, items] of Object.entries(measures)) {
    if (Array.isArray(items))
      for (const d of items)
        lines.push(`${d.emoji} ${d.label} `
          + `(${d.polarity}, pair ${d.pair}): ${d.definition}`);
    else if (isObj(items))
      for (const [name, definition] of Object.entries(items))
        lines.push(`${group} ${name}: ${definition}`);
    else lines.push(`${group}: ${items}`);
  }
  return lines.join('\n') + '\n';
}

function confirmation(scores, note = null) {
  const parts = REGISTRY.filter((d) => scores[d.name] != null)
    .map((d) => `${d.emoji}${scores[d.name]}`);
  let line = 'recorded: ' + parts.join(' ');
  if (note) line += ` — ${note}`;
  return line;
}

export default async function handler(req, ctx) {
  const vars = ctx.vars;
  const url = new URL(req.url);
  const path = (BASE + url.pathname).replace(/\/+$/, '') || '/';
  const fmt = url.searchParams.get('format');

  const send = (code, body, ctype, cache = true) => {
    const headers = { 'content-type': ctype,
      'access-control-allow-origin': '*' };
    if (cache && req.method === 'GET')
      headers['cache-control'] =
        'public, max-age=60, s-maxage=300, stale-while-revalidate=600';
    return new Response(req.method === 'HEAD' ? null : body,
      { status: code, headers });
  };
  const json = (code, obj, cache = true) => send(code,
    pyJson(obj, { indent: 1, ensureAscii: false }),
    'application/json; charset=utf-8', cache);
  // null = writes not configured (503), else boolean
  const authed = () => {
    const token = vars.CADS_WRITE_TOKEN || '';
    if (!token) return null;
    return timingEq(bearer(req), token);
  };
  const requireAuth = () => {
    const a = authed();
    if (a === null) return json(503, { error: 'writes not configured' });
    if (!a) return json(401, { error: 'bearer token required' });
    return null;
  };
  const readPayload = async () => {
    const raw = Buffer.from(await req.arrayBuffer());
    const { payload, error } = parseJson(raw.length ? raw : null);
    if (error) return { refusal: json(400, { error }) };
    if (!isObj(payload))
      return { refusal: json(400,
        { error: 'body must be a json object' }) };
    return { payload };
  };
  const recorded = (db, entryId) =>
    allEntries(db).find((e) => e.id === entryId);

  if (req.method === 'HEAD') {
    return new Response(null, {
      status: path.startsWith(BASE) ? 200 : 404,
      headers: { 'content-type': 'application/json',
        'content-length': '0' } });
  }

  if (req.method === 'GET') {
    const db = connect(vars);
    try {
      const rev = path.match(
        new RegExp(`^${BASE}/entries/(\\d+)/journal/revisions$`));
      if (rev) {
        const refusal = requireAuth();
        if (refusal) return refusal;
        const rows = db.query(
          'SELECT * FROM journal_revisions WHERE entry_id=?'
          + ' ORDER BY id').all(Number(rev[1]));
        return json(200, { entry_id: Number(rev[1]), revisions: rows },
          false);
      }
      if (path === `${BASE}/.deploy-token`) {
        const tokenFile = vars.CADS_DEPLOY_TOKEN_FILE;
        if (tokenFile && fs.existsSync(tokenFile))
          return send(200,
            fs.readFileSync(tokenFile, 'utf8').trim() + '\n',
            'text/plain; charset=utf-8', false);
        return json(404, { error: 'no deploy token' }, false);
      }
      if (path === BASE || path === '/') {
        const m = manifest(db);
        if (fmt === 'json'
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
<title>cads/pems api</title>
<link rel="alternate" type="application/json" href="${BASE}/entries.json">
<link rel="alternate" type="text/csv" href="${BASE}/entries.csv">
<link rel="alternate" type="text/plain" href="${BASE}/entries.txt">
</head><body>
<h1>cads/pems api</h1>
<p>${m.description}</p>
<p>${m.entries} entries. dumb clients welcome: every format below
is linked from the page source, no javascript required, ever.</p>
<ul>${links}</ul>
<p>rendered pages: <a href="https://daily.casuconsulto.click/">daily</a>
· <a href="https://casuconsulto.click/cad-pems/">hub cad-pems</a></p>
</body></html>`, 'text/html; charset=utf-8');
      }
      if (path === `${BASE}/health`)
        return json(200, { ok: true, service: 'cads-api',
          entries: db.query('SELECT COUNT(*) AS n FROM entries').get().n,
          lifelog_entries:
            db.query('SELECT COUNT(*) AS n FROM lifelog').get().n });
      if (path === `${BASE}/manifest.json`)
        return json(200, manifest(db));
      if (path === `${BASE}/lifelog.json` || path === `${BASE}/lifelog`)
        return json(200, { entries: allLifelog(db),
          source: `${BASE}/lifelog.json (cads-api sqlite,`
            + ' single source since dec 18 2026)' });
      if (path === `${BASE}/latest.json`)
        return json(200, { latest: latest(db) });
      for (const [kind, getter] of [['entries', allEntries],
                                    ['measures', getMeasures]])
        for (const ext of ['json', 'csv', 'txt'])
          if (path === `${BASE}/${kind}.${ext}`
              || (path === `${BASE}/${kind}` && (fmt || 'json') === ext)) {
            const data = getter(db);
            if (ext === 'json')
              return json(200, kind === 'entries'
                ? { entries: data, measures: getMeasures(db) }
                : { measures: data });
            const render = { entries: [entriesCsv, entriesTxt],
              measures: [measuresCsv, measuresTxt] }[kind];
            if (ext === 'csv')
              return send(200, render[0](data), 'text/csv; charset=utf-8');
            return send(200, render[1](data),
              'text/plain; charset=utf-8');
          }
      return json(404, { error: 'no such route',
        manifest: `${BASE}/manifest.json` });
    } finally { db.close(); }
  }

  if (req.method === 'PUT') {
    const m = path.match(new RegExp(`^${BASE}/entries/(\\d+)/journal$`));
    if (!m) return json(404, { error: 'no such route' });
    const refusal = requireAuth();
    if (refusal) return refusal;
    const { payload, refusal: badBody } = await readPayload();
    if (badBody) return badBody;
    const process = payload.process;
    if (typeof process !== 'string' || !process.trim())
      return json(400, { error: 'process (journal text) required' });
    if (process.length > 50000)
      return json(400, { error: 'process over 50000 chars' });
    const note = 'note' in payload ? payload.note : undefined;
    if (note !== undefined && note !== null && typeof note !== 'string')
      return json(400, { error: 'note must be a string' });
    const entryId = Number(m[1]);
    const db = connect(vars);
    try {
      if (!attachJournal(db, entryId, process, note))
        return json(404, { error: 'no such entry' });
      return json(200, { recorded: recorded(db, entryId),
        confirmation: 'journal attached' });
    } finally { db.close(); }
  }

  if (req.method === 'POST') {
    const followupRoute = path.startsWith(`${BASE}/entries/`)
      && path.endsWith('/followups');
    const mergeM = path.match(
      new RegExp(`^${BASE}/entries/(\\d+)/journal/merge$`));
    if (path !== `${BASE}/entries` && path !== `${BASE}/lifelog`
        && !followupRoute && !mergeM)
      return json(404, { error: 'no such route' });
    const refusal = requireAuth();
    if (refusal) return refusal;
    const raw = Buffer.from(await req.arrayBuffer());
    const { payload, error } = parseJson(raw.length ? raw : null);
    if (error) return json(400, { error });

    if (mergeM) {
      const entryId = Number(mergeM[1]);
      const sourceId = isObj(payload) ? payload.from_entry_id : undefined;
      if (!Number.isInteger(sourceId))
        return json(400, { error: 'from_entry_id (int) required' });
      const db = connect(vars);
      try {
        let result;
        try { result = mergeJournal(db, entryId, sourceId); }
        catch (e) {
          return json(e.message.includes('clobber') ? 409 : 400,
            { error: e.message });
        }
        if (result === null) return json(404, { error: 'no such entry' });
        return json(200, {
          recorded: recorded(db, entryId),
          tombstone: recorded(db, sourceId),
          already_merged: result === 'already_merged',
          confirmation: `journal merged from entry ${sourceId} `
            + `into entry ${entryId}` });
      } finally { db.close(); }
    }

    if (followupRoute) {
      const entryId = Number(path.split('/')[3]);
      if (!Number.isInteger(entryId))
        return json(400, { error: 'bad entry id' });
      const followup = isObj(payload) ? payload.followup : null;
      if (!isObj(followup) || !Object.keys(followup).length)
        return json(400, { error: 'followup object required' });
      const db = connect(vars);
      try {
        const rows = db.query(
          'SELECT id, problem_json FROM problems'
          + ' WHERE entry_id=? ORDER BY id').all(entryId);
        const idx = payload.problem_index ?? 0;
        if (!rows.length || !Number.isInteger(idx)
            || idx < 0 || idx >= rows.length)
          return json(404, { error: 'no such problem' });
        const problem = JSON.parse(rows[idx].problem_json);
        (problem.followups ||= []).push(followup);
        if (['open', 'resolved', 'unknown'].includes(payload.status))
          problem.status = payload.status;
        db.query('UPDATE problems SET problem_json=? WHERE id=?')
          .run(pyJson(problem), rows[idx].id);
        return json(201, { recorded: recorded(db, entryId),
          confirmation: 'followup recorded' });
      } finally { db.close(); }
    }

    if (path === `${BASE}/lifelog`) {
      let items = isObj(payload) ? payload.entries : undefined;
      if (items == null) items = [payload];
      if (!Array.isArray(items) || !items.length)
        return json(400, { error: 'entries list required' });
      let entries;
      try { entries = items.map(normalizeLifelog); }
      catch (e) { return json(400, { error: e.message }); }
      const db = connect(vars);
      try {
        const added = entries.filter((e) => insertLifelog(db, e)).length;
        const total =
          db.query('SELECT COUNT(*) AS n FROM lifelog').get().n;
        return json(201, { added, duplicates: entries.length - added,
          lifelog_entries: total });
      } finally { db.close(); }
    }

    let entry;
    try { entry = normalizeEntry(payload); }
    catch (e) { return json(400, { error: e.message }); }
    const db = connect(vars);
    try {
      const entryId = insertEntry(db, entry);
      return json(201, { recorded: recorded(db, entryId),
        confirmation: confirmation(entry.scores, entry.note) });
    } finally { db.close(); }
  }

  return textRes(501, 'not implemented\n');
}
