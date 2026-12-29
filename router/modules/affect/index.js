// affect module (one-process bun estate slice 3): native port
// of affect-api/app.py. tacitus track-1 affect readout: public
// reads (cors *), bearer-token ingest, replace-latest file.
// computes nothing; before first ingest readout.json is 404.
// handler (req, ctx); config from ctx.vars, never the process env.
// routes are inner paths (module host strips /affect); links
// and manifest keep the public /affect base.
import fs from 'node:fs';
import path from 'node:path';
import { esc, innerPath, isPlainObject, isoUtc, jsonRespond,
  pyJson, respond, safeEqual, unsupportedMethod } from '../_shared.mjs';

const BASE = '/affect';
const MAX_BODY = 256 * 1024;
const DIMENSIONS = ['uncertainty', 'friction', 'staleness', 'load',
  'momentum', 'unexamined_agreement'];
// privacy hard rule, mirrored from casu src/affect.js: oz
// battery/recovery data never feeds tacitus state, in any form.
const PRIVACY_RE = /\b(cads?|battery|craving|sobriety|recovery-unplugged|iop)\b/i;

const CORS = { 'access-control-allow-origin': '*' };
const json = (status, obj) => jsonRespond(status, obj, { headers: CORS });

function dataPath(vars) {
  return vars.AFFECT_DATA
    || path.join(path.dirname(new URL(import.meta.url).pathname),
      'data', 'readout.json');
}

export function loadReadout(vars) {
  try {
    return JSON.parse(fs.readFileSync(dataPath(vars), 'utf8'));
  } catch { return null; }
}

export function storeReadout(vars, readout) {
  // atomic replace-latest: temp file + rename, never a torn read
  const p = dataPath(vars);
  fs.mkdirSync(path.dirname(path.resolve(p)), { recursive: true });
  const tmp = `${p}.tmp`;
  fs.writeFileSync(tmp, pyJson(readout, { indent: 1 }) + '\n');
  fs.renameSync(tmp, p);
}

const num = (v, lo, hi) =>
  typeof v === 'number' && !Number.isNaN(v) && lo <= v && v <= hi;
// python isinstance(v, int): bool is an int subclass there
const pyInt = (v) => typeof v === 'boolean' || Number.isInteger(v);

export function normalizeReadout(payload) {
  if (!isPlainObject(payload))
    throw new Error('readout must be a JSON object');
  if (PRIVACY_RE.test(pyJson(payload)))
    throw new Error(
      'privacy: oz battery/recovery data never feeds tacitus state');
  if (payload.persona !== 'tacitus-main')
    throw new Error('persona must be tacitus-main (fork store is disjoint)');
  if (typeof payload.shadow !== 'boolean')
    throw new Error('shadow (bool) required — readout must label itself');
  if (typeof payload.generated_at !== 'string')
    throw new Error('generated_at required');
  const pcts = payload.percentages;
  if (!isPlainObject(pcts)
      || DIMENSIONS.some((d) => !num(pcts[d], 0, 100)))
    throw new Error('percentages needs all six dimensions, 0-100');
  const dims = isPlainObject(payload.dimensions) ? payload.dimensions : {};
  const cleanDims = {};
  for (const d of DIMENSIONS) {
    const src = isPlainObject(dims[d]) ? dims[d] : {};
    cleanDims[d] = {
      value: num(src.value, 0, 1) ? src.value : null,
      percent: pcts[d],
      updated_at: typeof src.updated_at === 'string' ? src.updated_at : null,
      evidence: pyInt(src.evidence) ? src.evidence : 0,
      confidence: ['unknown', 'low', 'ok'].includes(src.confidence)
        ? src.confidence : 'unknown',
    };
  }
  const crossings = [];
  for (const c of Array.isArray(payload.threshold_crossings)
      ? payload.threshold_crossings : []) {
    if (isPlainObject(c) && DIMENSIONS.includes(c.dimension)
        && num(c.percent, 0, 100))
      crossings.push({ dimension: c.dimension, percent: c.percent,
        threshold: num(c.threshold, 0, 100) ? c.threshold : 60 });
  }
  const load = payload.load_detail;
  return {
    schema: 1,
    persona: 'tacitus-main',
    mode: ['shadow', 'off', 'live'].includes(payload.mode)
      ? payload.mode : 'shadow',
    shadow: payload.shadow,
    generated_at: payload.generated_at,
    stale_after_seconds: pyInt(payload.stale_after_seconds)
      ? payload.stale_after_seconds : 3600,
    percentages: Object.fromEntries(DIMENSIONS.map((d) => [d, pcts[d]])),
    dimensions: cleanDims,
    rules_in_force: (Array.isArray(payload.rules_in_force)
      ? payload.rules_in_force : [])
      .filter((r) => typeof r === 'string').slice(0, 20),
    threshold_crossings: crossings,
    load_detail: isPlainObject(load)
      ? { owed_by_tacitus: load.owed_by_tacitus ?? null,
          owed_by_oz: load.owed_by_oz ?? null }
      : null,
    events_considered: pyInt(payload.events_considered)
      ? payload.events_considered : null,
    note: typeof payload.note === 'string' ? payload.note : null,
    ingested_at: isoUtc().replace('+00:00', 'Z'),
  };
}

const MANIFEST = {
  service: 'affect-api',
  description: 'tacitus track-1 affect readout; public reads (CORS *), '
    + 'bearer-token ingest from casu; shadow through baseline '
    + '2026-12-22..2027-01-05',
  endpoints: {
    'GET /affect/health': 'liveness + readout generated_at/shadow',
    'GET /affect/manifest.json': 'machine-readable front door',
    'GET /affect/readout.json': 'latest published readout; 404 until first ingest',
    'POST /affect/readout': 'ingest one readout (bearer token), replace-latest',
  },
};

function authorized(req, vars) {
  const token = vars.AFFECT_WRITE_TOKEN || '';
  if (!token) return false;
  return safeEqual(req.headers.get('authorization') || '',
    `Bearer ${token}`);
}

export default async function handler(req, ctx) {
  const vars = ctx.vars || {};
  const { path: p } = innerPath(req);
  if (req.method === 'GET') {
    if (p === '/') {
      if ((req.headers.get('accept') || '').includes('text/html')) {
        const items = Object.entries(MANIFEST.endpoints)
          .map(([k, v]) => `<li><code>${esc(k)}</code> — ${esc(v)}</li>`)
          .join('');
        return respond(200,
          '<!doctype html><title>affect api</title>'
          + '<h1>affect api</h1><p>tacitus track-1 affect '
          + 'readout, shadow through baseline; public reads, '
          + `token ingest.</p><ul>${items}</ul>`,
          'text/html; charset=utf-8', CORS);
      }
      return json(200, MANIFEST);
    }
    if (p === '/health') {
      const r = loadReadout(vars);
      const has = isPlainObject(r) && Object.keys(r).length > 0;
      return json(200, { ok: true, service: 'affect-api',
        readout: has,
        generated_at: has ? (r.generated_at ?? null) : null,
        shadow: has ? (r.shadow ?? null) : null });
    }
    if (p === '/manifest.json') return json(200, MANIFEST);
    if (p === '/readout.json') {
      const r = loadReadout(vars);
      if (r === null)
        return json(404, { ok: false, error: 'no readout published yet' });
      return json(200, r);
    }
    if (p === '/.deploy-token') {
      const tokenFile = vars.DEPLOY_TOKEN_FILE
        || path.join(path.dirname(new URL(import.meta.url).pathname),
          '.deploy-token');
      try {
        return respond(200, fs.readFileSync(tokenFile),
          'text/plain; charset=utf-8', CORS);
      } catch {
        return json(404, { ok: false, error: 'no deploy token' });
      }
    }
    return json(404, { ok: false, error: 'not found' });
  }
  if (req.method === 'POST') {
    if (p !== '/readout')
      return json(404, { ok: false, error: 'not found' });
    if (!authorized(req, vars))
      return json(401, { ok: false, error: 'unauthorized' });
    const body = Buffer.from(await req.arrayBuffer());
    if (body.length <= 0 || body.length > MAX_BODY)
      return json(413, { ok: false, error: 'bad body size' });
    let readout;
    try {
      readout = normalizeReadout(JSON.parse(body.toString('utf8')));
    } catch (e) {
      return json(400, { ok: false, error: e.message });
    }
    storeReadout(vars, readout);
    return json(200, { ok: true, generated_at: readout.generated_at,
      shadow: readout.shadow });
  }
  return unsupportedMethod(req.method);
}
