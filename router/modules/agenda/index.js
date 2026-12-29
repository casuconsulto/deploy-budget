// agenda module (one-process bun estate slice 3): native port
// of agenda-api/app.py. calendar extras/events from google
// calendar behind a bearer token; title/date/time/location
// only, no descriptions/attendees/ids. honest stale/empty
// until google oauth is provisioned; one-shot oauth callback
// stores the refresh token mode 600.
// handler (req, ctx); config from ctx.vars, never the process env.
// routes are inner paths (module host strips /agenda).
// cache is keyed by env: prod/preview share this module graph
// in-process, and a shared cache would cross envs (the python
// host had separate module instances). eviction drops the
// handler reference; the esm graph and cache may linger, the
// documented module-host limit.
import fs from 'node:fs';
import path from 'node:path';
import { addDays, centralParts, innerPath, isoUtc, jsonRespond,
  respond, safeEqual, unsupportedMethod } from '../_shared.mjs';

const WINDOW_DAYS = 8; // extras: today + next 7
const EVENTS_WINDOW_DAYS = 21; // events: today + next 20
const CACHE_TTL_S = 15 * 60;
const STATE_MAX_AGE_S = 30 * 60;
const REDIRECT_URI = 'https://api.casuconsulto.click/agenda/oauth/callback';
const BIRTHDAY = /birthday/i;

// agenda json is python json.dumps(obj) compact, no newline
const json = (status, obj) => jsonRespond(status, obj,
  { indent: null, trailingNewline: false });

const caches = new Map();
function cacheFor(env) {
  if (!caches.has(env))
    caches.set(env, { at: 0, extras: null, events: null, fetchedAt: null });
  return caches.get(env);
}

function dataDir() {
  return path.join(path.dirname(new URL(import.meta.url).pathname), 'data');
}
const tokenFile = (vars) => vars.AGENDA_TOKEN_FILE
  || path.join(dataDir(), 'google-refresh-token');
const stateFile = (vars) => vars.AGENDA_STATE_FILE
  || path.join(dataDir(), 'oauth-state');

export function refreshToken(vars) {
  try {
    const tok = fs.readFileSync(tokenFile(vars), 'utf8').trim();
    if (tok) return tok;
  } catch { /* fall through to env */ }
  return (vars.GOOGLE_REFRESH_TOKEN || '').trim();
}

const clientConfigured = (vars) => Boolean(
  (vars.GOOGLE_CLIENT_ID || '').trim()
  && (vars.GOOGLE_CLIENT_SECRET || '').trim());
const provisioned = (vars) =>
  clientConfigured(vars) && Boolean(refreshToken(vars));

// ---- shaping (pure; parity tests pin this) -------------------

export function shapeEvents(calendarsEvents, now = new Date(),
    days = EVENTS_WINDOW_DAYS) {
  const today = centralParts(now).date;
  const last = addDays(today, days - 1);
  const seen = new Set();
  const out = [];
  for (const items of calendarsEvents) {
    for (const ev of items || []) {
      if (!ev || typeof ev !== 'object' || Array.isArray(ev)
          || ev.status === 'cancelled') continue;
      const title = typeof ev.summary === 'string' ? ev.summary.trim() : '';
      if (!title) continue;
      const start = (ev.start && typeof ev.start === 'object') ? ev.start : {};
      const end = (ev.end && typeof ev.end === 'object') ? ev.end : {};
      const recurring = Boolean(ev.recurringEventId);
      let day, when, endWhen, kind;
      if (start.date) { // all-day
        if (!/^\d{4}-\d{2}-\d{2}$/.test(start.date)) continue;
        const [y, m, d] = start.date.split('-').map(Number);
        const check = new Date(Date.UTC(y, m - 1, d));
        if (check.getUTCMonth() !== m - 1 || check.getUTCDate() !== d)
          continue;
        day = start.date;
        when = 'All day';
        endWhen = '';
        kind = BIRTHDAY.test(title) ? 'birthday' : 'allday';
      } else if (start.dateTime) {
        const dt = new Date(start.dateTime);
        if (Number.isNaN(dt.getTime())) continue;
        const parts = centralParts(dt);
        day = parts.date;
        when = parts.time;
        endWhen = '';
        if (end.dateTime) {
          const endDt = new Date(end.dateTime);
          if (!Number.isNaN(endDt.getTime()))
            endWhen = centralParts(endDt).time;
        }
        kind = BIRTHDAY.test(title) ? 'birthday'
          : (recurring ? 'recurring' : 'oneoff');
      } else continue;
      if (!(today <= day && day <= last)) continue;
      const key = `${day}\0${when}\0${title.toLowerCase()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ date: day, time: when, endTime: endWhen, title,
        location: [...(typeof ev.location === 'string'
          ? ev.location.trim() : '')].slice(0, 200).join(''),
        kind, recurring });
    }
  }
  out.sort((a, b) => a.date.localeCompare(b.date)
    || (a.time !== 'All day') - (b.time !== 'All day')
    || a.time.localeCompare(b.time)
    || a.title.toLowerCase().localeCompare(b.title.toLowerCase()));
  return out.slice(0, 200);
}

export function shapeExtras(calendarsEvents, now = new Date()) {
  const today = centralParts(now).date;
  const last = addDays(today, WINDOW_DAYS - 1);
  const out = [];
  for (const e of shapeEvents(calendarsEvents, now, WINDOW_DAYS)) {
    if (e.kind === 'recurring') continue;
    if (!(today <= e.date && e.date <= last)) continue;
    out.push({ date: e.date, time: e.time, title: e.title,
      detail: e.kind === 'birthday' ? 'Birthday' : '', kind: e.kind });
  }
  return out.slice(0, 50);
}

// ---- google fetch ---------------------------------------------
// error names mirror the python exception classes the reason
// strings carry (type(e).__name__): HTTPError, URLError,
// TimeoutError, JSONDecodeError, KeyError.

function namedError(name) {
  const e = new Error(name);
  e.name = name;
  return e;
}

async function httpJson(url, { data = null, headers = {} } = {}) {
  let res;
  try {
    res = await fetch(url, {
      method: data !== null ? 'POST' : 'GET',
      headers, body: data ?? undefined,
      signal: AbortSignal.timeout(10000),
    });
  } catch (e) {
    throw namedError(e.name === 'TimeoutError' || e.name === 'AbortError'
      ? 'TimeoutError' : 'URLError');
  }
  if (!res.ok) throw namedError('HTTPError');
  try {
    return await res.json();
  } catch {
    throw namedError('JSONDecodeError');
  }
}

function formBody(fields) {
  return new URLSearchParams(fields).toString();
}

export async function exchangeCode(vars, code) {
  return httpJson('https://oauth2.googleapis.com/token', {
    data: formBody({ code, client_id: vars.GOOGLE_CLIENT_ID,
      client_secret: vars.GOOGLE_CLIENT_SECRET,
      redirect_uri: REDIRECT_URI, grant_type: 'authorization_code' }),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
}

export async function fetchGoogleEvents(vars, now = new Date()) {
  const tok = await httpJson('https://oauth2.googleapis.com/token', {
    data: formBody({ client_id: vars.GOOGLE_CLIENT_ID,
      client_secret: vars.GOOGLE_CLIENT_SECRET,
      refresh_token: refreshToken(vars), grant_type: 'refresh_token' }),
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
  });
  if (!tok.access_token) throw namedError('KeyError');
  const auth = { authorization: `Bearer ${tok.access_token}` };
  const cals = await httpJson(
    'https://www.googleapis.com/calendar/v3/users/me/calendarList'
    + '?maxResults=50', { headers: auth });
  const today = centralParts(now).date;
  // central midnight of today, as a utc instant: probe the
  // offset by formatting a utc-noon guess for that date
  const [y, m, d] = today.split('-').map(Number);
  const noonUtc = Date.UTC(y, m - 1, d, 12);
  const noonCentral = centralParts(new Date(noonUtc));
  const offsetH = 12 - Number(noonCentral.hour)
    + (noonCentral.date === today ? 0
      : noonCentral.date < today ? 24 : -24);
  const startUtc = Date.UTC(y, m - 1, d) + offsetH * 3600000;
  const params = new URLSearchParams({
    timeMin: new Date(startUtc).toISOString().slice(0, 19) + '+00:00',
    timeMax: new Date(startUtc + EVENTS_WINDOW_DAYS * 86400000)
      .toISOString().slice(0, 19) + '+00:00',
    singleEvents: 'true', orderBy: 'startTime', maxResults: '100',
  });
  const perCalendar = [];
  for (const cal of cals.items || []) {
    const cid = cal.id;
    if (!cid || cal.selected === false) continue;
    const url = 'https://www.googleapis.com/calendar/v3/calendars/'
      + `${encodeURIComponent(cid)}/events?${params}`;
    try {
      perCalendar.push((await httpJson(url, { headers: auth })).items || []);
    } catch { continue; } // one unreadable calendar must not sink the rest
  }
  return shapeEvents(perCalendar, now);
}

function extrasFromEvents(events, now) {
  const last = addDays(centralParts(now).date, WINDOW_DAYS - 1);
  return events
    .filter((e) => e.kind !== 'recurring' && e.date <= last)
    .slice(0, 50)
    .map((e) => ({ date: e.date, time: e.time, title: e.title,
      detail: e.kind === 'birthday' ? 'Birthday' : '', kind: e.kind }));
}

export async function eventsPayload(vars, env, now = new Date(),
    fetchFn = null) {
  const cache = cacheFor(env);
  const fetchedAt = isoUtc();
  const base = { windowDays: EVENTS_WINDOW_DAYS };
  if (!provisioned(vars))
    return { live: false, stale: true,
      reason: 'google oauth not provisioned',
      fetchedAt, ...base, events: [] };
  if (cache.events !== null
      && Date.now() / 1000 - cache.at < CACHE_TTL_S)
    return { live: true, stale: false, fetchedAt: cache.fetchedAt,
      ...base, events: cache.events };
  let events;
  try {
    events = await (fetchFn || ((n) => fetchGoogleEvents(vars, n)))(now);
  } catch (e) {
    if (cache.events !== null)
      return { live: false, stale: true,
        reason: `google fetch failed (${e.name}); serving last good`,
        fetchedAt: cache.fetchedAt, ...base, events: cache.events };
    return { live: false, stale: true,
      reason: `google fetch failed (${e.name})`,
      fetchedAt, ...base, events: [] };
  }
  Object.assign(cache, { at: Date.now() / 1000, events,
    extras: extrasFromEvents(events, now), fetchedAt });
  return { live: true, stale: false, fetchedAt, ...base, events };
}

export async function extrasPayload(vars, env, now = new Date(),
    fetchFn = null, eventsFetchFn = null) {
  const cache = cacheFor(env);
  if (fetchFn !== null) { // tests inject an extras-shaped fetch
    const fetchedAt = isoUtc();
    if (!provisioned(vars))
      return { live: false, stale: true,
        reason: 'google oauth not provisioned',
        fetchedAt, windowDays: WINDOW_DAYS, extras: [] };
    let extras;
    try {
      extras = await fetchFn(now);
    } catch (e) {
      if (cache.extras !== null)
        return { live: false, stale: true,
          reason: `google fetch failed (${e.name}); serving last good`,
          fetchedAt: cache.fetchedAt, windowDays: WINDOW_DAYS,
          extras: cache.extras };
      return { live: false, stale: true,
        reason: `google fetch failed (${e.name})`,
        fetchedAt, windowDays: WINDOW_DAYS, extras: [] };
    }
    Object.assign(cache, { at: Date.now() / 1000, extras, fetchedAt });
    return { live: true, stale: false, fetchedAt,
      windowDays: WINDOW_DAYS, extras };
  }
  const body = await eventsPayload(vars, env, now, eventsFetchFn);
  const extras = body.events.length
    ? extrasFromEvents(body.events, now) : (cache.extras || []);
  return { live: body.live, stale: body.stale,
    ...('reason' in body ? { reason: body.reason } : {}),
    fetchedAt: body.fetchedAt, windowDays: WINDOW_DAYS, extras };
}

// ---- oauth callback (one-shot) --------------------------------

export async function handleCallback(vars, env, query, exchange = null) {
  // returns [status, message]; stores refresh token mode 600.
  // guards: client configured, no refresh token stored yet,
  // state file present, fresh, matching. any guard failing is
  // a 410 — inert outside a provisioning window.
  if (!clientConfigured(vars) || refreshToken(vars))
    return [410, 'oauth provisioning is not open'];
  let expected, age;
  try {
    expected = fs.readFileSync(stateFile(vars), 'utf8').trim();
    age = Date.now() / 1000 - fs.statSync(stateFile(vars)).mtimeMs / 1000;
  } catch {
    return [410, 'oauth provisioning is not open'];
  }
  const state = query.get('state') || '';
  const code = query.get('code') || '';
  if (age > STATE_MAX_AGE_S || !expected || !safeEqual(state, expected)
      || !code)
    return [410, 'oauth state invalid or expired; rerun provision.py'];
  let resp;
  try {
    resp = await (exchange || ((c) => exchangeCode(vars, c)))(code);
  } catch (e) {
    return [502, `token exchange failed (${e.name})`];
  }
  const tok = (resp && resp.refresh_token) || '';
  if (!tok)
    return [502, 'google returned no refresh token (consent prompt?)'];
  fs.mkdirSync(path.dirname(tokenFile(vars)), { recursive: true });
  fs.writeFileSync(tokenFile(vars), tok + '\n', { mode: 0o600 });
  fs.chmodSync(tokenFile(vars), 0o600);
  try { fs.unlinkSync(stateFile(vars)); } catch { /* already gone */ }
  Object.assign(cacheFor(env),
    { at: 0, extras: null, events: null, fetchedAt: null });
  return [200, 'agenda oauth provisioned. you can close this tab.'];
}

// ---- http ------------------------------------------------------

function authorized(req, vars) {
  const token = vars.AGENDA_READ_TOKEN || '';
  const auth = req.headers.get('authorization') || '';
  const supplied = auth.startsWith('Bearer ') ? auth.slice(7) : '';
  return Boolean(token) && safeEqual(supplied, token);
}

export default async function handler(req, ctx) {
  const vars = ctx.vars || {};
  const env = ctx.env || 'prod';
  const { url, path: p } = innerPath(req);
  if (req.method !== 'GET' && req.method !== 'HEAD')
    return unsupportedMethod(req.method);
  const head = req.method === 'HEAD';
  const send = (status, obj, ctype) => {
    const res = ctype ? respond(status, obj, ctype) : json(status, obj);
    return head ? new Response(null, { status, headers: res.headers }) : res;
  };
  if (p === '/health')
    return send(200, { ok: true, service: 'agenda',
      oauthClientConfigured: clientConfigured(vars),
      googleProvisioned: provisioned(vars) });
  if (p === '/events.json') {
    if (!authorized(req, vars))
      return send(401, { ok: false, error: 'unauthorized' });
    // ctx.googleFetch: test seam only; module host never sets it
    return send(200, { ok: true,
      ...await eventsPayload(vars, env, new Date(), ctx.googleFetch || null) });
  }
  if (p === '/extras.json') {
    if (!authorized(req, vars))
      return send(401, { ok: false, error: 'unauthorized' });
    return send(200, { ok: true,
      ...await extrasPayload(vars, env, new Date(), null,
        ctx.googleFetch || null) });
  }
  if (p === '/oauth/callback') {
    const [status, msg] = await handleCallback(vars, env, url.searchParams,
      ctx.exchangeCode || null);
    return send(status, `<p>${msg}</p>`, 'text/html; charset=utf-8');
  }
  if (p === '/.deploy-token') {
    const tokenPath = vars.DEPLOY_TOKEN_FILE
      || path.join(path.dirname(new URL(import.meta.url).pathname),
        '.deploy-token');
    try {
      return send(200, fs.readFileSync(tokenPath), 'text/plain');
    } catch {
      return send(404, { ok: false, error: 'no token' });
    }
  }
  if (p === '/')
    return send(200, { service: 'agenda',
      endpoints: ['GET /agenda/health',
        'GET /agenda/events.json (bearer)',
        'GET /agenda/extras.json (bearer)'],
      googleProvisioned: provisioned(vars) });
  return send(404, { ok: false, error: 'not found' });
}
