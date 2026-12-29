// switch-writer native bun module (one-process bun estate
// slice 4): port of service/switch_writer.py + the switch
// table half of service/toggle.py. routes arrive stripped of
// the /switch-writer tenant segment (manifest strip_prefix);
// canonical /budget/switch* reaches here through the router
// lazy dispatch exactly as it reached the python tenant.
//
// config from ctx.vars only: BUDGET_DB (prod: canonical ledger
// db; preview: partitioned db), BUDGET_TOKEN /
// BUDGET_TOKEN_FILE (prod points at the canonical .env and
// only the BUDGET_TOKEN line is read — backup keys in that
// file never enter this module; absent = fail closed 401).
// flip semantics mirror app.flip_switch: mode + reason +
// updated_by required, ledger channel=switch, charge
// unbudgeted, status deployed. ledger column list must stay
// in step with app._insert_entry / switch_writer.py.
import fs from 'node:fs';
import { jsonRes, textRes, isoNow, bearerOk, readBody, parseJson, openDb }
  from '../_shared/http.js';

const MODES = ['prod', 'preview'];
const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/;
const LEDGER_COLUMNS = [
  'id', 'requested_at', 'requester', 'project',
  'vercel_project', 'environment', 'channel', 'reason_what',
  'reason_why_prod', 'reason_verified', 'status', 'charge',
  'justification', 'confirmed_by', 'deployment_id',
  'deployment_url', 'outcome', 'verified_live', 'defect',
  'emergency', 'deploy_token', 'token_minted_at',
  'token_verified_at', 'token_verify_url', 'token_observed',
  'verification_note', 'created_at', 'updated_at',
];

const validSlug = (slug) => Boolean(slug) && SLUG_RE.test(slug);
const clean = (v) => typeof v === 'string' && v.trim() ? v.trim() : null;

function bearerToken(vars) {
  if (vars.BUDGET_TOKEN) return vars.BUDGET_TOKEN;
  const p = vars.BUDGET_TOKEN_FILE || '';
  if (!p) return '';
  try {
    for (const raw of fs.readFileSync(p, 'utf8').split('\n')) {
      const line = raw.trim();
      if (line.startsWith('BUDGET_TOKEN='))
        return line.split('=').slice(1).join('=').trim()
          .replace(/^["']+|["']+$/g, '');
      if (line && !line.includes('=') && !line.startsWith('#'))
        return line;
    }
  } catch { return ''; }
  return '';
}

function connect(vars) {
  const db = openDb(vars.BUDGET_DB);
  db.exec(`CREATE TABLE IF NOT EXISTS env_switches (
    slug TEXT PRIMARY KEY,
    mode TEXT NOT NULL DEFAULT 'prod',
    updated_at TEXT, updated_by TEXT, reason TEXT)`);
  // ledger table is app.py's schema; a preview db gets the
  // minimal ledger here so flips ledger identically.
  db.exec('CREATE TABLE IF NOT EXISTS ledger ('
    + 'id TEXT PRIMARY KEY, requested_at TEXT NOT NULL,'
    + 'requester TEXT, project TEXT NOT NULL,'
    + 'vercel_project TEXT,'
    + "environment TEXT NOT NULL DEFAULT 'production',"
    + "channel TEXT NOT NULL DEFAULT 'vercel',"
    + 'reason_what TEXT, reason_why_prod TEXT,'
    + 'reason_verified TEXT, status TEXT NOT NULL,'
    + 'charge TEXT, justification TEXT, confirmed_by TEXT,'
    + 'deployment_id TEXT, deployment_url TEXT, outcome TEXT,'
    + 'verified_live INTEGER,'
    + 'defect INTEGER NOT NULL DEFAULT 0,'
    + 'emergency INTEGER NOT NULL DEFAULT 0,'
    + 'created_at TEXT NOT NULL, updated_at TEXT NOT NULL,'
    + 'deploy_token TEXT, token_minted_at TEXT,'
    + 'token_verified_at TEXT, token_verify_url TEXT,'
    + 'token_observed TEXT, verification_note TEXT)');
  return db;
}

function getSwitch(db, slug) {
  const row = db.query('SELECT slug, mode, updated_at, updated_by, '
    + 'reason FROM env_switches WHERE slug=?').get(slug);
  if (!row) return { slug, mode: 'prod', updated_at: null,
    updated_by: null, reason: null, source: 'default' };
  return { ...row, source: 'switch' };
}

function flipSwitch(db, slug, payload) {
  const atIso = isoNow();
  if (!validSlug(slug)) return { error: 'invalid slug', missing: [] };
  payload = payload && typeof payload === 'object' && !Array.isArray(payload)
    ? payload : {};
  const mode = clean(payload.mode);
  const reason = clean(payload.reason);
  const updatedBy = clean(payload.updated_by) || clean(payload.requester);
  const missing = [['mode', mode], ['reason', reason],
    ['updated_by', updatedBy]].filter(([, v]) => !v).map(([n]) => n);
  if (missing.length)
    return { error: 'missing required fields', missing };
  if (!MODES.includes(mode))
    return { error: 'mode must be prod or preview', missing: [] };
  const before = getSwitch(db, slug);
  db.query('INSERT INTO env_switches VALUES (?,?,?,?,?) '
    + 'ON CONFLICT(slug) DO UPDATE SET mode=excluded.mode, '
    + 'updated_at=excluded.updated_at, '
    + 'updated_by=excluded.updated_by, reason=excluded.reason')
    .run(slug, mode, atIso, updatedBy, reason);
  const after = getSwitch(db, slug);
  const fields = {
    project: slug, requester: updatedBy, vercel_project: slug,
    channel: 'switch',
    environment: mode === 'preview' ? 'preview' : 'production',
    reason_what: `switch ${slug}: ${before.mode} -> ${mode}`,
    reason_why_prod: reason,
    reason_verified: 'switch api flip; ssr router reads '
      + 'the switch per request',
    status: 'deployed', charge: 'unbudgeted',
  };
  const entryId = crypto.randomUUID();
  const values = LEDGER_COLUMNS.map((col) => {
    if (col === 'id') return entryId;
    if (['requested_at', 'created_at', 'updated_at'].includes(col))
      return atIso;
    if (col === 'defect' || col === 'emergency') return 0;
    return fields[col] ?? null;
  });
  db.query(`INSERT INTO ledger (${LEDGER_COLUMNS.join(', ')}) `
    + `VALUES (${LEDGER_COLUMNS.map(() => '?').join(', ')})`)
    .run(...values);
  return { result: { before, after, ledger_id: entryId } };
}

export default async function handler(req, ctx) {
  const vars = ctx.vars;
  const url = new URL(req.url);
  const path = url.pathname.replace(/\/+$/, '') || '/';
  const authed = () => bearerOk(req, bearerToken(vars));

  if (req.method === 'GET' || req.method === 'HEAD') {
    if (path === '/health')
      return jsonRes(200, { ok: true, service: 'switch-writer' });
    const modeMatch = path.match(/^\/switch\/([^/]+)\/mode$/);
    if (modeMatch) {
      const slug = decodeURIComponent(modeMatch[1]);
      if (!validSlug(slug)) return jsonRes(400, { error: 'invalid slug' });
      const db = connect(vars);
      try {
        return jsonRes(200, { slug, mode: getSwitch(db, slug).mode });
      } finally { db.close(); }
    }
    if (path !== '/switch' && !/^\/switch\/[^/]+$/.test(path))
      return jsonRes(404, { error: 'no such route' });
    if (!authed()) return jsonRes(401, { error: 'bearer token required' });
    const db = connect(vars);
    try {
      if (path === '/switch')
        return jsonRes(200, { switches: db.query(
          'SELECT slug, mode, updated_at, updated_by, reason '
          + 'FROM env_switches ORDER BY slug').all() });
      const slug = decodeURIComponent(path.split('/')[2]);
      if (!validSlug(slug)) return jsonRes(400, { error: 'invalid slug' });
      return jsonRes(200, { switch: getSwitch(db, slug) });
    } finally { db.close(); }
  }

  if (req.method === 'POST') {
    const match = path.match(/^\/switch\/([^/]+)$/);
    if (!match) return jsonRes(404, { error: 'no such route' });
    if (!authed()) return jsonRes(401, { error: 'bearer token required' });
    const raw = await readBody(req, 64 * 1024);
    if (raw === null)
      return jsonRes(413, { error: 'body over the 64k cap' });
    const { payload, error } = parseJson(raw);
    if (error) return jsonRes(400, { error });
    const db = connect(vars);
    try {
      const out = flipSwitch(db, decodeURIComponent(match[1]), payload);
      if (out.error)
        return jsonRes(400, { error: out.error, missing: out.missing });
      return jsonRes(200, out.result);
    } finally { db.close(); }
  }

  return textRes(501, 'not implemented\n');
}
