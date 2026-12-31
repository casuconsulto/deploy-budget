// tasks native module, ported from tasks-api app.py.
// durable task store: unified-auth oidc session (slice 2,
// scopes tasks:tasks:read/write + tasks:dispatch:send),
// read/bridge bearer tokens (agent lane, unchanged),
// dispatch to bidipoqo, no delete endpoint, no
// unauthenticated public read beyond health +
// deploy-token. the passcode form, per-host passkey
// ceremony, and tasks_session cookie are gone — never
// accepted. config from ctx.vars only.
// json shape matches fastapi/starlette: compact separators,
// content-type application/json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pyJson, esc, isoNow, timingEq, bearer,
  openDb, tableCols } from '../_shared/http.js';
import { beginLogin, csrfOk, endSession, handleCallback,
  liveSession, oidcConfig, requireScope }
  from '../_shared/oidc.js';

const AREAS = new Set(['health', 'recovery', 'music', 'money',
  'systems', 'making', 'messages']);
const STATUSES = new Set(['needs_you', 'waiting', 'working',
  'watching']);
const PRIORITIES = new Set(['high', 'low', 'none']);
const STATES = new Set(['active', 'hibernating', 'na', 'done']);
const DISPATCH_STATES = new Set(['queued', 'working', 'ready',
  'done', 'error']);
const BIDIPOQO_SUBMIT_URL =
  'http://127.0.0.1:8004/api/bidipoqo/submit-machine';
const MAX_INSTRUCTION = 2000;
const MAX_TEXT = 20000;

function tasksOidc(ctx) {
  const preview = ctx.env === 'preview';
  return oidcConfig(ctx, {
    clientId: preview ? 'tasks-preview' : 'tasks',
    secretVar: preview
      ? 'AUTH_CLIENT_TASKS_PREVIEW_SECRET'
      : 'AUTH_CLIENT_TASKS_SECRET',
    redirectUri: preview
      ? 'https://tasks.preview.casuconsulto.click/tasks/auth/callback'
      : 'https://api.casuconsulto.click/tasks/auth/callback',
    scopes: ['tasks:tasks:read', 'tasks:tasks:write',
      'tasks:dispatch:send'],
    cookie: '__Host-tasks_session',
  });
}

function jsonRes(status, obj, extra = {}) {
  return new Response(JSON.stringify(obj), { status,
    headers: { 'content-type': 'application/json', ...extra } });
}
const err = (status, message) =>
  jsonRes(status, { ok: false, error: message });
function htmlRes(status, body) {
  return new Response(body, { status, headers: {
    'content-type': 'text/html; charset=utf-8' } });
}
function redirect(location, extra = {}) {
  return new Response('', { status: 303,
    headers: { location, ...extra } });
}

function openStore(vars) {
  const dataDir = vars.TASKS_DATA_DIR || 'data';
  fs.mkdirSync(dataDir, { recursive: true });
  const db = openDb(path.join(dataDir, 'tasks.db'));
  db.exec('CREATE TABLE IF NOT EXISTS tasks'
    + ' (id TEXT PRIMARY KEY, area TEXT NOT NULL,'
    + ' headline TEXT NOT NULL,'
    + "  summary TEXT NOT NULL DEFAULT '',"
    + " details TEXT NOT NULL DEFAULT '',"
    + "  request TEXT NOT NULL DEFAULT '', source TEXT,"
    + "  status TEXT NOT NULL DEFAULT 'working',"
    + "  priority TEXT NOT NULL DEFAULT 'none',"
    + "  state TEXT NOT NULL DEFAULT 'active',"
    + '  recurring INTEGER NOT NULL DEFAULT 0,'
    + '  created_at TEXT NOT NULL, updated_at TEXT NOT NULL,'
    + "  done_at TEXT, source_date TEXT NOT NULL DEFAULT '')");
  db.exec('CREATE TABLE IF NOT EXISTS history'
    + ' (id INTEGER PRIMARY KEY AUTOINCREMENT,'
    + ' task_id TEXT NOT NULL,'
    + '  ts TEXT NOT NULL, action TEXT NOT NULL,'
    + " note TEXT NOT NULL DEFAULT '',"
    + "  changes TEXT NOT NULL DEFAULT '{}')");
  const cols = tableCols(db, 'tasks');
  for (const [col, ddl] of [
      ['dispatch_state', 'TEXT'],
      ['dispatch_job_id', 'TEXT'],
      ['dispatch_report', "TEXT NOT NULL DEFAULT ''"],
      ['dispatch_updated_at', 'TEXT'],
      ['calendar_event_id', 'TEXT'],
      ['calendar_html_link', 'TEXT'],
      ['starts_at', 'TEXT'],
      ['due_at', 'TEXT']])
    if (!cols.has(col))
      db.exec(`ALTER TABLE tasks ADD COLUMN ${col} ${ddl}`);
  return db;
}

function logHistory(db, taskId, action, note, changes) {
  db.query('INSERT INTO history (task_id, ts, action, note,'
    + ' changes) VALUES (?,?,?,?,?)')
    .run(taskId, isoNow(), action, note || '',
      pyJson(changes || {}));
}

const seededDirs = new Set();
function seedIfEmpty(db, vars) {
  const key = vars.TASKS_DATA_DIR || 'data';
  if (seededDirs.has(key)) return;
  seededDirs.add(key);
  const n = db.query('SELECT COUNT(*) AS n FROM tasks').get().n;
  if (n) return;
  const seedPath = vars.TASKS_SEED_FILE;
  if (!seedPath || !fs.existsSync(seedPath)) return;
  const seed = JSON.parse(fs.readFileSync(seedPath, 'utf8'));
  const now = isoNow();
  // python seed insert lists 19 columns but binds 15 values
  // (calendar fields missing), so a fresh store with
  // seed.json crashes startup upstream. supplied here
  // instead of replicated: bootstrap works, live store
  // (non-empty) unaffected either way.
  for (const t of seed.tasks) {
    db.query('INSERT INTO tasks (id, area, headline, summary,'
      + ' details, request, source, status, priority, state,'
      + ' recurring, created_at, updated_at, done_at,'
      + ' source_date, calendar_event_id, calendar_html_link,'
      + ' starts_at, due_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(t.id, t.area, t.headline, t.summary,
        t.details ?? '', t.request ?? '',
        t.source ? pyJson(t.source) : null,
        t.status, t.priority, t.state, t.recurring ? 1 : 0,
        t.created_at ?? now, t.updated_at ?? now,
        t.done_at ?? null, t.source_date ?? '',
        t.calendar_event_id ?? null,
        t.calendar_html_link ?? null,
        t.starts_at ?? null, t.due_at ?? null);
    logHistory(db, t.id, 'created',
      'seeded from dash data 2026-12-09', {});
  }
}

function taskRow(row) {
  if (!row) return null;
  const d = { ...row };
  d.recurring = Boolean(d.recurring);
  d.source = d.source ? JSON.parse(d.source) : null;
  return d;
}

// scope guards: oidc session scopes, or the agent-lane
// bearer tokens (read = read-only, bridge = read+write+
// dispatch, as before). a read-only session cannot write
// or dispatch; bearer tokens are not ambient, so csrf
// binds session mutations only.
const bearerIs = (vars, req, name) =>
  Boolean(vars[name]) && timingEq(bearer(req).trim(), vars[name]);
const bridgeAuthed = (vars, req) =>
  bearerIs(vars, req, 'TASKS_BRIDGE_TOKEN');
const canRead = (vars, req, session) =>
  requireScope(session, 'tasks:tasks:read')
  || bearerIs(vars, req, 'TASKS_READ_TOKEN')
  || bridgeAuthed(vars, req);
const canWrite = (vars, req, session) =>
  requireScope(session, 'tasks:tasks:write')
  || bridgeAuthed(vars, req);
const canDispatch = (vars, req, session) =>
  requireScope(session, 'tasks:dispatch:send')
  || bridgeAuthed(vars, req);
// null = ok; csrf binds only when the session is the
// credential (no bridge bearer riding along).
function csrfGate(vars, req, session, fields = {}) {
  if (!session || bridgeAuthed(vars, req)) return null;
  return csrfOk(req, session, fields)
    ? null : err(403, 'csrf check failed');
}
function cleanText(text, required = false) {
  if (text === null || text === undefined)
    return required ? '' : null;
  const t = String(text)
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '').trim();
  if (required && !t) return '';
  return t.slice(0, MAX_TEXT);
}

async function bodyText(req) {
  return Buffer.from(await req.arrayBuffer()).toString('utf8');
}

async function jsonBody(req) {
  try {
    const body = JSON.parse(await bodyText(req));
    return body && typeof body === 'object' && !Array.isArray(body)
      ? body : {};
  } catch { return {}; }
}

async function formBody(req) {
  const ctype = req.headers.get('content-type') || '';
  if (ctype.includes('multipart/form-data')) {
    const form = await req.formData();
    const out = {};
    for (const [k, v] of form.entries())
      if (!(k in out)) out[k] = typeof v === 'string' ? v : '';
    return out;
  }
  const params = new URLSearchParams(await bodyText(req));
  const out = {};
  for (const [k, v] of params.entries())
    if (!(k in out)) out[k] = v;
  return out;
}

function listTasks(db, q) {
  const filters = [], params = [];
  for (const [field, allowed] of [['area', AREAS],
      ['status', STATUSES], ['priority', PRIORITIES],
      ['state', STATES]]) {
    const v = q.get(field);
    if (v) {
      if (!allowed.has(v))
        return [null, err(400, `bad ${field}: ${v}`)];
      filters.push(`${field} = ?`);
      params.push(v);
    }
  }
  const rec = q.get('recurring');
  if (rec !== null) {
    if (rec !== 'true' && rec !== 'false')
      return [null, err(400, `bad recurring: ${rec}`)];
    filters.push('recurring = ?');
    params.push(rec === 'true' ? 1 : 0);
  }
  const where = filters.length
    ? 'WHERE ' + filters.join(' AND ') : '';
  const rows = db.query(
    `SELECT * FROM tasks ${where} ORDER BY area, id`)
    .all(...params);
  return [rows.map(taskRow), null];
}

function getTask(db, taskId) {
  return taskRow(db.query('SELECT * FROM tasks WHERE id = ?')
    .get(taskId));
}

function validateFields(body) {
  const out = {};
  for (const field of ['area', 'headline', 'summary', 'details',
      'request', 'status', 'priority', 'state']) {
    if (field in body) {
      const v = cleanText(body[field], field === 'headline');
      if (field === 'headline' && !v)
        return [null, 'headline is required'];
      out[field] = v;
    }
  }
  if ('area' in out && !AREAS.has(out.area))
    return [null, `bad area: ${out.area}`];
  if ('status' in out && !STATUSES.has(out.status))
    return [null, `bad status: ${out.status}`];
  if ('priority' in out && !PRIORITIES.has(out.priority))
    return [null, `bad priority: ${out.priority}`];
  if ('state' in out && !STATES.has(out.state))
    return [null, `bad state: ${out.state}`];
  if ('dispatch_state' in body) {
    const v = cleanText(body.dispatch_state) || '';
    if (!DISPATCH_STATES.has(v))
      return [null, `bad dispatch_state: ${v}`];
    out.dispatch_state = v;
  }
  if ('dispatch_report' in body)
    out.dispatch_report = cleanText(body.dispatch_report) || '';
  if ('dispatch_job_id' in body)
    out.dispatch_job_id = cleanText(body.dispatch_job_id) || '';
  if ('source' in body) {
    const src = body.source;
    if (src === null || src === '') out.source = null;
    else if (typeof src === 'object' && !Array.isArray(src))
      out.source = pyJson(src);
    else out.source = pyJson({ label: String(src) });
  }
  if ('recurring' in body)
    out.recurring = [true, 1, 'true', '1']
      .includes(body.recurring) ? 1 : 0;
  if ('source_date' in body)
    out.source_date = cleanText(body.source_date) || '';
  for (const field of ['calendar_event_id', 'calendar_html_link',
      'starts_at', 'due_at']) {
    if (field in body) {
      const v = cleanText(body[field]) || null;
      if (v && (field === 'starts_at' || field === 'due_at')
          && !isIso8601(v))
        return [null, `bad ${field}: not iso-8601`];
      out[field] = v;
    }
  }
  return [out, null];
}

function isIso8601(v) {
  // python datetime.fromisoformat after Z -> +00:00
  const s = v.replace(/Z/g, '+00:00');
  return /^\d{4}-\d{2}-\d{2}([T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:\d{2}(:\d{2})?)?)?$/
    .test(s) && !Number.isNaN(Date.parse(s));
}

function applyUpdate(db, taskId, fields, note, action = 'updated') {
  const now = isoNow();
  fields = { ...fields };
  if (Object.keys(fields).some((k) => k.startsWith('dispatch_')))
    fields.dispatch_updated_at = now;
  let changes = {};
  const keys = Object.keys(fields);
  if (keys.length) {
    db.query(`UPDATE tasks SET ${keys.map((k) => `${k} = ?`)
      .join(', ')}, updated_at = ? WHERE id = ?`)
      .run(...keys.map((k) => fields[k]), now, taskId);
    changes = { ...fields };
  } else {
    db.query('UPDATE tasks SET updated_at = ? WHERE id = ?')
      .run(now, taskId);
  }
  if (action === 'checked') {
    db.query("UPDATE tasks SET state = 'done', done_at = ?"
      + ' WHERE id = ?').run(now, taskId);
    changes.state = 'done';
    changes.done_at = now;
  }
  logHistory(db, taskId, action, note || '', changes);
  return getTask(db, taskId);
}

function composeDispatchMessage(task, history, instruction) {
  const hist = history.map((h) =>
    `${h.ts} — ${h.action} — ${h.note || ''}`).join('; ')
    || '(no history)';
  return 'You are handling a dispatched task from oz\'s Muse Dash.\n'
    + `Dispatch job for task ${task.id}. (Your bidipoqo job id is recorded on `
    + `the task as dispatch_job_id — read it from GET /tasks/${task.id} if you `
    + 'need it.)\n'
    + '\n'
    + `Task: ${task.headline} (area: ${task.area}, status: ${task.status}, priority: ${task.priority}, state: ${task.state})\n`
    + `Summary: ${task.summary}\n`
    + `Details: ${task.details}\n`
    + `Request: ${task.request}\n`
    + `Latest history: ${hist}\n`
    + '\n'
    + `Oz's instruction: ${instruction}\n`
    + '\n'
    + 'Do the work, or investigate it if you cannot do it directly. Rules:\n'
    + '- If you can complete the task, complete it — but only mark it done when\n'
    + '  the done-ness is verifiable from a live source or a file you can read.\n'
    + '  Never mark done on your own say-so.\n'
    + '- Never delete the task. Never change its headline or id.\n'
    + '- Write back through the tasks API with the bridge token. Read the token\n'
    + '  from ~/.config/tasks/bridge-token on this VM (read the file; never\n'
    + '  print the value, never put it in a result, a file, or a message):\n'
    + `  - When you start: PATCH https://api.casuconsulto.click/tasks/${task.id}\n`
    + '    {"dispatch_state": "working"} with Authorization: Bearer <token>.\n'
    + '  - When finished: PATCH the same URL with {"dispatch_state": "done",\n'
    + '    "dispatch_report": "<what you did>"} ONLY if the task is verifiably\n'
    + `    complete (and then also POST /tasks/${task.id}/check with a note), or\n`
    + '    {"dispatch_state": "ready", "dispatch_report": "<what needs to go\n'
    + '    next, and exactly what decision oz needs to make>"} if it needs oz.\n'
    + '  - On failure: {"dispatch_state": "error", "dispatch_report":\n'
    + '    "<what failed>"}.\n'
    + '- Also write your normal result to the spool as usual; the tasks API\n'
    + '  write-back is what the dash displays.\n';
}

async function submitToBidipoqo(vars, text) {
  const token = vars.BIDIPOQO_SUBMIT_TOKEN;
  if (!token)
    return [null, 'BIDIPOQO_SUBMIT_TOKEN is not configured'];
  const url = vars.BIDIPOQO_SUBMIT_URL || BIDIPOQO_SUBMIT_URL;
  for (let attempt = 1; attempt <= 2; attempt++) {
    let resp;
    try {
      resp = await fetch(url, { method: 'POST',
        headers: { authorization: 'Bearer ' + token,
          'content-type': 'application/json' },
        body: JSON.stringify({ text }),
        signal: AbortSignal.timeout(30000) });
    } catch (e) {
      if (attempt === 1) continue;
      return [null,
        `bidipoqo submit failed: network error: ${e.message}`];
    }
    if (!resp.ok) {
      const detail = (await resp.text()).slice(0, 500);
      return [null,
        `bidipoqo submit failed: HTTP ${resp.status} ${detail}`];
    }
    let data;
    try { data = await resp.json(); } catch { data = null; }
    if (!data || typeof data !== 'object' || !data.ok || !data.id)
      return [null, 'bidipoqo submit failed: unexpected response: '
        + pyJson(data).slice(0, 300)];
    return [data.id, null];
  }
  return [null, 'bidipoqo submit failed: unknown error'];
}

function page(title, body) {
  return "<!doctype html><html><head><meta charset='utf-8'>"
    + "<meta name='viewport' content='width=device-width, initial-scale=1'>"
    + `<title>${esc(title)}</title>`
    + '<style>body{font-family:system-ui,sans-serif;max-width:720px;'
    + 'margin:2em auto;padding:0 1em;line-height:1.5}'
    + 'table{border-collapse:collapse;width:100%}'
    + 'td,th{border:1px solid #888;padding:.4em;text-align:left;vertical-align:top}'
    + 'input,select,textarea{font:inherit;max-width:100%}'
    + `.low{color:#666}</style></head><body>${body}</body></html>`;
}

const csrfField = (csrf) => csrf
  ? `<input type='hidden' name='csrf' value='${esc(csrf)}'>` : '';

function viewHtml(url, tasks, csrf) {
  const q = url.searchParams;
  const area = q.get('area') || '';
  const state = q.get('state') ?? 'active';
  const rec = q.get('recurring') || '';
  const opt = (value, label, current) =>
    `<option value='${value}'${current === value ? ' selected' : ''}>${label}</option>`;
  const filters = "<form method='get' action='/tasks/view'>"
    + `area <select name='area'>${['', ...[...AREAS].sort()]
        .map((v) => opt(v, v || 'all', area)).join('')}</select> `
    + `state <select name='state'>${['', ...[...STATES].sort()]
        .map((v) => opt(v, v || 'all', state)).join('')}</select> `
    + `recurring <select name='recurring'>${['', 'true', 'false']
        .map((v) => opt(v, v || 'all', rec)).join('')}</select> `
    + "<button type='submit'>filter</button></form>";
  const rows = tasks.map((t) => {
    let check = '';
    if (t.state === 'active')
      check = `<form method='post' action='/tasks/${esc(t.id)}/check'>`
        + csrfField(csrf)
        + `<input type='hidden' name='next' value='/tasks/view?${esc(url.search.slice(1))}'>`
        + "<input name='note' placeholder='note (optional)' size='18'> "
        + "<button type='submit'>done</button></form>";
    return `<tr><td><a href='/tasks/${esc(t.id)}'>${esc(t.headline)}</a></td>`
      + `<td>${esc(t.area)}</td><td>${esc(t.status)}</td>`
      + `<td>${esc(t.priority)}</td><td>${esc(t.state)}</td>`
      + `<td>${esc(t.summary)}<br>${check}</td></tr>`;
  });
  const table = rows.length
    ? '<table><tr><th>task</th><th>area</th><th>status</th>'
      + '<th>priority</th><th>state</th><th>summary</th></tr>'
      + rows.join('') + '</table>'
    : '<p>no tasks match.</p>';
  return page('tasks',
    `<h1>tasks (${tasks.length})</h1>${filters}${table}`
    + "<form method='post' action='/tasks/auth/logout'>"
    + csrfField(csrf)
    + "<button type='submit'>sign out</button></form>");
}

function taskHtml(task, history, csrf) {
  const opt = (value, current) =>
    `<option value='${value}'${current === value ? ' selected' : ''}>${value}</option>`;
  const hist = history.map((h) =>
    `<li>${esc(h.ts)} — <strong>${esc(h.action)}</strong> ${esc(h.note || '')}</li>`)
    .join('');
  return page(task.headline,
    "<p><a href='/tasks/view'>&larr; all tasks</a></p>"
    + `<h1>${esc(task.headline)}</h1>`
    + `<p><strong>${esc(task.area)}</strong> · ${esc(task.status)} · ${esc(task.priority)} · ${esc(task.state)} · recurring: ${task.recurring ? 'yes' : 'no'}</p>`
    + `<p>${esc(task.summary)}</p><pre>${esc(task.details || '')}</pre>`
    + '<h2>check off</h2>'
    + `<form method='post' action='/tasks/${esc(task.id)}/check'>`
    + csrfField(csrf)
    + "<input name='note' placeholder='note (optional)' size='30'> "
    + "<button type='submit'>mark done</button></form>"
    + '<h2>edit</h2>'
    + `<form method='post' action='/tasks/${esc(task.id)}/update'>`
    + csrfField(csrf)
    + `<label>summary<br><textarea name='summary' rows='3' cols='60'>${esc(task.summary)}</textarea></label><br>`
    + `status <select name='status'>${[...STATUSES].sort()
        .map((v) => opt(v, task.status)).join('')}</select> `
    + `priority <select name='priority'>${[...PRIORITIES].sort()
        .map((v) => opt(v, task.priority)).join('')}</select> `
    + `state <select name='state'>${[...STATES].sort()
        .map((v) => opt(v, task.state)).join('')}</select><br><br>`
    + "<label>note<br><input name='note' size='40'></label><br><br>"
    + "<button type='submit'>save</button></form>"
    + `<h2>history</h2><ul>${hist || '<li>no history yet</li>'}</ul>`);
}

export default async function handler(req, ctx) {
  const vars = ctx.vars || {};
  const url = new URL(req.url);
  const inner = url.pathname === '/' ? '' : url.pathname;
  const route = '/tasks' + inner;
  const method = req.method === 'HEAD' ? 'GET' : req.method;

  const oidc = tasksOidc(ctx);
  if (route === '/tasks/auth/callback' && method === 'GET')
    return handleCallback(req, ctx, oidc);
  const session = await liveSession(req, ctx, oidc);

  const db = openStore(vars);
  try {
    seedIfEmpty(db, vars);
    const res = await dispatch(ctx, vars, db, req, url, route,
      method, session, oidc);
    // cors parity: starlette adds allow-origin when an origin
    // header rides the request (preflight never reaches the
    // module; the router answers options itself).
    if (req.headers.get('origin') && !res.headers.has(
        'access-control-allow-origin')) {
      const headers = new Headers(res.headers);
      headers.set('access-control-allow-origin', '*');
      headers.append('vary', 'Origin');
      return new Response(
        req.method === 'HEAD' ? null : res.body,
        { status: res.status, headers });
    }
    if (req.method === 'HEAD')
      return new Response(null,
        { status: res.status, headers: res.headers });
    return res;
  } finally {
    db.close();
  }
}

async function dispatch(ctx, vars, db, req, url, route, method,
    session, oidc) {
  const q = url.searchParams;
  const audit = (action) => {
    const verb = String(action).split(' ')[0].replace(/-/g, '_');
    ctx.log?.(`tasks ${action} principal_id=`
      + (session?.principal_id
        || (bridgeAuthed(vars, req) ? 'bridge' : 'read-token')),
      verb === 'scope_denied' ? 'warning' : 'info',
      `tasks.${verb}`,
      { actor: session?.principal_id || null });
  };

  if (route === '/tasks/.deploy-token' && method === 'GET') {
    const p = vars.TASKS_DEPLOY_TOKEN_FILE;
    if (p && fs.existsSync(p) && fs.statSync(p).isFile())
      return new Response(
        fs.readFileSync(p, 'utf8').trim() + '\n',
        { status: 200, headers: {
          'content-type': 'text/plain; charset=utf-8' } });
    return err(404, 'no deploy token');
  }
  if (route === '/tasks/health' && method === 'GET') {
    const n = db.query('SELECT COUNT(*) AS n FROM tasks').get().n;
    return jsonRes(200, { ok: true, tasks: n, service: 'tasks' });
  }
  if (route === '/tasks' && method === 'GET') {
    if (!canRead(vars, req, session)) return err(401, 'unauthorized');
    const [tasks, error] = listTasks(db, q);
    if (error) return error;
    return jsonRes(200, { ok: true, tasks, count: tasks.length });
  }
  if (route === '/tasks' && method === 'POST') {
    if (!canWrite(vars, req, session)) return err(401, 'unauthorized');
    let body;
    try { body = JSON.parse(await bodyText(req)); }
    catch { return err(400, 'bad json'); }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return err(400, 'bad json');
    const denied = csrfGate(vars, req, session, body);
    if (denied) return denied;
    let taskId = cleanText(body.id) || '';
    if (!taskId) {
      const base = String(body.headline || '').toLowerCase()
        .replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
      taskId = (base || 'task') + '-'
        + crypto.randomUUID().replace(/-/g, '').slice(0, 6);
    }
    if (!/^[a-z0-9][a-z0-9\-_]*$/.test(taskId))
      return err(400, 'bad id');
    const [fields, error] = validateFields(body);
    if (error) return err(400, error);
    if (!fields.headline) return err(400, 'headline is required');
    if (!AREAS.has(fields.area)) return err(400, 'area is required');
    const now = isoNow();
    if (db.query('SELECT 1 FROM tasks WHERE id = ?').get(taskId))
      return err(409, `id already exists: ${taskId}`);
    db.query('INSERT INTO tasks (id, area, headline, summary,'
      + ' details, request, source, status, priority, state,'
      + ' recurring, created_at, updated_at, done_at,'
      + ' source_date, calendar_event_id, calendar_html_link,'
      + ' starts_at, due_at)'
      + ' VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(taskId, fields.area, fields.headline,
        fields.summary ?? '', fields.details ?? '',
        fields.request ?? '', fields.source ?? null,
        fields.status ?? 'working', fields.priority ?? 'none',
        fields.state ?? 'active', fields.recurring ?? 0,
        body.created_at || now, now, null,
        fields.source_date ?? '', fields.calendar_event_id ?? null,
        fields.calendar_html_link ?? null,
        fields.starts_at ?? null, fields.due_at ?? null);
    logHistory(db, taskId, 'created',
      cleanText(body.note) || '', {});
    audit(`create ${taskId}`);
    return jsonRes(201, { ok: true, task: getTask(db, taskId) });
  }
  if (route === '/tasks/export' && method === 'GET') {
    if (!canRead(vars, req, session)) return err(401, 'unauthorized');
    const tasks = db.query(
      'SELECT * FROM tasks ORDER BY area, id').all().map(taskRow);
    const history = db.query(
      'SELECT * FROM history ORDER BY id').all();
    return jsonRes(200, { ok: true, exported_at: isoNow(),
      tasks, history });
  }
  if (route === '/tasks/view' && method === 'GET') {
    if (!canRead(vars, req, session)) {
      if (session) {
        audit('scope-denied tasks:tasks:read');
        return err(403, 'missing scope tasks:tasks:read');
      }
      return beginLogin(oidc,
        { returnTo: '/tasks/view' + url.search });
    }
    const [tasks, error] = listTasks(db, q);
    if (error) return error;
    return htmlRes(200, viewHtml(url, tasks, session?.csrf));
  }
  if (route === '/tasks/auth' && method === 'GET') {
    let nxt = q.get('next') || '/tasks/view';
    if (!nxt.startsWith('/tasks')
        || nxt.startsWith('//')) nxt = '/tasks/view';
    if (session && canRead(vars, req, session))
      return redirect(nxt);
    return beginLogin(oidc, { returnTo: nxt });
  }
  if (route === '/tasks/auth' && method === 'POST')
    return err(410, 'passcode login retired; '
      + 'sign in at /tasks/auth');
  if (route.startsWith('/tasks/auth/passkey/'))
    return err(410, 'per-host passkey login retired; '
      + 'sign in at /tasks/auth');
  if (route === '/tasks/auth/logout' && method === 'POST') {
    const form = await formBody(req).catch(() => ({}));
    const denied = csrfGate(vars, req, session, form);
    if (denied) return denied;
    const res = endSession(req, oidc, '/tasks/view');
    const headers = new Headers(res.headers);
    headers.append('set-cookie',
      'tasks_session=; HttpOnly; SameSite=Strict; '
      + 'Path=/tasks; Max-Age=0');
    return new Response(null, { status: 303, headers });
  }

  const m = route.match(/^\/tasks\/([^/]+)(\/.*)?$/);
  if (m) {
    const taskId = decodeURIComponent(m[1]);
    const sub = m[2] || '';
    if (sub === '' && method === 'GET') {
      if (!canRead(vars, req, session)) return err(401, 'unauthorized');
      const task = getTask(db, taskId);
      if (!task) return err(404, `no such task: ${taskId}`);
      const history = db.query('SELECT * FROM history'
        + ' WHERE task_id = ? ORDER BY id').all(taskId);
      if ((req.headers.get('accept') || '').includes('text/html'))
        return htmlRes(200, taskHtml(task, history, session?.csrf));
      return jsonRes(200, { ok: true, task, history });
    }
    if (sub === '/history' && method === 'GET') {
      if (!canRead(vars, req, session)) return err(401, 'unauthorized');
      if (!getTask(db, taskId))
        return err(404, `no such task: ${taskId}`);
      const history = db.query('SELECT * FROM history'
        + ' WHERE task_id = ? ORDER BY id').all(taskId);
      return jsonRes(200, { ok: true, task_id: taskId, history });
    }
    if (sub === '' && method === 'PATCH') {
      if (!canWrite(vars, req, session)) return err(401, 'unauthorized');
      let body;
      try { body = JSON.parse(await bodyText(req)); }
      catch { return err(400, 'bad json'); }
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return err(400, 'bad json');
      const denied = csrfGate(vars, req, session, body);
      if (denied) return denied;
      const [fields, error] = validateFields(body);
      if (error) return err(400, error);
      const task = getTask(db, taskId);
      if (!task) return err(404, `no such task: ${taskId}`);
      if (fields.state === 'done' && task.state !== 'done')
        fields.done_at = isoNow();
      if ('state' in fields && fields.state !== 'done'
          && task.state === 'done')
        fields.done_at = null;
      const updated = applyUpdate(db, taskId, fields,
        cleanText(body.note) || '', 'updated');
      audit(`update ${taskId}`);
      return jsonRes(200, { ok: true, task: updated });
    }
    if (sub === '/dispatch' && method === 'POST') {
      if (!canDispatch(vars, req, session)) {
        if (session) audit('scope-denied tasks:dispatch:send');
        return err(session ? 403 : 401,
          session ? 'missing scope tasks:dispatch:send'
            : 'unauthorized');
      }
      let body;
      try { body = JSON.parse(await bodyText(req)); }
      catch { return err(400, 'bad json'); }
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return err(400, 'bad json');
      const denied = csrfGate(vars, req, session, body);
      if (denied) return denied;
      audit(`dispatch ${taskId}`);
      const instruction = cleanText(body.instruction) || '';
      if (!instruction) return err(400, 'instruction is required');
      if (instruction.length > MAX_INSTRUCTION)
        return err(400, 'instruction is too long (max '
          + `${MAX_INSTRUCTION} chars)`);
      db.exec('BEGIN IMMEDIATE');
      let task, history;
      try {
        task = getTask(db, taskId);
        if (!task) {
          db.exec('ROLLBACK');
          return err(404, `no such task: ${taskId}`);
        }
        if (['queued', 'working'].includes(task.dispatch_state)) {
          db.exec('ROLLBACK');
          return jsonRes(409, { ok: false,
            error: 'dispatch already active' });
        }
        history = db.query('SELECT * FROM history'
          + ' WHERE task_id = ? ORDER BY id DESC LIMIT 5')
          .all(taskId).reverse();
        const now = isoNow();
        db.query("UPDATE tasks SET dispatch_state = 'queued',"
          + " dispatch_report = '', dispatch_job_id = NULL,"
          + ' dispatch_updated_at = ?, updated_at = ?'
          + ' WHERE id = ?').run(now, now, taskId);
        logHistory(db, taskId, 'dispatched', instruction, {});
        db.exec('COMMIT');
        task = getTask(db, taskId);
      } catch (e) {
        try { db.exec('ROLLBACK'); } catch {}
        throw e;
      }
      const message = composeDispatchMessage(task, history,
        instruction);
      const [jobId, submitError] =
        await submitToBidipoqo(vars, message);
      if (submitError) {
        const failed = applyUpdate(db, taskId,
          { dispatch_state: 'error',
            dispatch_report: submitError.slice(0, 2000) },
          'dispatch submit failed', 'dispatch_failed');
        return jsonRes(502, { ok: false, error: submitError,
          task: failed });
      }
      const now = isoNow();
      db.query('UPDATE tasks SET dispatch_job_id = ?,'
        + ' dispatch_updated_at = ?, updated_at = ? WHERE id = ?')
        .run(jobId, now, now, taskId);
      return jsonRes(200, { ok: true, task: getTask(db, taskId),
        job_id: jobId });
    }
    if (sub === '/check' && method === 'POST') {
      const ctype = req.headers.get('content-type') || '';
      const isForm = ctype.includes('application/x-www-form-urlencoded')
        || ctype.includes('multipart/form-data');
      if (!canWrite(vars, req, session)) {
        if ((req.headers.get('accept') || '').includes('text/html')
            || ctype.includes('application/x-www-form-urlencoded'))
          return redirect('/tasks/auth?next=/tasks/view');
        return err(401, 'unauthorized');
      }
      let note = '', nextUrl = '/tasks/view', fields = {};
      if (isForm) {
        fields = await formBody(req);
        note = cleanText(fields.note) || '';
        nextUrl = fields.next || '/tasks/view';
      } else {
        fields = await jsonBody(req);
        note = cleanText(fields.note) || '';
      }
      const denied = csrfGate(vars, req, session, fields);
      if (denied) return denied;
      audit(`check ${taskId}`);
      const task = getTask(db, taskId);
      if (!task) return err(404, `no such task: ${taskId}`);
      if (task.state === 'done')
        return jsonRes(200, { ok: true, task, already_done: true });
      const updated = applyUpdate(db, taskId, {}, note, 'checked');
      if (isForm) {
        if (!nextUrl.startsWith('/')) nextUrl = '/tasks/view';
        return redirect(nextUrl);
      }
      return jsonRes(200, { ok: true, task: updated });
    }
    if (sub === '/update' && method === 'POST') {
      if (!canWrite(vars, req, session))
        return redirect('/tasks/auth?next=/tasks/view');
      const form = await formBody(req);
      const denied = csrfGate(vars, req, session, form);
      if (denied) return denied;
      const body = {};
      for (const k of ['headline', 'summary', 'details', 'request',
          'area', 'status', 'priority', 'state', 'source_date'])
        if (form[k] !== undefined) body[k] = form[k];
      if (form.recurring !== undefined)
        body.recurring = form.recurring;
      const [fields, error] = validateFields(body);
      if (error)
        return htmlRes(400, `<p>${esc(error)}</p>`
          + `<p><a href='/tasks/${esc(taskId)}'>back</a></p>`);
      const task = getTask(db, taskId);
      if (!task) return htmlRes(404, '<p>no such task</p>');
      if (fields.state === 'done' && task.state !== 'done')
        fields.done_at = isoNow();
      if ('state' in fields && fields.state !== 'done'
          && task.state === 'done')
        fields.done_at = null;
      applyUpdate(db, taskId, fields,
        cleanText(form.note) || '', 'updated');
      audit(`update ${taskId}`);
      return redirect(`/tasks/${taskId}`);
    }
    if (!['', '/history', '/dispatch', '/check', '/update']
        .includes(sub))
      return jsonRes(404, { detail: 'Not Found' });
    // fastapi shape for known path, wrong method
    return jsonRes(405, { detail: 'Method Not Allowed' },
      { allow: 'GET, POST, PATCH' });
  }
  return jsonRes(404, { detail: 'Not Found' });
}
