// slice 4 parity: discourse bun module vs discourse-api
// app.py. ids are random per side; paths carry each side's
// own id and bodies compare after id normalization.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import handler from './modules/discourse/index.js';
import { startPythonTenant, both, ctxFor, tmpDir, normalize }
  from './slice4-testutil.mjs';

let py, ctx, pyId, jsId, pyDraft, jsDraft;
const auth = { authorization: 'Bearer fixture-token' };

beforeAll(async () => {
  const pyDir = tmpDir('disc-py'), jsDir = tmpDir('disc-js');
  for (const d of [pyDir, jsDir])
    fs.writeFileSync(path.join(d, '.deploy-token'), 'fixture-deploy\n');
  py = await startPythonTenant({
    dir: path.join(process.env.HOME, 'workspace', 'discourse-api'),
    env: { DISCOURSE_DB: path.join(pyDir, 'discourse.db'),
      DISCOURSE_WRITE_TOKEN: 'fixture-token',
      DISCOURSE_DEPLOY_TOKEN_FILE: path.join(pyDir, '.deploy-token') } });
  ctx = ctxFor({ DISCOURSE_DB: path.join(jsDir, 'discourse.db'),
    DISCOURSE_WRITE_TOKEN: 'fixture-token',
    DISCOURSE_DEPLOY_TOKEN_FILE: path.join(jsDir, '.deploy-token') });
});
afterAll(() => py.stop());

// spec.path uses {id}/{draft} placeholders filled per side.
async function parity(spec) {
  const fill = (p, id, draft) => '/discourse' + p
    .replaceAll('{id}', id || '').replaceAll('{draft}', draft || '');
  const { py: p, js: j } = await both(py.base, handler, ctx, {
    ...spec,
    pyPath: fill(spec.path, pyId, pyDraft),
    jsPath: spec.path.replaceAll('{id}', jsId || '')
      .replaceAll('{draft}', jsDraft || ''),
  });
  expect(j.status).toBe(p.status);
  expect(normalize(j.text)).toBe(normalize(p.text));
  return { py: p, js: j };
}

test('empty reads + auth refusals', async () => {
  await parity({ path: '/health' });
  await parity({ path: '/manifest.json' });
  await parity({ path: '/manifest.json', headers: auth });
  await parity({ path: '/', headers: { accept: 'text/html' } });
  await parity({ path: '/index.json' });
  await parity({ path: '/index.txt' });
  await parity({ path: '/pins' });
  await parity({ path: '/pins', headers: auth });
  await parity({ path: '/.deploy-token' });
  await parity({ path: '/nope' });
  await parity({ path: '/manifest.json',
    headers: { authorization: 'Bearer wrong' } });
});

test('create private, invisible public, publish', async () => {
  const created = await parity({ method: 'POST', path: '/',
    headers: auth,
    body: { property: 'blog', subject_type: 'post', subject_id: 'p1',
      title: 'a fixture discourse', summary_md: 'first **summary**',
      sections: { positions: ['one side'], watch: ['a thing'] },
      seed_note: 'private seed',
      turns: [{ speaker: 'oz', kind: 'seed', beat: 'opening',
        text_md: 'opening turn', at: '2026-12-20T12:00:00-06:00' }] } });
  pyId = created.py.json().recorded.id;
  jsId = created.js.json().recorded.id;
  await parity({ method: 'POST', path: '/', headers: auth,
    body: { property: 'blog', subject_type: 'post', subject_id: 'p1' } });
  await parity({ method: 'POST', path: '/',
    body: { property: 'x', subject_type: 'y', subject_id: 'z' } });
  await parity({ path: '/{id}.json' });
  await parity({ path: '/{id}.json', headers: auth });
  await parity({ path: '/{id}.txt', headers: auth });
  await parity({ path: '/{id}/turns.json', headers: auth });
  await parity({ path: '/by-subject?property=blog&subject_type=post'
    + '&subject_id=p1' });
  await parity({ method: 'POST', path: '/{id}/turns', headers: auth,
    body: { speaker: 'tacitus', kind: 'pushback',
      text_md: 'counterpoint', responds_to: 1,
      at: '2026-12-20T13:00:00-06:00' } });
  await parity({ method: 'POST', path: '/{id}/turns', headers: auth,
    body: { speaker: 'oz', kind: 'bogus', text_md: 'x' } });
  await parity({ method: 'PUT', path: '/{id}', headers: auth,
    body: { summary_md: 'revised *summary*', status: 'discussing' } });
  await parity({ method: 'PUT', path: '/{id}', headers: auth,
    body: { visibility: 'public' } });
  await parity({ method: 'POST', path: '/{id}/publish', headers: auth,
    body: {} });
  await parity({ path: '/{id}.json' });
  await parity({ path: '/{id}.txt' });
  await parity({ path: '/{id}/turns.txt' });
  await parity({ path: '/{id}/fragment.html' });
  await parity({ path: '/index.json' });
  await parity({ path: '/property/blog.json' });
  await parity({ path: '/property/blog.txt' });
  await parity({ path: '/{id}/revisions.json' });
  await parity({ path: '/{id}/revisions.json', headers: auth });
});

test('commentary, sweep, draft approve', async () => {
  await parity({ method: 'POST', path: '/{id}/commentary',
    body: { text: 'visitor thought', handle: 'guest',
      consent: true } });
  await parity({ method: 'POST', path: '/{id}/commentary',
    body: { text: 'no consent' } });
  await parity({ method: 'POST', path: '/{id}/commentary',
    body: { text: 'spam', consent: true, website: 'x' } });
  await parity({ path: '/commentary/queue', headers: auth });
  const swept = await parity({ method: 'POST',
    path: '/commentary/sweep', headers: auth, body: {} });
  pyDraft = swept.py.json().drafts[0].id;
  jsDraft = swept.js.json().drafts[0].id;
  await parity({ path: '/commentary/drafts', headers: auth });
  await parity({ path: '/commentary/drafts/{draft}', headers: auth });
  await parity({ method: 'POST',
    path: '/commentary/drafts/{draft}/approve', headers: auth,
    body: {} });
  await parity({ method: 'POST',
    path: '/commentary/drafts/{draft}/approve', headers: auth,
    body: { confirm: true, approved_by: 'oz' } });
  await parity({ path: '/{id}.json' });
  await parity({ path: '/commentary/queue?status=integrated',
    headers: auth });
});

test('alias + by-subject', async () => {
  await parity({ method: 'POST', path: '/{id}/aliases', headers: auth,
    body: { property: 'blog', subject_type: 'post',
      subject_id: 'p1-old' } });
  await parity({ path: '/by-subject?property=blog&subject_type=post'
    + '&subject_id=p1-old' });
});
