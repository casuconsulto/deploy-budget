// tasks native module, ported from tasks-api app.py.
// durable task store: passcode session + passkey sign-in,
// read/bridge bearer tokens, dispatch to bidipoqo, no
// delete endpoint, no unauthenticated public read beyond
// health + deploy-token. config from ctx.vars only.
// json shape matches fastapi/starlette: compact separators,
// content-type application/json.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pyJson, esc, isoNow, sha256hex, timingEq, bearer,
  openDb, tableCols, parseCookies } from '../_shared/http.js';
import * as passkey from './passkey.js';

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
const SESSION_COOKIE_NAME = 'tasks_session';
const SESSION_COOKIE_PATH = '/tasks';
const SESSION_MAX_AGE = 30 * 24 * 3600;
const MAX_TEXT = 20000;
const PASSKEY_ORIGINS = ['https://api.casuconsulto.click',
  'https://tasks.preview.casuconsulto.click'];
const PASSKEY_SURFACE = 'tasks';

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

function sessionSecret(vars) {
  return vars.TASKS_UI_SECRET || vars.TASKS_UI_PASSCODE_HASH
    || vars.TASKS_UI_PASSCODE || '';
}

function signSession(vars, expMs) {
  const payload = Buffer.from(
    JSON.stringify({ v: 1, exp: expMs })).toString('base64url');
  const sig = crypto.createHmac('sha256', sessionSecret(vars))
    .update(payload).digest();
  return `${payload}.${sig.toString('base64url')}`;
}

function verifySession(vars, token) {
  const secret = sessionSecret(vars);
  if (!token || !secret) return false;
  const i = String(token).indexOf('.');
  if (i < 0) return false;
  const payload = String(token).slice(0, i);
  const sig = String(token).slice(i + 1);
  const want = crypto.createHmac('sha256', secret)
    .update(payload).digest().toString('base64url');
  if (!timingEq(sig, want)) return false;
  try {
    const data = JSON.parse(
      Buffer.from(payload, 'base64url').toString('utf8'));
    return data.v === 1 && Number.isInteger(data.exp)
      && data.exp > Date.now();
  } catch { return false; }
}

function authedUi(vars, req) {
  const cookies = parseCookies(req.headers.get('cookie'));
  if (verifySession(vars, cookies[SESSION_COOKIE_NAME] || ''))
    return true;
  const auth = req.headers.get('authorization') || '';
  return auth.startsWith('Bearer ')
    && verifySession(vars, auth.slice(7).trim());
}

function authedRead(vars, req) {
  if (authedUi(vars, req)) return true;
  for (const name of ['TASKS_READ_TOKEN', 'TASKS_BRIDGE_TOKEN']) {
    const token = vars[name];
    if (token && timingEq(bearer(req).trim(), token)) return true;
  }
  return false;
}

function authedWrite(vars, req) {
  if (authedUi(vars, req)) return true;
  const token = vars.TASKS_BRIDGE_TOKEN;
  return Boolean(token) && timingEq(bearer(req).trim(), token);
}

function passcodeMatches(vars, passcode) {
  if (typeof passcode !== 'string' || !passcode) return false;
  const h = vars.TASKS_UI_PASSCODE_HASH;
  if (h) return timingEq(sha256hex(passcode), h.toLowerCase());
  const plain = vars.TASKS_UI_PASSCODE;
  if (!plain) return false;
  return timingEq(passcode, plain);
}

function sessionCookie(req, token, maxAge) {
  const secure = (req.headers.get('x-forwarded-proto') === 'https')
    ? '; Secure' : '';
  return `${SESSION_COOKIE_NAME}=${token}; HttpOnly;`
    + ` SameSite=Strict; Path=${SESSION_COOKIE_PATH};`
    + ` Max-Age=${maxAge}${secure}`;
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

const PASSKEY_LOGIN_JS = `
(function(){
var btn=document.getElementById("passkey-login");
var status=document.getElementById("passkey-status");
if(!btn||!pkSupported())return;
btn.hidden=false;
btn.addEventListener("click",async function(){
  status.textContent="waiting for your passkey…";
  try{
    var r=await pkPost("/tasks/auth/passkey/login/options",{});
    if(r.status!==200||!r.data||!r.data.ok)throw new Error("options");
    if(!r.data.available){
      status.textContent="no passkey enrolled yet — sign in with the "+
        "passcode, then enroll one from the tasks page.";
      return;
    }
    var cred=await pkGet(r.data.publicKey);
    // pkPost sends no accept: application/json on purpose: that
    // header is the json token mode trigger, and this flow wants
    // the session cookie set on the response.
    var f=await pkPost("/tasks/auth/passkey/login/finish",
      {credential:cred});
    if(f.status!==200||!f.data||!f.data.ok)throw new Error("finish");
    var nxt=document.querySelector("input[name=next]").value;
    location.href=(nxt&&nxt.charAt(0)==="/"&&nxt.charAt(1)!=="/")
      ?nxt:"/tasks/view";
  }catch(e){
    status.textContent="passkey sign-in failed — the passcode still "+
        "works. if your passkey was enrolled on desktop and never "+
        "synced, it will not appear on your phone: sign in with the "+
        "passcode there and enroll once from the phone (synced), "+
        "then that one passkey works everywhere.";
  }
});
})();
`;

const PASSKEY_ENROLL_JS = `
(function(){
var btn=document.getElementById("passkey-enroll");
var status=document.getElementById("passkey-enroll-status");
if(!btn||!pkSupported())return;
btn.hidden=false;
btn.addEventListener("click",async function(){
  status.textContent="waiting for your passkey…";
  try{
    var r=await pkPost("/tasks/auth/passkey/register/options",{});
    if(r.status!==200||!r.data||!r.data.ok)
      throw new Error((r.data&&r.data.error)||"options failed");
    var cred=await pkCreate(r.data.publicKey);
    var f=await pkPost("/tasks/auth/passkey/register/finish",
      {credential:cred});
    if(f.status!==200||!f.data||!f.data.ok)
      throw new Error((f.data&&f.data.error)||"enrollment failed");
    status.textContent="passkey enrolled — one synced passkey signs "+
      "in here, on the preview, and on your other devices; no "+
      "per-device enrollment. (a desktop passkey that never synced "+
      "is the exception: enroll once from the phone instead.)";
  }catch(e){
    status.textContent="enrollment failed: "+e.message;
  }
});
})();
`;

function authHtml(nxt, error) {
  const errHtml = error ? `<p><strong>${esc(error)}</strong></p>` : '';
  return page('tasks — sign in',
    `<h1>tasks</h1>${errHtml}`
    + '<p><button type=\'button\' id="passkey-login" hidden>'
    + 'sign in with a passkey</button></p>'
    + '<p class=\'low\' id="passkey-status"></p>'
    + '<p class=\'low\'>one synced passkey works across '
    + 'devices — on desktop, choose the phone / qr option '
    + 'if this device has none. a platform-bound passkey '
    + 'that never synced will not appear on your phone; '
    + 'enroll once from the phone and that synced one '
    + 'covers everywhere.</p>'
    + "<form method='post' action='/tasks/auth'>"
    + `<input type='hidden' name='next' value='${esc(nxt)}'>`
    + "<label>passcode<br><input type='password' name='passcode' "
    + "autocomplete='current-password'></label><br><br>"
    + "<button type='submit'>sign in</button></form>"
    + "<p class='low'>same passcode as the dashboard.</p>"
    + `<script>${passkey.PASSKEY_JS}${PASSKEY_LOGIN_JS}</script>`);
}

function viewHtml(vars, req, url, tasks) {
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
  let enroll = '';
  if (authedUi(vars, req))
    enroll = '<p><button type=\'button\' id="passkey-enroll" hidden>'
      + 'enroll a passkey</button> '
      + '<span class=\'low\' id="passkey-enroll-status"></span></p>'
      + `<script>${passkey.PASSKEY_JS}${PASSKEY_ENROLL_JS}</script>`;
  return page('tasks',
    `<h1>tasks (${tasks.length})</h1>${filters}${table}${enroll}`
    + "<form method='post' action='/tasks/auth/logout'>"
    + "<button type='submit'>sign out</button></form>");
}

function taskHtml(task, history) {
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
    + "<input name='note' placeholder='note (optional)' size='30'> "
    + "<button type='submit'>mark done</button></form>"
    + '<h2>edit</h2>'
    + `<form method='post' action='/tasks/${esc(task.id)}/update'>`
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

function clientIp(req) {
  const xff = req.headers.get('x-forwarded-for') || '';
  if (xff) return xff.split(',').at(-1).trim();
  return 'unknown';
}

function passkeyOrigin(req) {
  const origin = req.headers.get('origin') || '';
  return PASSKEY_ORIGINS.includes(origin) ? origin : null;
}
const rpIdOf = (origin) => origin.replace(/^https:\/\//, '');

export default async function handler(req, ctx) {
  const vars = ctx.vars || {};
  const url = new URL(req.url);
  const inner = url.pathname === '/' ? '' : url.pathname;
  const route = '/tasks' + inner;
  const method = req.method === 'HEAD' ? 'GET' : req.method;

  if (!vars.TASKS_UI_PASSCODE_HASH && !vars.TASKS_UI_PASSCODE)
    return err(503, 'TASKS_UI_PASSCODE_HASH (or TASKS_UI_PASSCODE)'
      + ' is required');

  const db = openStore(vars);
  try {
    seedIfEmpty(db, vars);
    const res = await dispatch(vars, db, req, url, route, method);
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

async function dispatch(vars, db, req, url, route, method) {
  const q = url.searchParams;
  const jsonMode = (req.headers.get('accept') || '')
      .includes('application/json') || q.get('format') === 'json';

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
    if (!authedRead(vars, req)) return err(401, 'unauthorized');
    const [tasks, error] = listTasks(db, q);
    if (error) return error;
    return jsonRes(200, { ok: true, tasks, count: tasks.length });
  }
  if (route === '/tasks' && method === 'POST') {
    if (!authedWrite(vars, req)) return err(401, 'unauthorized');
    let body;
    try { body = JSON.parse(await bodyText(req)); }
    catch { return err(400, 'bad json'); }
    if (!body || typeof body !== 'object' || Array.isArray(body))
      return err(400, 'bad json');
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
    return jsonRes(201, { ok: true, task: getTask(db, taskId) });
  }
  if (route === '/tasks/export' && method === 'GET') {
    if (!authedRead(vars, req)) return err(401, 'unauthorized');
    const tasks = db.query(
      'SELECT * FROM tasks ORDER BY area, id').all().map(taskRow);
    const history = db.query(
      'SELECT * FROM history ORDER BY id').all();
    return jsonRes(200, { ok: true, exported_at: isoNow(),
      tasks, history });
  }
  if (route === '/tasks/view' && method === 'GET') {
    if (!authedRead(vars, req))
      return redirect('/tasks/auth?next=/tasks/view');
    const [tasks, error] = listTasks(db, q);
    if (error) return error;
    return htmlRes(200, viewHtml(vars, req, url, tasks));
  }
  if (route === '/tasks/auth' && method === 'GET')
    return htmlRes(200, authHtml(q.get('next') ?? '/tasks/view', ''));
  if (route === '/tasks/auth' && method === 'POST') {
    if (jsonMode) {
      const raw = await bodyText(req);
      let passcode = '';
      try {
        const body = JSON.parse(raw);
        if (body && typeof body === 'object')
          passcode = body.passcode || '';
      } catch {}
      if (!passcode) {
        const form = new URLSearchParams(raw);
        passcode = form.get('passcode') || '';
      }
      if (!passcodeMatches(vars, passcode))
        return jsonRes(401, { ok: false, error: 'wrong passcode' });
      return jsonRes(200, { ok: true, token: signSession(vars,
        Date.now() + SESSION_MAX_AGE * 1000) });
    }
    const form = await formBody(req);
    let nxt = form.next || '/tasks/view';
    if (!nxt.startsWith('/')) nxt = '/tasks/view';
    if (!passcodeMatches(vars, form.passcode || ''))
      return htmlRes(401, authHtml(nxt, 'wrong passcode'));
    return redirect(nxt, { 'set-cookie': sessionCookie(req,
      signSession(vars, Date.now() + SESSION_MAX_AGE * 1000),
      SESSION_MAX_AGE) });
  }
  if (route === '/tasks/auth/logout' && method === 'POST')
    return redirect('/tasks/auth',
      { 'set-cookie': sessionCookie(req, '', 0) });

  if (route === '/tasks/auth/passkey/login/options'
      && method === 'POST') {
    const origin = passkeyOrigin(req);
    if (!origin) return err(403, 'origin not allowed');
    if (passkey.optionsRateLimited(clientIp(req)))
      return err(429, 'rate limited');
    try {
      const rpId = rpIdOf(origin);
      const options = passkey.requestOptions(vars, rpId,
        PASSKEY_SURFACE);
      const available = passkey.enrolledCount(vars, rpId) > 0;
      return jsonRes(200, { ok: true, available,
        enrolled: available, publicKey: options });
    } catch (e) {
      if (e instanceof passkey.RegistryError)
        return err(503, 'passkey registry unavailable');
      if (e instanceof passkey.WebAuthnError)
        return err(503, 'passkey unavailable');
      throw e;
    }
  }
  if (route === '/tasks/auth/passkey/login/finish'
      && method === 'POST') {
    const origin = passkeyOrigin(req);
    if (!origin) return err(401, 'passkey login failed');
    const body = await jsonBody(req);
    try {
      passkey.finishLogin(vars, rpIdOf(origin), origin,
        PASSKEY_SURFACE, body.credential);
    } catch (e) {
      if (e instanceof passkey.RegistryError)
        return err(503, 'passkey registry unavailable');
      if (e instanceof passkey.WebAuthnError)
        return err(401, 'passkey login failed');
      throw e;
    }
    const token = signSession(vars,
      Date.now() + SESSION_MAX_AGE * 1000);
    if (jsonMode) return jsonRes(200, { ok: true, token });
    return jsonRes(200, { ok: true }, { 'set-cookie':
      sessionCookie(req, token, SESSION_MAX_AGE) });
  }
  if (route === '/tasks/auth/passkey/register/options'
      && method === 'POST') {
    if (!authedUi(vars, req)) return err(401, 'unauthorized');
    const origin = passkeyOrigin(req);
    if (!origin) return err(403, 'origin not allowed');
    if (passkey.optionsRateLimited(clientIp(req)))
      return err(429, 'rate limited');
    try {
      const options = passkey.creationOptions(vars, rpIdOf(origin),
        'casuconsulto tasks', PASSKEY_SURFACE);
      return jsonRes(200, { ok: true, publicKey: options });
    } catch (e) {
      if (e instanceof passkey.RegistryError)
        return err(503, 'passkey registry unavailable');
      if (e instanceof passkey.WebAuthnError)
        return err(503, 'passkey unavailable');
      throw e;
    }
  }
  if (route === '/tasks/auth/passkey/register/finish'
      && method === 'POST') {
    if (!authedUi(vars, req)) return err(401, 'unauthorized');
    const origin = passkeyOrigin(req);
    if (!origin) return err(403, 'origin not allowed');
    const body = await jsonBody(req);
    try {
      const record = passkey.finishEnrollment(vars, rpIdOf(origin),
        origin, PASSKEY_SURFACE, body.credential);
      return jsonRes(200, { ok: true, enrolled: true,
        credential_id: record.credential_id });
    } catch (e) {
      if (e instanceof passkey.RegistryError)
        return err(503, 'passkey registry unavailable');
      if (e instanceof passkey.WebAuthnError)
        return err(400, e.message);
      throw e;
    }
  }

  const m = route.match(/^\/tasks\/([^/]+)(\/.*)?$/);
  if (m) {
    const taskId = decodeURIComponent(m[1]);
    const sub = m[2] || '';
    if (sub === '' && method === 'GET') {
      if (!authedRead(vars, req)) return err(401, 'unauthorized');
      const task = getTask(db, taskId);
      if (!task) return err(404, `no such task: ${taskId}`);
      const history = db.query('SELECT * FROM history'
        + ' WHERE task_id = ? ORDER BY id').all(taskId);
      if ((req.headers.get('accept') || '').includes('text/html'))
        return htmlRes(200, taskHtml(task, history));
      return jsonRes(200, { ok: true, task, history });
    }
    if (sub === '/history' && method === 'GET') {
      if (!authedRead(vars, req)) return err(401, 'unauthorized');
      if (!getTask(db, taskId))
        return err(404, `no such task: ${taskId}`);
      const history = db.query('SELECT * FROM history'
        + ' WHERE task_id = ? ORDER BY id').all(taskId);
      return jsonRes(200, { ok: true, task_id: taskId, history });
    }
    if (sub === '' && method === 'PATCH') {
      if (!authedWrite(vars, req)) return err(401, 'unauthorized');
      let body;
      try { body = JSON.parse(await bodyText(req)); }
      catch { return err(400, 'bad json'); }
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return err(400, 'bad json');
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
      return jsonRes(200, { ok: true, task: updated });
    }
    if (sub === '/dispatch' && method === 'POST') {
      if (!authedWrite(vars, req)) return err(401, 'unauthorized');
      let body;
      try { body = JSON.parse(await bodyText(req)); }
      catch { return err(400, 'bad json'); }
      if (!body || typeof body !== 'object' || Array.isArray(body))
        return err(400, 'bad json');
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
      if (!authedWrite(vars, req)) {
        if ((req.headers.get('accept') || '').includes('text/html')
            || ctype.includes('application/x-www-form-urlencoded'))
          return redirect('/tasks/auth?next=/tasks/view');
        return err(401, 'unauthorized');
      }
      let note = '', nextUrl = '/tasks/view';
      if (isForm) {
        const form = await formBody(req);
        note = cleanText(form.note) || '';
        nextUrl = form.next || '/tasks/view';
      } else {
        const body = await jsonBody(req);
        note = cleanText(body.note) || '';
      }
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
      if (!authedWrite(vars, req))
        return redirect('/tasks/auth?next=/tasks/view');
      const form = await formBody(req);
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
