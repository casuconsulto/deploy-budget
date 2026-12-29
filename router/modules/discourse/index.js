// discourse native bun module (one-process bun estate
// slice 4): port of discourse-api app.py. living summaries
// attachable to any property subject; private by default,
// public reads redacted, visitor commentary retained raw
// until explicit oz approval lands a sweep draft.
// config from ctx.vars: DISCOURSE_DB, DISCOURSE_WRITE_TOKEN,
// DISCOURSE_DEPLOY_TOKEN_FILE, DISCOURSE_COMMENTARY_ENABLED,
// DISCOURSE_COMMENTARY_RATE, DISCOURSE_BASE. schema identical
// to app.py; python tenant is the rollback on the same db.
// routes arrive stripped of /discourse; BASE reconstructed.
import fs from 'node:fs';
import crypto from 'node:crypto';
import { pyJson, bearer, timingEq, parseJson, openDb, esc,
  sha256hex } from '../_shared/http.js';
import { redactObj } from '../_shared/redact.js';
import { nowCentralIso } from '../_shared/tz.js';

const VERSION = '1.1';
const STATUSES = ['pinned', 'discussing', 'open', 'settled', 'archived'];
const TURN_KINDS = ['seed', 'position', 'pushback', 'question',
  'evidence', 'distinction', 'refinement', 'concession', 'synthesis',
  'correction', 'watch', 'visitor'];
const SECTION_KEYS = ['positions', 'pushback', 'open_questions', 'watch'];
const COMMENTARY_STATUSES =
  ['unprocessed', 'integrated', 'held', 'declined'];
const DRAFT_STATUSES = ['draft', 'approved', 'declined'];
const MAX_COMMENTARY_CHARS = 4000;
const MAX_BODY_BYTES = 256 * 1024;
const CRISIS = /\b(kill myself|end my life|suicid\w*|want to die|overdose|hurt myself|self[- ]harm)\b/i;
const CONSENT_TEXT =
  'tacitus reads this. it may be integrated into the living summary '
  + 'with attribution. the raw text is retained privately (database + '
  + 'side chat) and is not published as-is.';
const SCHEMA = `
CREATE TABLE IF NOT EXISTS discourses (
    id TEXT PRIMARY KEY,
    slug TEXT NOT NULL UNIQUE,
    property TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    canonical_url TEXT,
    anchor_json TEXT,
    title TEXT,
    status TEXT NOT NULL DEFAULT 'pinned',
    visibility TEXT NOT NULL DEFAULT 'private',
    summary_md TEXT,
    sections_json TEXT,
    participants_json TEXT,
    seed_note TEXT,
    source_ref TEXT,
    commentary_enabled INTEGER NOT NULL DEFAULT 1,
    revision INTEGER NOT NULL DEFAULT 1,
    incorporated_turn_seq INTEGER,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS discourses_subject
    ON discourses(property, subject_type, subject_id);
CREATE INDEX IF NOT EXISTS discourses_status ON discourses(status);
CREATE TABLE IF NOT EXISTS revisions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    discourse_id TEXT NOT NULL REFERENCES discourses(id),
    revision INTEGER NOT NULL,
    snapshot_json TEXT NOT NULL,
    incorporated_turn_seq INTEGER,
    created_at TEXT NOT NULL,
    UNIQUE(discourse_id, revision)
);
CREATE TABLE IF NOT EXISTS turns (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    discourse_id TEXT NOT NULL REFERENCES discourses(id),
    seq INTEGER NOT NULL,
    at TEXT NOT NULL,
    speaker TEXT NOT NULL,
    kind TEXT NOT NULL,
    beat TEXT,
    text_md TEXT NOT NULL,
    responds_to INTEGER,
    created_at TEXT NOT NULL,
    UNIQUE(discourse_id, seq)
);
CREATE TABLE IF NOT EXISTS subject_aliases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    discourse_id TEXT NOT NULL REFERENCES discourses(id),
    property TEXT NOT NULL,
    subject_type TEXT NOT NULL,
    subject_id TEXT NOT NULL,
    canonical_url TEXT,
    created_at TEXT NOT NULL,
    UNIQUE(property, subject_type, subject_id)
);
CREATE TABLE IF NOT EXISTS visitor_commentary (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    discourse_id TEXT NOT NULL REFERENCES discourses(id),
    handle TEXT,
    contact TEXT,
    text TEXT NOT NULL,
    consent INTEGER NOT NULL,
    consent_text TEXT,
    status TEXT NOT NULL DEFAULT 'unprocessed',
    integrated_revision INTEGER,
    needs_attention INTEGER NOT NULL DEFAULT 0,
    ip_hash TEXT,
    created_at TEXT NOT NULL,
    processed_at TEXT
);
CREATE INDEX IF NOT EXISTS commentary_status
    ON visitor_commentary(status, created_at);
CREATE TABLE IF NOT EXISTS commentary_drafts (
    id TEXT PRIMARY KEY,
    discourse_id TEXT NOT NULL REFERENCES discourses(id),
    commentary_ids_json TEXT NOT NULL,
    base_revision INTEGER NOT NULL,
    proposed_summary_md TEXT,
    proposed_sections_json TEXT,
    proposed_turns_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'draft',
    created_at TEXT NOT NULL,
    decided_at TEXT,
    decided_by TEXT,
    integrated_revision INTEGER
);
CREATE INDEX IF NOT EXISTS drafts_status
    ON commentary_drafts(status, created_at);
`;

const isObj = (v) => v !== null && typeof v === 'object'
  && !Array.isArray(v);
const pyTuple = (arr) =>
  `(${arr.map((s) => `'${s}'`).join(', ')}${arr.length === 1 ? ',' : ''})`;
const nowIso = () => nowCentralIso();

function connect(vars) {
  const db = openDb(vars.DISCOURSE_DB);
  db.exec(SCHEMA);
  return db;
}

function slugify(text) {
  const s = String(text || '').toLowerCase()
    .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return s.slice(0, 80) || 'discourse';
}

function reqStr(payload, key, maxLen = 500) {
  const v = payload[key];
  if (typeof v !== 'string' || !v.trim())
    throw new Error(`${key} is required`);
  if (v.length > maxLen)
    throw new Error(`${key} too long (max ${maxLen})`);
  return v.trim();
}

function optStr(payload, key, maxLen = 20000) {
  const v = payload[key];
  if (v == null) return null;
  if (typeof v !== 'string') throw new Error(`${key} must be a string`);
  if (v.length > maxLen)
    throw new Error(`${key} too long (max ${maxLen})`);
  return v;
}

function sectionsOf(payload) {
  const v = payload.sections;
  if (v == null) return null;
  if (!isObj(v)) throw new Error('sections must be an object');
  const out = {};
  for (const [k, items] of Object.entries(v)) {
    if (!SECTION_KEYS.includes(k))
      throw new Error(`unknown section '${k}'; allowed: `
        + pyTuple(SECTION_KEYS));
    if (!Array.isArray(items)
        || !items.every((i) => typeof i === 'string'))
      throw new Error(`sections.${k} must be a list of strings`);
    out[k] = items;
  }
  return out;
}

function participantsOf(payload) {
  const v = payload.participants;
  if (v == null) return ['oz', 'tacitus'];
  if (!Array.isArray(v) || !v.every((i) => typeof i === 'string'))
    throw new Error('participants must be a list of strings');
  return v;
}

function anchorOf(payload) {
  const v = payload.anchor;
  if (v == null) return null;
  if (!isObj(v)) throw new Error('anchor must be an object');
  const kind = v.kind ?? 'subject';
  if (!['subject', 'text-span', 'track-timestamp', 'page-section',
        'image-region'].includes(kind))
    throw new Error(`unknown anchor kind '${kind}'`);
  return v;
}

function normalizeCreate(payload) {
  if (!isObj(payload) || !Object.keys(payload).length)
    throw new Error('nothing to record: empty payload');
  const subject = payload.subject || {};
  if (!isObj(subject)) throw new Error('subject must be an object');
  const merged = { ...subject };
  for (const k of ['property', 'subject_type', 'subject_id',
                   'canonical_url'])
    if (k in payload) merged[k] = payload[k];
  const status = payload.status ?? 'pinned';
  if (!STATUSES.includes(status))
    throw new Error(`status must be one of ${pyTuple(STATUSES)}`);
  const visibility = payload.visibility ?? 'private';
  if (visibility !== 'private')
    throw new Error('discourses are created private; publish is an '
      + 'explicit act (POST /<id>/publish)');
  const title = optStr(payload, 'title', 300);
  return {
    property: reqStr(merged, 'property', 100),
    subject_type: reqStr(merged, 'subject_type', 100),
    subject_id: String(reqStr(
      { ...merged, subject_id: String(merged.subject_id ?? '') },
      'subject_id', 200)),
    canonical_url: optStr(merged, 'canonical_url', 1000),
    anchor: anchorOf(payload),
    title,
    slug: slugify(payload.slug || title
      || `${merged.property}-${merged.subject_id}`),
    status,
    summary_md: optStr(payload, 'summary_md'),
    sections: sectionsOf(payload),
    participants: participantsOf(payload),
    seed_note: optStr(payload, 'seed_note', 4000),
    source_ref: optStr(payload, 'source_ref', 1000),
    commentary_enabled: Boolean(payload.commentary_enabled ?? true),
    turns: payload.turns || [],
  };
}

function normalizeTurn(payload) {
  if (!isObj(payload)) throw new Error('turn must be an object');
  const kind = payload.kind ?? 'position';
  if (!TURN_KINDS.includes(kind))
    throw new Error(`kind must be one of ${pyTuple(TURN_KINDS)}`);
  const responds = payload.responds_to ?? null;
  if (responds !== null && !Number.isInteger(responds))
    throw new Error('responds_to must be an integer turn seq');
  return {
    speaker: reqStr(payload, 'speaker', 100),
    kind,
    beat: optStr(payload, 'beat', 300),
    text_md: reqStr(payload, 'text_md', 20000),
    responds_to: responds,
    at: optStr(payload, 'at', 64) || nowIso(),
  };
}

export default async function handler(req, ctx) {
  const vars = ctx.vars;
  const BASE = vars.DISCOURSE_BASE || '/discourse';
  const url = new URL(req.url);
  const path = (BASE + url.pathname).replace(/\/+$/, '') || '/';
  const qs = url.searchParams;

  const send = (code, body, ctype, cache = false) => {
    const headers = { 'content-type': ctype,
      'access-control-allow-origin': '*' };
    if (cache)
      headers['cache-control'] =
        'public, max-age=60, s-maxage=300, stale-while-revalidate=600';
    return new Response(req.method === 'HEAD' ? null : body,
      { status: code, headers });
  };
  const json = (code, obj, cache = false) => send(code,
    pyJson(obj, { indent: 1, ensureAscii: false }),
    'application/json; charset=utf-8', cache);
  const err = (code, msg) =>
    json(code, { error: msg, manifest: `${BASE}/manifest.json` });

  const authed = () => {
    const token = vars.DISCOURSE_WRITE_TOKEN || '';
    if (!token) return null;
    const supplied = bearer(req);
    return Boolean(supplied) && timingEq(supplied, token);
  };
  const requireAuth = () => {
    const a = authed();
    if (a === null) return err(503, 'writes not configured');
    if (!a) return err(401, 'bearer token required');
    return null;
  };

  const rowToDiscourse = (db, row, isAuthed = false) => {
    const out = {
      id: row.id,
      slug: row.slug,
      subject: { property: row.property,
        subject_type: row.subject_type, subject_id: row.subject_id,
        canonical_url: row.canonical_url },
      anchor: row.anchor_json ? JSON.parse(row.anchor_json) : null,
      title: row.title,
      status: row.status,
      visibility: row.visibility,
      summary_md: row.summary_md,
      sections: row.sections_json ? JSON.parse(row.sections_json) : null,
      participants: row.participants_json
        ? JSON.parse(row.participants_json) : [],
      commentary_enabled: Boolean(row.commentary_enabled),
      revision: row.revision,
      incorporated_turn_seq: row.incorporated_turn_seq,
      created_at: row.created_at,
      updated_at: row.updated_at,
      turns_url: `${BASE}/${row.id}/turns.json`,
      fragment_url: `${BASE}/${row.id}/fragment.html`,
      revisions: db.query(
        'SELECT revision, incorporated_turn_seq, created_at'
        + ' FROM revisions WHERE discourse_id=? ORDER BY revision')
        .all(row.id),
    };
    if (isAuthed) {
      out.seed_note = row.seed_note;
      out.source_ref = row.source_ref;
      return out;
    }
    return redactObj(out);
  };
  const turnsOf = (db, discourseId, isAuthed = false) => {
    const turns = db.query(
      'SELECT seq, at, speaker, kind, beat, text_md, responds_to'
      + ' FROM turns WHERE discourse_id=? ORDER BY seq')
      .all(discourseId);
    return isAuthed ? turns : redactObj(turns);
  };
  const getRow = (db, id) =>
    db.query('SELECT * FROM discourses WHERE id=?').get(id);
  const visibleRow = (db, id, isAuthed) => {
    const row = getRow(db, id);
    if (!row) return null;
    if (!isAuthed && row.visibility !== 'public') return null;
    return row;
  };
  const findBySubject = (db, prop, stype, sid) => {
    const rows = db.query(
      'SELECT * FROM discourses WHERE property=? AND subject_type=?'
      + ' AND subject_id=? ORDER BY created_at').all(prop, stype, sid);
    if (rows.length) return rows;
    return db.query(
      'SELECT d.* FROM subject_aliases a JOIN discourses d'
      + ' ON d.id=a.discourse_id WHERE a.property=?'
      + ' AND a.subject_type=? AND a.subject_id=?'
      + ' ORDER BY d.created_at').all(prop, stype, sid);
  };
  const insertRevision = (db, row) => {
    const snapshot = Object.fromEntries(Object.entries(row)
      .filter(([k]) => k !== 'seed_note' && k !== 'source_ref'));
    db.query('INSERT OR REPLACE INTO revisions'
      + ' (discourse_id, revision, snapshot_json,'
      + ' incorporated_turn_seq, created_at) VALUES (?,?,?,?,?)')
      .run(row.id, row.revision, pyJson(snapshot),
        row.incorporated_turn_seq, nowIso());
  };
  const appendTurn = (db, discourseId, turn) => {
    if (turn.responds_to != null) {
      const hit = db.query(
        'SELECT 1 AS x FROM turns WHERE discourse_id=? AND seq=?')
        .get(discourseId, turn.responds_to);
      if (!hit)
        throw new Error(
          `responds_to ${turn.responds_to} is not a turn here`);
    }
    const seq = db.query(
      'SELECT COALESCE(MAX(seq),0)+1 AS n FROM turns'
      + ' WHERE discourse_id=?').get(discourseId).n;
    db.query('INSERT INTO turns (discourse_id, seq, at, speaker, kind,'
      + ' beat, text_md, responds_to, created_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?)')
      .run(discourseId, seq, turn.at, turn.speaker, turn.kind,
        turn.beat, turn.text_md, turn.responds_to, nowIso());
    return seq;
  };

  const discourseTxt = (d, turns = null) => {
    const lines = [
      `discourse ${d.id} — ${d.title || d.slug}`,
      `subject: ${d.subject.property}/${d.subject.subject_type}/`
        + d.subject.subject_id,
      `status: ${d.status}  visibility: ${d.visibility}  `
        + `revision: ${d.revision}  updated: ${d.updated_at}`, ''];
    if (d.summary_md) lines.push(d.summary_md, '');
    for (const key of SECTION_KEYS) {
      const items = (d.sections || {})[key];
      if (items?.length) {
        lines.push(key.replace(/_/g, ' ') + ':');
        lines.push(...items.map((i) => `  - ${i}`), '');
      }
    }
    if (turns?.length) {
      lines.push('turn history:');
      let beat = null;
      for (const t of turns) {
        if (t.beat && t.beat !== beat) {
          beat = t.beat;
          lines.push(`  [${beat}]`);
        }
        lines.push(`  ${t.seq}. ${t.speaker} (${t.kind}): ${t.text_md}`);
      }
    }
    return lines.join('\n').replace(/\s+$/, '') + '\n';
  };

  const mdHtml = (text) => {
    if (!text) return '';
    return text.trim().split(/\n\s*\n/).map((para) => {
      let p = esc(para.trim()).replace(/\n/g, '<br>');
      p = p.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>');
      p = p.replace(/(?<!\*)\*([^*\n]+?)\*(?!\*)/g, '<em>$1</em>');
      return `<p>${p}</p>`;
    }).join('\n');
  };

  const fragmentHtml = (d, turns) => {
    const parts = [
      '<section class="discourse" style="color:var(--discourse-text,'
      + 'var(--text,inherit));background:var(--discourse-bg,'
      + 'var(--bg,transparent));border:1px solid var(--discourse-border,'
      + 'var(--border,currentColor));border-radius:8px;padding:1rem;'
      + 'max-width:100%;box-sizing:border-box">',
      `<h3 style="margin:0 0 .5rem">discourse — `
        + `${esc(d.title || d.slug)}</h3>`,
      `<p style="opacity:.75;margin:0 0 .75rem"><small>${d.status} · `
        + `revision ${d.revision} · updated ${esc(d.updated_at)}`
        + '</small></p>',
      mdHtml(d.summary_md),
    ];
    for (const key of SECTION_KEYS) {
      const items = (d.sections || {})[key];
      if (items?.length) {
        parts.push(`<h4>${key.replace(/_/g, ' ')}</h4><ul>`);
        parts.push(...items.map((i) => `<li>${esc(i)}</li>`));
        parts.push('</ul>');
      }
    }
    if (turns.length) {
      parts.push('<details><summary>turn-by-turn history '
        + `(${turns.length} turns)</summary>`);
      let beat = null;
      for (const t of turns) {
        if (t.beat && t.beat !== beat) {
          beat = t.beat;
          parts.push(`<h4>${esc(beat)}</h4>`);
        }
        parts.push(`<p><strong>${t.seq}. ${esc(t.speaker)}</strong> `
          + `<em>(${esc(t.kind)})</em></p>` + mdHtml(t.text_md));
      }
      parts.push('</details>');
    }
    parts.push(`<p><small><a href="${BASE}/${d.id}.json">json</a> · `
      + `<a href="${BASE}/${d.id}.txt">txt</a> · `
      + `<a href="${BASE}/${d.id}/turns.json">turns json</a> · `
      + `<a href="${BASE}/${d.id}/turns.txt">turns txt</a></small></p>`);
    if (d.commentary_enabled && d.visibility === 'public') {
      parts.push(
        `<form method="post" action="${BASE}/${d.id}/commentary">`
        + `<p><small>${esc(CONSENT_TEXT)}</small></p>`
        + '<label>handle (optional) <input name="handle" maxlength="100">'
        + '</label><br>'
        + '<label>contact (optional) <input name="contact" '
        + 'maxlength="200"></label><br>'
        + `<textarea name="text" required `
        + `maxlength="${MAX_COMMENTARY_CHARS}"`
        + ' rows="4" style="width:100%;box-sizing:border-box"></textarea><br>'
        + '<label><input type="checkbox" name="consent" value="true"'
        + ' required> i understand</label> '
        + '<input name="website" tabindex="-1" autocomplete="off"'
        + ' style="display:none">'
        + '<button type="submit">leave commentary</button></form>');
    }
    parts.push('</section>');
    return parts.join('\n');
  };

  const draftToDict = (db, row) => {
    const ids = JSON.parse(row.commentary_ids_json);
    const commentary = [];
    for (const cid of ids) {
      const c = db.query(
        'SELECT * FROM visitor_commentary WHERE id=?').get(cid);
      if (c) commentary.push(c);
    }
    const discourse = getRow(db, row.discourse_id);
    return {
      id: row.id,
      discourse_id: row.discourse_id,
      discourse_title: discourse ? discourse.title : null,
      discourse_slug: discourse ? discourse.slug : null,
      commentary_ids: ids,
      commentary,
      base_revision: row.base_revision,
      proposed_summary_md: row.proposed_summary_md,
      proposed_sections: row.proposed_sections_json
        ? JSON.parse(row.proposed_sections_json) : null,
      proposed_turns: JSON.parse(row.proposed_turns_json),
      status: row.status,
      created_at: row.created_at,
      decided_at: row.decided_at,
      decided_by: row.decided_by,
      integrated_revision: row.integrated_revision,
    };
  };
  const getDraft = (db, id) =>
    db.query('SELECT * FROM commentary_drafts WHERE id=?').get(id);

  const sweepCommentary = (db, discourseId = null, limit = 100) => {
    let rows = db.query(
      "SELECT * FROM visitor_commentary WHERE status='unprocessed'"
      + ' ORDER BY needs_attention DESC, created_at, id').all();
    if (discourseId)
      rows = rows.filter((r) => r.discourse_id === discourseId);
    const needsAttention = rows.filter((r) => r.needs_attention);
    const pendingIds = new Set();
    for (const d of db.query(
        'SELECT commentary_ids_json FROM commentary_drafts'
        + " WHERE status='draft'").all())
      for (const id of JSON.parse(d.commentary_ids_json))
        pendingIds.add(id);
    const ordinary = rows.filter((r) => !r.needs_attention);
    const skipped = ordinary.filter((r) => pendingIds.has(r.id));
    const fresh = ordinary.filter((r) => !pendingIds.has(r.id))
      .slice(0, limit);
    const groups = new Map();
    for (const r of fresh) {
      if (!groups.has(r.discourse_id)) groups.set(r.discourse_id, []);
      groups.get(r.discourse_id).push(r);
    }
    const drafts = [];
    for (const [did, items] of groups) {
      const discourse = getRow(db, did);
      if (!discourse) continue;
      const lines = [], turns = [];
      for (const c of items) {
        const speaker = c.handle || 'a visitor';
        lines.push(`- ${speaker}: ${c.text}`);
        turns.push({ speaker, kind: 'visitor',
          beat: 'visitor commentary', text_md: c.text,
          responds_to: null });
      }
      const base = (discourse.summary_md || '').replace(/\s+$/, '');
      const proposed = (base ? base + '\n\n' : '')
        + 'visitor commentary integrated:\n' + lines.join('\n');
      const draftId = 'drf_' + crypto.randomBytes(6).toString('hex');
      db.query('INSERT INTO commentary_drafts (id, discourse_id,'
        + ' commentary_ids_json, base_revision, proposed_summary_md,'
        + ' proposed_sections_json, proposed_turns_json, status,'
        + " created_at) VALUES (?,?,?,?,?,?,?,'draft',?)")
        .run(draftId, did, pyJson(items.map((c) => c.id)),
          discourse.revision, proposed, discourse.sections_json,
          pyJson(turns), nowIso());
      drafts.push(draftToDict(db, getDraft(db, draftId)));
    }
    return {
      drafts,
      needs_attention: needsAttention,
      counts: {
        unprocessed: rows.length,
        drafted_commentary:
          drafts.reduce((n, d) => n + d.commentary_ids.length, 0),
        skipped_in_pending_draft: skipped.length,
        needs_attention: needsAttention.length,
      },
      confirmation:
        `sweep drafted ${drafts.length} integration draft(s); `
        + 'nothing published — oz approval required'
        + (needsAttention.length
          ? `; ${needsAttention.length} needs-attention item(s) `
            + 'surfaced for a human, not drafted' : ''),
    };
  };

  if (req.method === 'HEAD') {
    return new Response(null, {
      status: path.startsWith(BASE) ? 200 : 404,
      headers: { 'content-type': 'application/json',
        'content-length': '0' } });
  }

  const readBody = async () => {
    const raw = Buffer.from(await req.arrayBuffer());
    if (raw.length > MAX_BODY_BYTES)
      return { refusal: err(400, 'body too large') };
    const ctype = req.headers.get('content-type') || '';
    if (ctype.includes('application/x-www-form-urlencoded')) {
      const form = new URLSearchParams(raw.toString('utf8'));
      const payload = {};
      for (const [k, v] of form.entries())
        if (!(k in payload)) payload[k] = v;
      return { payload };
    }
    const { payload, error } = parseJson(raw.length ? raw : null);
    if (error) return { refusal: err(400, error) };
    return { payload };
  };

  // visitor commentary submit: public, guarded. rate state is
  // module-level like app.py's _RATE (eviction resets it there;
  // the esm graph may linger here — named in the manifest).
  const commentarySubmit = async (discourseId) => {
    if ((vars.DISCOURSE_COMMENTARY_ENABLED ?? '1') === '0')
      return err(503, 'commentary is closed');
    const { payload, refusal } = await readBody();
    if (refusal) return refusal;
    const db = connect(vars);
    try {
      const row = getRow(db, discourseId);
      if (!row || row.visibility !== 'public')
        return err(404, 'no such discourse');
      if (!row.commentary_enabled)
        return err(403, 'commentary is closed on this discourse');
      if (!isObj(payload)) return err(400, 'text is required');
      if (payload.website) return err(400, 'submission rejected');
      if (![true, 'true', 'on', 'yes', 1].includes(payload.consent))
        return err(400, 'consent is required: ' + CONSENT_TEXT);
      const text = payload.text;
      if (typeof text !== 'string' || !text.trim())
        return err(400, 'text is required');
      if (text.length > MAX_COMMENTARY_CHARS)
        return err(400, `text too long (max ${MAX_COMMENTARY_CHARS})`);
      const handle = payload.handle || null;
      const contact = payload.contact || null;
      if (handle && String(handle).length > 100)
        return err(400, 'handle too long');
      if (contact && String(contact).length > 200)
        return err(400, 'contact too long');
      // module ctx carries no client ip; x-forwarded-for is
      // what caddy asserts in front of the router.
      const ip = (req.headers.get('x-forwarded-for') || '127.0.0.1')
        .split(',')[0].trim();
      const ipHash = sha256hex(ip);
      if (!rateOk(vars, ipHash, discourseId))
        return err(429, 'too much commentary; try later');
      const cur = db.query(
        'INSERT INTO visitor_commentary (discourse_id, handle,'
        + ' contact, text, consent, consent_text, needs_attention,'
        + ' ip_hash, created_at) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(discourseId, handle, contact, text.trim(), 1,
          CONSENT_TEXT, CRISIS.test(text) ? 1 : 0, ipHash, nowIso());
      return json(201, {
        recorded: { id: Number(cur.lastInsertRowid),
          discourse: discourseId, status: 'unprocessed' },
        confirmation: 'commentary received; it will be read and '
          + 'may be integrated into the summary' });
    } finally { db.close(); }
  };

  if (req.method === 'GET') {
    let isAuthed = false;
    if (req.headers.get('authorization')) {
      if (authed()) isAuthed = true;
      else return err(401, 'bearer token required');
    }
    const db = connect(vars);
    try {
      return getRoute(db, isAuthed);
    } finally { db.close(); }
  }

  function getRoute(db, isAuthed) {
    if (path === `${BASE}/.deploy-token`) {
      const tokenFile = vars.DISCOURSE_DEPLOY_TOKEN_FILE;
      if (tokenFile && fs.existsSync(tokenFile))
        return send(200, fs.readFileSync(tokenFile, 'utf8').trim() + '\n',
          'text/plain; charset=utf-8');
      return err(404, 'no deploy token');
    }
    if (path === `${BASE}/health`) {
      const n = db.query(
        "SELECT COUNT(*) AS c FROM discourses"
        + " WHERE visibility='public'").get().c;
      return json(200, { ok: true, service: 'discourse',
        public_discourses: n });
    }
    if (path === BASE || path === `${BASE}/manifest.json`) {
      let total, counts;
      if (isAuthed) {
        counts = Object.fromEntries(db.query(
          'SELECT status, COUNT(*) AS c FROM discourses GROUP BY status')
          .all().map((r) => [r.status, r.c]));
        total = Object.values(counts).reduce((a, b) => a + b, 0);
      } else {
        total = db.query(
          "SELECT COUNT(*) AS c FROM discourses"
          + " WHERE visibility='public'").get().c;
        counts = { public: total };
      }
      const manifest = {
        service: 'discourse',
        version: VERSION,
        description: 'living summaries of the discussion around a '
          + 'thing, attachable to any property on '
          + 'casuconsulto.click. raw discussion stays in '
          + 'chat; what publishes is the summary.',
        discourses: total,
        counts,
        statuses: STATUSES,
        turn_kinds: TURN_KINDS,
        endpoints: {
          index_json: `${BASE}/index.json`,
          index_txt: `${BASE}/index.txt`,
          by_subject: `${BASE}/by-subject?property=&subject_type=`
            + '&subject_id=',
          property: `${BASE}/property/<slug>.json`,
          one_json: `${BASE}/<id>.json`,
          one_txt: `${BASE}/<id>.txt`,
          turns_json: `${BASE}/<id>/turns.json`,
          turns_txt: `${BASE}/<id>/turns.txt`,
          fragment: `${BASE}/<id>/fragment.html`,
          pins: `${BASE}/pins (auth)`,
          commentary_queue: `${BASE}/commentary/queue (auth)`,
          commentary_sweep: `${BASE}/commentary/sweep (auth, POST)`,
          commentary_drafts: `${BASE}/commentary/drafts (auth)`,
          health: `${BASE}/health`,
        },
      };
      const wantsHtml =
        (req.headers.get('accept') || '').includes('text/html')
        && path === BASE && qs.get('format') !== 'json';
      if (wantsHtml) {
        const links = Object.entries(manifest.endpoints)
          .map(([k, v]) => `<li><a href="${esc(v.split(' ')[0])}">`
            + `${esc(k)}</a></li>`).join('\n');
        const page = '<!doctype html><html><head><meta charset=utf-8>'
          + '<title>discourse</title>'
          + '<link rel="alternate" type="application/json" '
          + `href="${BASE}/manifest.json">`
          + '<link rel="alternate" type="text/plain" '
          + `href="${BASE}/index.txt"></head><body>`
          + '<h1>discourse</h1>'
          + `<p>${esc(manifest.description)}</p>`
          + `<p>${manifest.discourses} discourses</p>`
          + `<ul>${links}</ul></body></html>`;
        return send(200, page, 'text/html; charset=utf-8', true);
      }
      return json(200, manifest, !isAuthed);
    }
    if (path === `${BASE}/index.json` || path === `${BASE}/index.txt`) {
      const rows = db.query(
        "SELECT * FROM discourses WHERE visibility='public'"
        + ' ORDER BY updated_at DESC').all();
      const items = rows.map((r) => rowToDiscourse(db, r));
      if (path.endsWith('.txt'))
        return send(200,
          items.map((d) => discourseTxt(d)).join('\n')
            || 'no public discourses yet.\n',
          'text/plain; charset=utf-8', true);
      return json(200, { discourses: items }, true);
    }
    if (path === `${BASE}/pins`) {
      if (!isAuthed) return err(401, 'bearer token required');
      const rows = db.query(
        "SELECT * FROM discourses WHERE status='pinned'"
        + ' ORDER BY created_at').all();
      return json(200,
        { pins: rows.map((r) => rowToDiscourse(db, r, true)) });
    }
    if (path === `${BASE}/commentary/queue`) {
      if (!isAuthed) return err(401, 'bearer token required');
      const status = qs.get('status') || 'unprocessed';
      const rows = db.query(
        'SELECT * FROM visitor_commentary WHERE status=?'
        + ' ORDER BY needs_attention DESC, created_at').all(status);
      return json(200, { commentary: rows });
    }
    if (path === `${BASE}/commentary/drafts`) {
      if (!isAuthed) return err(401, 'bearer token required');
      const status = qs.get('status') || 'draft';
      if (!DRAFT_STATUSES.includes(status))
        return err(400, `status must be one of ${pyTuple(DRAFT_STATUSES)}`);
      const rows = db.query(
        'SELECT * FROM commentary_drafts WHERE status=?'
        + ' ORDER BY created_at').all(status);
      return json(200,
        { drafts: rows.map((r) => draftToDict(db, r)) });
    }
    let m = path.match(
      new RegExp(`^${BASE}/commentary/drafts/(drf_[a-z0-9]+)$`));
    if (m) {
      if (!isAuthed) return err(401, 'bearer token required');
      const row = getDraft(db, m[1]);
      if (!row) return err(404, 'no such draft');
      return json(200, { draft: draftToDict(db, row) });
    }
    if (path === `${BASE}/by-subject`) {
      const prop = qs.get('property'), stype = qs.get('subject_type'),
        sid = qs.get('subject_id');
      if (prop === null || stype === null || sid === null)
        return err(400, 'property, subject_type, subject_id required');
      const rows = findBySubject(db, prop, stype, sid)
        .filter((r) => isAuthed || r.visibility === 'public');
      if (!rows.length) return err(404, 'no discourse for that subject');
      return json(200,
        { discourses: rows.map((r) => rowToDiscourse(db, r, isAuthed)) },
        !isAuthed);
    }
    m = path.match(
      new RegExp(`^${BASE}/property/([a-z0-9][a-z0-9_-]*)\\.(json|txt)$`));
    if (m) {
      const [, slug, fmt] = m;
      const rows = db.query(
        'SELECT * FROM discourses WHERE property=?'
        + " AND visibility='public' ORDER BY updated_at DESC").all(slug);
      const items = rows.map((r) => rowToDiscourse(db, r));
      if (fmt === 'txt')
        return send(200,
          items.map((d) => discourseTxt(d)).join('\n')
            || `no public discourses for ${slug} yet.\n`,
          'text/plain; charset=utf-8', true);
      return json(200, { property: slug, discourses: items }, true);
    }
    m = path.match(new RegExp(`^${BASE}/(dsc_[a-z0-9]+)(?:\\.(json|txt))?$`));
    if (m) {
      const row = visibleRow(db, m[1], isAuthed);
      if (!row) return err(404, 'no such discourse');
      const d = rowToDiscourse(db, row, isAuthed);
      if (m[2] === 'txt')
        return send(200,
          discourseTxt(d, turnsOf(db, row.id, isAuthed)),
          'text/plain; charset=utf-8', !isAuthed);
      return json(200, d, !isAuthed);
    }
    m = path.match(
      new RegExp(`^${BASE}/(dsc_[a-z0-9]+)/turns\\.(json|txt)$`));
    if (m) {
      const row = visibleRow(db, m[1], isAuthed);
      if (!row) return err(404, 'no such discourse');
      const d = rowToDiscourse(db, row, isAuthed);
      const turns = turnsOf(db, row.id, isAuthed);
      if (m[2] === 'txt')
        return send(200,
          discourseTxt({ ...d, summary_md: null, sections: null }, turns),
          'text/plain; charset=utf-8', !isAuthed);
      return json(200, { discourse: row.id, turns }, !isAuthed);
    }
    m = path.match(
      new RegExp(`^${BASE}/(dsc_[a-z0-9]+)/fragment\\.html$`));
    if (m) {
      const row = visibleRow(db, m[1], isAuthed);
      if (!row) return err(404, 'no such discourse');
      const d = rowToDiscourse(db, row, isAuthed);
      return send(200, fragmentHtml(d, turnsOf(db, row.id, isAuthed)),
        'text/html; charset=utf-8', !isAuthed);
    }
    m = path.match(
      new RegExp(`^${BASE}/(dsc_[a-z0-9]+)/revisions\\.json$`));
    if (m) {
      if (!isAuthed) return err(401, 'bearer token required');
      const row = getRow(db, m[1]);
      if (!row) return err(404, 'no such discourse');
      const revs = db.query(
        'SELECT revision, snapshot_json, incorporated_turn_seq,'
        + ' created_at FROM revisions WHERE discourse_id=?'
        + ' ORDER BY revision').all(row.id);
      return json(200, { discourse: row.id, revisions: revs.map((r) => ({
        revision: r.revision,
        incorporated_turn_seq: r.incorporated_turn_seq,
        created_at: r.created_at,
        snapshot: JSON.parse(r.snapshot_json) })) });
    }
    return err(404, 'no such route');
  }

  if (req.method === 'POST' || req.method === 'PUT') {
    const method = req.method;
    const cm = path.match(new RegExp(`^${BASE}/(dsc_[a-z0-9]+)/commentary$`));
    if (method === 'POST' && cm) return commentarySubmit(cm[1]);
    const refusal = requireAuth();
    if (refusal) return refusal;
    const { payload, refusal: badBody } = await readBody();
    if (badBody) return badBody;
    const db = connect(vars);
    try {
      return writeInner(db, method, payload);
    } catch (e) {
      return err(400, e.message);
    } finally { db.close(); }
  }

  function writeInner(db, method, payload) {
    if (!isObj(payload)) throw new Error('body must be a json object');
    if (method === 'POST' && path === BASE) return create(db, payload);
    let m = path.match(new RegExp(`^${BASE}/(dsc_[a-z0-9]+)$`));
    if (method === 'PUT' && m) return revise(db, m[1], payload);
    m = path.match(new RegExp(`^${BASE}/(dsc_[a-z0-9]+)/turns$`));
    if (method === 'POST' && m) {
      const row = getRow(db, m[1]);
      if (!row) return err(404, 'no such discourse');
      const seq = appendTurn(db, row.id, normalizeTurn(payload));
      db.query('UPDATE discourses SET updated_at=? WHERE id=?')
        .run(nowIso(), row.id);
      return json(201, {
        recorded: turnsOf(db, row.id, true).at(-1),
        confirmation: `turn ${seq} recorded on ${row.id}` });
    }
    m = path.match(
      new RegExp(`^${BASE}/(dsc_[a-z0-9]+)/(publish|unpublish)$`));
    if (method === 'POST' && m) {
      const row = getRow(db, m[1]);
      if (!row) return err(404, 'no such discourse');
      const vis = m[2] === 'publish' ? 'public' : 'private';
      db.query('UPDATE discourses SET visibility=?, updated_at=?'
        + ' WHERE id=?').run(vis, nowIso(), row.id);
      return json(200, {
        recorded: rowToDiscourse(db, getRow(db, row.id), true),
        confirmation: `${row.id} is ${vis}` });
    }
    m = path.match(new RegExp(`^${BASE}/(dsc_[a-z0-9]+)/aliases$`));
    if (method === 'POST' && m) {
      const row = getRow(db, m[1]);
      if (!row) return err(404, 'no such discourse');
      db.query('INSERT OR REPLACE INTO subject_aliases (discourse_id,'
        + ' property, subject_type, subject_id, canonical_url,'
        + ' created_at) VALUES (?,?,?,?,?,?)')
        .run(row.id, reqStr(payload, 'property', 100),
          reqStr(payload, 'subject_type', 100),
          String(payload.subject_id || ''),
          optStr(payload, 'canonical_url', 1000), nowIso());
      return json(201, { confirmation: 'alias recorded' });
    }
    if (method === 'POST' && path === `${BASE}/commentary/sweep`) {
      const limit = payload.limit ?? 100;
      if (!Number.isInteger(limit) || limit < 1 || limit > 500)
        throw new Error('limit must be an integer 1..500');
      return json(200,
        sweepCommentary(db, payload.discourse_id ?? null, limit));
    }
    m = path.match(
      new RegExp(`^${BASE}/commentary/drafts/(drf_[a-z0-9]+)$`));
    if (method === 'PUT' && m) return editDraft(db, m[1], payload);
    m = path.match(new RegExp(
      `^${BASE}/commentary/drafts/(drf_[a-z0-9]+)/(approve|decline)$`));
    if (method === 'POST' && m)
      return decideDraft(db, m[1], m[2], payload);
    m = path.match(new RegExp(`^${BASE}/commentary/(\\d+)/status$`));
    if (method === 'POST' && m) {
      const status = payload.status;
      if (!COMMENTARY_STATUSES.includes(status))
        throw new Error(
          `status must be one of ${pyTuple(COMMENTARY_STATUSES)}`);
      const cur = db.query(
        'UPDATE visitor_commentary SET status=?,'
        + ' integrated_revision=?, processed_at=? WHERE id=?')
        .run(status, payload.integrated_revision ?? null, nowIso(),
          Number(m[1]));
      if (cur.changes === 0) return err(404, 'no such commentary');
      return json(200,
        { confirmation: `commentary ${m[1]} ${status}` });
    }
    return err(404, 'no such route');
  }

  function create(db, payload) {
    const data = normalizeCreate(payload);
    const existing = findBySubject(db, data.property, data.subject_type,
      data.subject_id);
    if (existing.length && !payload.slug)
      return json(409, {
        error: 'a discourse already exists for that subject; '
          + 'revise it, or pass an explicit distinct slug '
          + 'for a distinct topic',
        existing_id: existing[0].id });
    for (const row of existing)
      if (row.slug === data.slug)
        return json(409, {
          error: 'a discourse already exists for that subject '
            + 'with that slug',
          existing_id: row.id });
    let slug = data.slug, n = 2;
    while (db.query('SELECT 1 AS x FROM discourses WHERE slug=?')
        .get(slug)) {
      slug = `${data.slug}-${n}`;
      n++;
    }
    const did = 'dsc_' + crypto.randomBytes(6).toString('hex');
    const ts = nowIso();
    db.query('INSERT INTO discourses (id, slug, property, subject_type,'
      + ' subject_id, canonical_url, anchor_json, title, status,'
      + ' visibility, summary_md, sections_json, participants_json,'
      + ' seed_note, source_ref, commentary_enabled, revision,'
      + " created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,'private',"
      + '?,?,?,?,?,?,1,?,?)')
      .run(did, slug, data.property, data.subject_type, data.subject_id,
        data.canonical_url,
        data.anchor ? pyJson(data.anchor) : null,
        data.title, data.status, data.summary_md,
        data.sections ? pyJson(data.sections) : null,
        pyJson(data.participants), data.seed_note, data.source_ref,
        data.commentary_enabled ? 1 : 0, ts, ts);
    for (const rawTurn of data.turns)
      appendTurn(db, did, normalizeTurn(rawTurn));
    const row = getRow(db, did);
    insertRevision(db, row);
    return json(201, {
      recorded: rowToDiscourse(db, row, true),
      confirmation: `discourse ${did} recorded (${data.status}, private)` });
  }

  function revise(db, discourseId, payload) {
    const row = getRow(db, discourseId);
    if (!row) return err(404, 'no such discourse');
    if ('visibility' in payload && payload.visibility !== row.visibility)
      throw new Error('visibility changes go through '
        + 'publish/unpublish, not revise');
    const updates = {};
    if ('summary_md' in payload)
      updates.summary_md = optStr(payload, 'summary_md');
    if ('sections' in payload) {
      const s = sectionsOf(payload);
      updates.sections_json = s ? pyJson(s) : null;
    }
    if ('title' in payload) updates.title = optStr(payload, 'title', 300);
    if ('status' in payload) {
      if (!STATUSES.includes(payload.status))
        throw new Error(`status must be one of ${pyTuple(STATUSES)}`);
      updates.status = payload.status;
    }
    if ('participants' in payload)
      updates.participants_json = pyJson(participantsOf(payload));
    if ('anchor' in payload) {
      const a = anchorOf(payload);
      updates.anchor_json = a ? pyJson(a) : null;
    }
    if ('canonical_url' in payload)
      updates.canonical_url = optStr(payload, 'canonical_url', 1000);
    if ('seed_note' in payload)
      updates.seed_note = optStr(payload, 'seed_note', 4000);
    if ('commentary_enabled' in payload)
      updates.commentary_enabled = payload.commentary_enabled ? 1 : 0;
    if ('incorporated_turn_seq' in payload) {
      const v = payload.incorporated_turn_seq;
      if (v !== null && !Number.isInteger(v))
        throw new Error('incorporated_turn_seq must be an integer');
      updates.incorporated_turn_seq = v;
    }
    const subject = payload.subject;
    if (isObj(subject) && Object.keys(subject).length) {
      db.query('INSERT OR REPLACE INTO subject_aliases (discourse_id,'
        + ' property, subject_type, subject_id, canonical_url,'
        + ' created_at) VALUES (?,?,?,?,?,?)')
        .run(row.id, row.property, row.subject_type, row.subject_id,
          row.canonical_url, nowIso());
      for (const k of ['property', 'subject_type'])
        if (k in subject) updates[k] = reqStr(subject, k, 100);
      if ('subject_id' in subject)
        updates.subject_id = String(subject.subject_id);
      if ('canonical_url' in subject)
        updates.canonical_url = optStr(subject, 'canonical_url', 1000);
    }
    if (!Object.keys(updates).length)
      throw new Error('nothing to revise');
    updates.revision = row.revision + 1;
    updates.updated_at = nowIso();
    const sets = Object.keys(updates).map((k) => `${k}=?`).join(', ');
    db.query(`UPDATE discourses SET ${sets} WHERE id=?`)
      .run(...Object.values(updates), discourseId);
    const newRow = getRow(db, discourseId);
    insertRevision(db, newRow);
    return json(200, {
      recorded: rowToDiscourse(db, newRow, true),
      confirmation: `${discourseId} revised to ${newRow.revision}` });
  }

  function editDraft(db, draftId, payload) {
    const row = getDraft(db, draftId);
    if (!row) return err(404, 'no such draft');
    if (row.status !== 'draft')
      return err(409, `draft already ${row.status}`);
    const updates = {};
    if ('proposed_summary_md' in payload)
      updates.proposed_summary_md =
        optStr(payload, 'proposed_summary_md', 40000);
    if ('proposed_sections' in payload) {
      const sections = sectionsOf({ sections: payload.proposed_sections });
      updates.proposed_sections_json = sections ? pyJson(sections) : null;
    }
    if ('proposed_turns' in payload) {
      const raw = payload.proposed_turns;
      if (!Array.isArray(raw) || !raw.length)
        throw new Error('proposed_turns must be a non-empty list');
      const turns = raw.map((item) => {
        const turn = normalizeTurn(item);
        if (turn.kind !== 'visitor')
          throw new Error('draft turns are visitor turns');
        return { speaker: turn.speaker, kind: turn.kind,
          beat: turn.beat, text_md: turn.text_md,
          responds_to: turn.responds_to };
      });
      updates.proposed_turns_json = pyJson(turns);
    }
    if (!Object.keys(updates).length) throw new Error('nothing to edit');
    const sets = Object.keys(updates).map((k) => `${k}=?`).join(', ');
    db.query(`UPDATE commentary_drafts SET ${sets} WHERE id=?`)
      .run(...Object.values(updates), draftId);
    return json(200, {
      draft: draftToDict(db, getDraft(db, draftId)),
      confirmation: `draft ${draftId} edited; still unpublished, `
        + 'oz approval required' });
  }

  function decideDraft(db, draftId, action, payload) {
    const confirmer = payload.approved_by || payload.decided_by;
    if (payload.confirm !== true || !confirmer)
      return err(400, 'explicit approval required: '
        + '{"confirm": true, "approved_by": "oz"}');
    const row = getDraft(db, draftId);
    if (!row) return err(404, 'no such draft');
    if (row.status !== 'draft')
      return err(409, `draft already ${row.status}`);
    const discourse = getRow(db, row.discourse_id);
    if (!discourse) return err(404, 'no such discourse');
    const ids = JSON.parse(row.commentary_ids_json);
    const ts = nowIso();
    if (action === 'decline') {
      for (const cid of ids)
        db.query("UPDATE visitor_commentary SET status='held',"
          + " processed_at=? WHERE id=? AND status='unprocessed'")
          .run(ts, cid);
      db.query("UPDATE commentary_drafts SET status='declined',"
        + ' decided_at=?, decided_by=? WHERE id=?')
        .run(ts, confirmer, draftId);
      return json(200, {
        draft: draftToDict(db, getDraft(db, draftId)),
        confirmation: `draft ${draftId} declined by ${confirmer}; `
          + 'commentary held, nothing published' });
    }
    if (discourse.revision !== row.base_revision
        && payload.force !== true)
      return err(409, `stale draft: base revision ${row.base_revision}, `
        + `discourse now at ${discourse.revision}; `
        + 're-sweep, edit, or approve with force');
    let lastSeq = discourse.incorporated_turn_seq;
    const participants =
      JSON.parse(discourse.participants_json || '[]');
    for (const turn of JSON.parse(row.proposed_turns_json)) {
      lastSeq = appendTurn(db, discourse.id, { ...turn, at: ts });
      if (!participants.includes(turn.speaker))
        participants.push(turn.speaker);
    }
    const newRevision = discourse.revision + 1;
    db.query('UPDATE discourses SET summary_md=?, sections_json=?,'
      + ' participants_json=?, revision=?, incorporated_turn_seq=?,'
      + ' updated_at=? WHERE id=?')
      .run(row.proposed_summary_md, row.proposed_sections_json,
        pyJson(participants), newRevision, lastSeq, ts, discourse.id);
    insertRevision(db, getRow(db, discourse.id));
    for (const cid of ids)
      db.query("UPDATE visitor_commentary SET status='integrated',"
        + ' integrated_revision=?, processed_at=? WHERE id=?')
        .run(newRevision, ts, cid);
    db.query("UPDATE commentary_drafts SET status='approved',"
      + ' decided_at=?, decided_by=?, integrated_revision=? WHERE id=?')
      .run(ts, confirmer, newRevision, draftId);
    return json(200, {
      draft: draftToDict(db, getDraft(db, draftId)),
      recorded: rowToDiscourse(db, getRow(db, discourse.id), true),
      confirmation: `draft ${draftId} approved by ${confirmer}; `
        + `${discourse.id} at revision ${newRevision} `
        + '(visibility unchanged)' });
  }

  return send(501, 'not implemented\n', 'text/plain; charset=utf-8');
}

// in-memory visitor rate limit, app.py _RATE parity:
// {(ip_hash, discourse_id): [timestamps]}
const RATE = new Map();
function rateOk(vars, ipHash, discourseId) {
  const limit = Number(vars.DISCOURSE_COMMENTARY_RATE ?? 5);
  const now = Date.now() / 1000;
  const key = ipHash + '|' + discourseId;
  const hits = (RATE.get(key) || []).filter((t) => now - t < 3600);
  if (hits.length >= limit) {
    RATE.set(key, hits);
    return false;
  }
  hits.push(now);
  RATE.set(key, hits);
  return true;
}
