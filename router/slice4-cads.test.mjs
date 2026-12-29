// slice 4 parity: cads bun module vs cads-api app.py, same
// request sequence against separate fixture dbs. timestamps
// in payloads are fixed so bodies compare byte-for-byte
// after volatile normalization.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import handler from './modules/cads/index.js';
import { startPythonTenant, both, ctxFor, tmpDir, normalize }
  from './slice4-testutil.mjs';

let py, ctx;
const auth = { authorization: 'Bearer fixture-token' };

beforeAll(async () => {
  const pyDir = tmpDir('cads-py'), jsDir = tmpDir('cads-js');
  for (const d of [pyDir, jsDir])
    fs.writeFileSync(path.join(d, '.deploy-token'), 'fixture-deploy\n');
  py = await startPythonTenant({
    dir: path.join(process.env.HOME, 'workspace', 'cads-api'),
    env: { CADS_DB: path.join(pyDir, 'cads.db'),
      CADS_WRITE_TOKEN: 'fixture-token',
      CADS_DEPLOY_TOKEN_FILE: path.join(pyDir, '.deploy-token') } });
  ctx = ctxFor({ CADS_DB: path.join(jsDir, 'cads.db'),
    CADS_WRITE_TOKEN: 'fixture-token',
    CADS_DEPLOY_TOKEN_FILE: path.join(jsDir, '.deploy-token') });
});
afterAll(() => py.stop());

async function parity(spec) {
  const { py: p, js: j } = await both(py.base, handler, ctx, {
    ...spec, pyPath: '/cads' + spec.jsPath });
  expect(j.status).toBe(p.status);
  expect(normalize(j.text)).toBe(normalize(p.text));
  return j;
}

test('reads on empty store', async () => {
  await parity({ jsPath: '/health' });
  await parity({ jsPath: '/manifest.json' });
  await parity({ jsPath: '/?format=json' });
  await parity({ jsPath: '/', headers: { accept: 'text/html' } });
  await parity({ jsPath: '/entries.json' });
  await parity({ jsPath: '/entries.csv' });
  await parity({ jsPath: '/entries.txt' });
  await parity({ jsPath: '/measures.json' });
  await parity({ jsPath: '/measures.csv' });
  await parity({ jsPath: '/measures.txt' });
  await parity({ jsPath: '/latest.json' });
  await parity({ jsPath: '/lifelog.json' });
  await parity({ jsPath: '/.deploy-token' });
  await parity({ jsPath: '/nope' });
});

test('record + validation + redaction', async () => {
  await parity({ method: 'POST', jsPath: '/entries',
    body: { C: 0, A: 3 } });
  await parity({ method: 'POST', jsPath: '/entries', headers: auth,
    body: { C: 0, A: 3, S: 2, Comfort: 7,
      timestamp: '2026-12-20T12:00:00',
      note: 'walk with DJ, then home',
      PEMS: { Physical: 'tired', Mental: 'clear' },
      problems: [{ problem: 'sleep', status: 'open' }] } });
  await parity({ method: 'POST', jsPath: '/entries', headers: auth,
    body: { scores: { Inspiration: 8 },
      timestamp: '2026-12-21T02:00:00Z', process: 'night journal' } });
  await parity({ method: 'POST', jsPath: '/entries', headers: auth,
    body: { Cravings: 11 } });
  await parity({ method: 'POST', jsPath: '/entries', headers: auth,
    body: { Cravings: 1.5 } });
  await parity({ method: 'POST', jsPath: '/entries', headers: auth,
    body: {} });
  await parity({ method: 'POST', jsPath: '/entries', headers: auth,
    body: 'not json' });
  await parity({ jsPath: '/entries.json' });
  await parity({ jsPath: '/entries.csv' });
  await parity({ jsPath: '/entries.txt' });
  await parity({ jsPath: '/latest.json' });
  await parity({ jsPath: '/health' });
});

test('followup + journal attach/merge/revisions', async () => {
  await parity({ method: 'POST', jsPath: '/entries/1/followups',
    headers: auth,
    body: { problem_index: 0, status: 'resolved',
      followup: { still_there: false, note: 'better' } } });
  await parity({ method: 'PUT', jsPath: '/entries/1/journal',
    headers: auth, body: { process: 'attached journal text' } });
  await parity({ method: 'PUT', jsPath: '/entries/99/journal',
    headers: auth, body: { process: 'x' } });
  await parity({ method: 'POST', jsPath: '/entries/1/journal/merge',
    headers: auth, body: { from_entry_id: 2 } });
  await parity({ jsPath: '/entries/1/journal/revisions' });
  await parity({ jsPath: '/entries/1/journal/revisions', headers: auth });
  await parity({ jsPath: '/entries/2/journal/revisions', headers: auth });
  await parity({ method: 'POST', jsPath: '/entries', headers: auth,
    body: { A: 1, timestamp: '2026-12-22T12:00:00' } });
  await parity({ method: 'POST', jsPath: '/entries/3/journal/merge',
    headers: auth, body: { from_entry_id: 2 } });
  await parity({ method: 'POST', jsPath: '/entries/3/journal/merge',
    headers: auth, body: { from_entry_id: 2 } });
  await parity({ jsPath: '/entries.json' });
});

test('lifelog idempotent', async () => {
  const item = { body: 'did a thing', timestamp: '2026-12-19T09:00:00' };
  await parity({ method: 'POST', jsPath: '/lifelog', headers: auth,
    body: item });
  await parity({ method: 'POST', jsPath: '/lifelog', headers: auth,
    body: { entries: [item, { summary: 'second',
      timestamp: '2026-12-19T10:00:00' }] } });
  await parity({ method: 'POST', jsPath: '/lifelog', headers: auth,
    body: { entries: [] } });
  await parity({ jsPath: '/lifelog.json' });
});
