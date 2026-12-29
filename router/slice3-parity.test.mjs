// slice 3 parity tests: agenda/digest/affect/registry native
// bun modules vs the python tenants they replace
// (agenda-api/digest-api/affect-api/registry-api app.py in the
// workspace). same fixture sequence against both, comparing
// status, body bytes (volatile timestamps normalized), and the
// content-type/cache-control/cors headers. python sources are
// workspace copies; where they are absent (ec2 tree) the
// python-parity tests skip and the js unit/manifest tests run.
// run: bun test router/slice3-parity.test.mjs
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Database } from 'bun:sqlite';
import { ModuleHost, enumerateModules } from './modules.mjs';
import { createRouter } from './host-router-bun.mjs';
import agendaHandler, { shapeEvents, shapeExtras, eventsPayload,
  extrasPayload, handleCallback } from './modules/agenda/index.js';
import registryHandler from './modules/registry/index.js';

const modulesDir = path.join(import.meta.dir, 'modules');
const pyRoot = process.env.SLICE3_PYTHON_ROOT
  || path.join(import.meta.dir, '..', '..');
const pyApp = (name) => path.join(pyRoot, `${name}-api`, 'app.py');
const havePython = ['agenda', 'digest', 'affect', 'registry']
  .every((n) => fs.existsSync(pyApp(n)));
const parityTest = (name, fn) =>
  (havePython ? test : test.skip)(name, fn, 30000);

let root;
const servers = [];
beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'slice3-test-'));
});
afterAll(() => {
  for (const s of servers) s.kill();
  fs.rmSync(root, { recursive: true, force: true });
});

function tmpDir(name) {
  const d = path.join(root, name);
  fs.mkdirSync(d, { recursive: true });
  return d;
}

// js side: real manifests, envs repointed at tmp state
async function jsHost(name, vars, envFileVars = {}) {
  const manifests = await enumerateModules(modulesDir);
  const m = manifests.find((x) => x.name === name);
  const dir = tmpDir(`js-${name}`);
  const envFile = path.join(dir, '.env');
  fs.writeFileSync(envFile, Object.entries(envFileVars)
    .map(([k, v]) => `${k}=${v}`).join('\n') + '\n');
  const clone = { ...m, envs: { prod: {
    data_dir: dir, secret_dir: dir, env_file: envFile, vars } } };
  return new ModuleHost([clone], { log: () => {} });
}

async function jsCall(host, name, step) {
  const res = await host.dispatch(name, 'prod', {
    method: step.method || 'GET',
    path: step.path.split('?')[0],
    search: step.path.includes('?')
      ? '?' + step.path.split('?').slice(1).join('?') : '',
    headers: Object.fromEntries(Object.entries(step.headers || {})
      .map(([k, v]) => [k.toLowerCase(), v])),
    body: step.body === undefined ? null
      : Buffer.from(typeof step.body === 'string'
        ? step.body : JSON.stringify(step.body)),
  });
  return { status: res.status, text: await res.text(),
    headers: res.headers };
}

// python side: the real app.py as its own server, tmp state
async function pyServer(name, env) {
  const port = 19100 + servers.length * 7;
  const proc = Bun.spawn(['python3', pyApp(name)], {
    env: { ...process.env, ...env,
      [`${name.toUpperCase()}_PORT`]: String(port) },
    stdout: 'ignore', stderr: 'ignore',
  });
  servers.push(proc);
  const base = `http://127.0.0.1:${port}/${name}`;
  for (let i = 0; i < 100; i++) {
    try {
      const r = await fetch(`${base}/health`);
      if (r.status) break;
    } catch { await Bun.sleep(50); }
  }
  return { port, proc };
}

async function pyCall(port, name, step) {
  const res = await fetch(
    `http://127.0.0.1:${port}${step.path.replace(`/${name}`, `/${name}`)}`,
    { method: step.method || 'GET',
      // connection close: python agenda/registry are http/1.1 and
      // answer auth failures without reading the body, so a reused
      // connection parses the leftover body as the next request
      // line (501). that is a unit-era socket artifact, not tenant
      // behavior; the module host buffers bodies whole.
      headers: { connection: 'close', ...(step.headers || {}) },
      body: step.body === undefined ? undefined
        : typeof step.body === 'string' ? step.body
        : JSON.stringify(step.body) });
  return { status: res.status, text: await res.text(),
    headers: res.headers };
}

function normalize(text, step) {
  let out = text
    .replace(/"(fetchedAt|ingested_at|fetched_at)": "[^"]+"/g, '"$1": "TS"')
    .replace(/"updated": "[A-Z][a-z]{2} \d{1,2}, \d{4}"/g,
      '"updated": "DATE"')
    .replace(/updated [A-Z][a-z]{2} \d{1,2}, \d{4}/g, 'updated DATE');
  if (step.normalizeError)
    out = out.replace(/"error": "(?:[^"\\]|\\.)*"/, '"error": "ERR"');
  return out;
}

async function runParity(name, host, port, steps) {
  for (const step of steps) {
    const label = `${name} ${step.method || 'GET'} ${step.path}`;
    const py = await pyCall(port, name, step);
    const js = await jsCall(host, name, step);
    expect(js.status, label).toBe(py.status);
    if ((step.method || 'GET') === 'HEAD' && js.status === 501) {
      // wire clients discard head bodies; python sends the 501
      // page, the router strips it the same way
      expect(py.text, label).toBe('');
      expect(js.text, label).toContain("Unsupported method ('HEAD')");
    } else {
      expect(normalize(js.text, step), label)
        .toBe(normalize(py.text, step));
    }
    for (const h of ['content-type', 'cache-control',
        'access-control-allow-origin']) {
      const pyH = py.headers.get(h), jsH = js.headers.get(h);
      if (pyH !== null || jsH !== null)
        expect(jsH, `${label} header ${h}`).toBe(pyH);
    }
  }
}

const bearer = (t) => ({ authorization: `Bearer ${t}` });
const html = { accept: 'text/html' };

// ---- manifests ------------------------------------------------

test('slice 3 manifests: enumeration shape, envs mirror python tenants', async () => {
  const ms = await enumerateModules(modulesDir);
  const pyTenants = JSON.parse(fs.readFileSync(path.join(
    import.meta.dir, '..', 'tenant-hosts', 'python-tenants.json'),
    'utf8')).tenants;
  for (const name of ['agenda', 'digest', 'affect', 'registry']) {
    const m = ms.find((x) => x.name === name);
    expect(m, name).toBeTruthy();
    expect(m.isolation).toBe('in-process');
    expect(m.handler_style).toBe('native');
    expect(m.cap_mb).toBe(8);
    expect(m.strip_prefix).toBe(`/${name}`);
    expect(fs.existsSync(m.entry)).toBe(true);
    expect(m.envs).toEqual(pyTenants[name].envs);
    expect(m.hosts).toContain('api.casuconsulto.click');
    expect(m.paths.length).toBeGreaterThan(3);
    expect(m.operations.length).toBeGreaterThan(2);
    for (const op of m.operations) {
      expect(op.name.startsWith(`${name}.`)).toBe(true);
      expect(op.api.method).toBeTruthy();
      expect(op.api.path.startsWith(`/${name}`)).toBe(true);
      expect(op.cli.verb[0]).toBe(name);
      expect(op.surfaces).toContain('api');
    }
    expect(m.env_needs.length).toBeGreaterThan(2);
    for (const need of m.env_needs)
      expect(typeof need.secret).toBe('boolean');
    // doctor rule: tenant code never reads the process env
    const src = fs.readFileSync(m.entry, 'utf8');
    expect(src.includes('process.env')).toBe(false);
  }
  const shared = fs.readFileSync(
    path.join(modulesDir, '_shared.mjs'), 'utf8');
  expect(shared.includes('process.env')).toBe(false);
});

// ---- affect ---------------------------------------------------

parityTest('affect parity vs python', async () => {
  const pyDir = tmpDir('py-affect'), jsDir = tmpDir('js-affect-state');
  for (const d of [pyDir, jsDir])
    fs.writeFileSync(path.join(d, '.deploy-token'), 'nonce-affect\n');
  const { port } = await pyServer('affect', {
    AFFECT_DATA: path.join(pyDir, 'readout.json'),
    AFFECT_WRITE_TOKEN: 'write-tok',
    DEPLOY_TOKEN_FILE: path.join(pyDir, '.deploy-token') });
  const host = await jsHost('affect', {
    AFFECT_DATA: path.join(jsDir, 'readout.json'),
    DEPLOY_TOKEN_FILE: path.join(jsDir, '.deploy-token') },
    { AFFECT_WRITE_TOKEN: 'write-tok' });

  const readout = {
    persona: 'tacitus-main', shadow: true, mode: 'shadow',
    generated_at: '2026-12-28T12:00:00Z', stale_after_seconds: 1800,
    percentages: { uncertainty: 42.5, friction: 10, staleness: 0,
      load: 99.25, momentum: 50, unexamined_agreement: 3 },
    dimensions: { uncertainty: { value: 0.425, updated_at: 'x',
      evidence: 7, confidence: 'ok' },
      friction: { value: 2, confidence: 'bogus' } },
    rules_in_force: ['r1', 42, 'r2'],
    threshold_crossings: [
      { dimension: 'load', percent: 99.25, threshold: 60 },
      { dimension: 'nope', percent: 1 },
      { dimension: 'load', percent: 200 }],
    load_detail: { owed_by_tacitus: 2, owed_by_oz: 1, extra: 'drop' },
    events_considered: 123, note: 'café — glitch', secret_field: 'drop',
  };
  await runParity('affect', host, port, [
    { path: '/affect' },
    { path: '/affect', headers: html },
    { path: '/affect/' },
    { path: '/affect/health' },
    { path: '/affect/readout.json' },
    { path: '/affect/manifest.json' },
    { path: '/affect/.deploy-token' },
    { path: '/affect/nope' },
    { path: '/affect/readout', method: 'POST', body: readout },
    { path: '/affect/readout', method: 'POST', body: readout,
      headers: bearer('wrong') },
    { path: '/affect/readout', method: 'POST', body: readout,
      headers: bearer('write-tok') },
    { path: '/affect/readout.json' },
    { path: '/affect/health' },
    { path: '/affect/readout', method: 'POST', headers: bearer('write-tok'),
      body: { ...readout, note: 'craving talk' } },
    { path: '/affect/readout', method: 'POST', headers: bearer('write-tok'),
      body: { ...readout, persona: 'other' } },
    { path: '/affect/readout', method: 'POST', headers: bearer('write-tok'),
      body: { ...readout, shadow: 'yes' } },
    { path: '/affect/readout', method: 'POST', headers: bearer('write-tok'),
      body: { ...readout, percentages: { uncertainty: 1 } } },
    { path: '/affect/readout', method: 'POST', headers: bearer('write-tok'),
      body: [1, 2] },
    { path: '/affect/readout', method: 'POST', headers: bearer('write-tok'),
      body: '{bad json', normalizeError: true },
    { path: '/affect/readout', method: 'POST', headers: bearer('write-tok'),
      body: '' },
    { path: '/affect/readout', method: 'POST', headers: bearer('write-tok'),
      body: 'x'.repeat(256 * 1024 + 1) },
    { path: '/affect/nope', method: 'POST', body: {} },
    { path: '/affect/health', method: 'PUT', body: {} },
    { path: '/affect/health', method: 'HEAD' },
  ]);
  // stored file parity (ingested_at normalized)
  const pyFile = fs.readFileSync(path.join(pyDir, 'readout.json'), 'utf8');
  const jsFile = fs.readFileSync(path.join(jsDir, 'readout.json'), 'utf8');
  expect(normalize(jsFile, {})).toBe(normalize(pyFile, {}));
});

// ---- digest ---------------------------------------------------

parityTest('digest parity vs python', async () => {
  const pyDir = tmpDir('py-digest'), jsDir = tmpDir('js-digest-state');
  for (const d of [pyDir, jsDir])
    fs.writeFileSync(path.join(d, '.deploy-token'), 'nonce-digest\n');
  const { port } = await pyServer('digest', {
    DIGEST_DB: path.join(pyDir, 'digest.db'),
    DIGEST_WRITE_TOKEN: 'write-tok',
    DEPLOY_TOKEN_FILE: path.join(pyDir, '.deploy-token') });
  const host = await jsHost('digest', {
    DIGEST_DB: path.join(jsDir, 'digest.db'),
    DEPLOY_TOKEN_FILE: path.join(jsDir, '.deploy-token') },
    { DIGEST_WRITE_TOKEN: 'write-tok' });

  const edition = (date, title) => ({
    date, overview: `overview ${date} — café`, notes: null,
    generatedAt: `${date}T12:00:00Z`, stray: 'drop',
    stories: [
      { rank: 2, title: 'second', url: 'https://x/2', source: 'hn',
        points: 5, comments: null, category: 'ai', summary: 's2',
        keyDetail: null, discussionUrl: 'https://d/2' },
      { rank: 1, title, url: 'https://x/1', source: 'lobsters',
        points: null, comments: 3, category: 'systems', summary: 's1' },
    ],
    projects: [{ name: 'p1', url: null, description: 'd1' }],
  });
  const e1 = edition('2026-12-27', 'first — élan');
  const e2 = edition('2026-12-28', 'newer');
  await runParity('digest', host, port, [
    { path: '/digest' },
    { path: '/digest', headers: html },
    { path: '/digest/health' },
    { path: '/digest/latest.json' },
    { path: '/digest/editions.json' },
    { path: '/digest/manifest.json' },
    { path: '/digest/.deploy-token' },
    { path: '/digest/editions/2026-12-27.json' },
    { path: '/digest/nope' },
    { path: '/digest/editions', method: 'POST', body: e1 },
    { path: '/digest/editions', method: 'POST', body: e1,
      headers: bearer('write-tok') },
    { path: '/digest/editions', method: 'POST',
      body: { edition: edition('2026-12-27', 'first revised') },
      headers: bearer('write-tok') },
    { path: '/digest/editions', method: 'POST', body: e2,
      headers: bearer('write-tok') },
    { path: '/digest/health' },
    { path: '/digest/latest.json' },
    { path: '/digest/editions.json' },
    { path: '/digest/editions/2026-12-27.json' },
    { path: '/digest/editions/2026-12-29.json' },
    { path: '/digest/editions', method: 'POST', headers: bearer('write-tok'),
      body: { ...e1, date: '27-12-2026' } },
    { path: '/digest/editions', method: 'POST', headers: bearer('write-tok'),
      body: { ...e1, stories: [] } },
    { path: '/digest/editions', method: 'POST', headers: bearer('write-tok'),
      body: { ...e1, stories: [e1.stories[0], e1.stories[0]] } },
    { path: '/digest/editions', method: 'POST', headers: bearer('write-tok'),
      body: { ...e1, stories: [{ ...e1.stories[0], rank: true }] } },
    { path: '/digest/editions', method: 'POST', headers: bearer('write-tok'),
      body: { ...e1, stories: [{ ...e1.stories[0], points: 1.5 }] } },
    { path: '/digest/editions', method: 'POST', headers: bearer('write-tok'),
      body: { ...e1, overview: 42 } },
    { path: '/digest/editions', method: 'POST', headers: bearer('write-tok'),
      body: '{bad', normalizeError: true },
    { path: '/digest/nope', method: 'POST', body: {} },
    { path: '/digest/health', method: 'DELETE' },
    { path: '/digest/health', method: 'HEAD' },
  ]);
  // db row parity (ingested_at excluded)
  const dump = (p) => {
    const db = new Database(p, { readonly: true });
    const out = {
      editions: db.query('SELECT date, overview, notes, generated_at'
        + ' FROM editions ORDER BY date').all(),
      stories: db.query('SELECT * FROM stories'
        + ' ORDER BY edition_date, rank').all(),
      projects: db.query('SELECT * FROM projects'
        + ' ORDER BY edition_date, idx').all(),
    };
    db.close();
    return out;
  };
  expect(dump(path.join(jsDir, 'digest.db')))
    .toEqual(dump(path.join(pyDir, 'digest.db')));
});

// ---- agenda ---------------------------------------------------

parityTest('agenda parity vs python (unprovisioned + provisioned health)', async () => {
  const pyDir = tmpDir('py-agenda'), jsDir = tmpDir('js-agenda-state');
  for (const d of [pyDir, jsDir])
    fs.writeFileSync(path.join(d, '.deploy-token'), 'nonce-agenda');
  const { port } = await pyServer('agenda', {
    AGENDA_READ_TOKEN: 'read-tok',
    AGENDA_TOKEN_FILE: path.join(pyDir, 'google-refresh-token'),
    AGENDA_STATE_FILE: path.join(pyDir, 'oauth-state'),
    DEPLOY_TOKEN_FILE: path.join(pyDir, '.deploy-token'),
    GOOGLE_CLIENT_ID: '', GOOGLE_CLIENT_SECRET: '',
    GOOGLE_REFRESH_TOKEN: '' });
  const host = await jsHost('agenda', {
    AGENDA_TOKEN_FILE: path.join(jsDir, 'google-refresh-token'),
    AGENDA_STATE_FILE: path.join(jsDir, 'oauth-state'),
    DEPLOY_TOKEN_FILE: path.join(jsDir, '.deploy-token') },
    { AGENDA_READ_TOKEN: 'read-tok' });
  await runParity('agenda', host, port, [
    { path: '/agenda' },
    { path: '/agenda/health' },
    { path: '/agenda/events.json' },
    { path: '/agenda/events.json', headers: bearer('wrong') },
    { path: '/agenda/events.json', headers: bearer('read-tok') },
    { path: '/agenda/extras.json', headers: bearer('read-tok') },
    { path: '/agenda/oauth/callback?code=x&state=y' },
    { path: '/agenda/.deploy-token' },
    { path: '/agenda/nope' },
    { path: '/agenda/health', method: 'POST', body: {} },
    { path: '/agenda/health', method: 'HEAD' },
  ]);
});

test('agenda shaping: python test fixture, exact shape', () => {
  const sat = new Date('2026-12-12T18:00:00Z'); // 12:00 central
  const events = [[
    { summary: 'Arza volunteer meeting', status: 'confirmed',
      start: { dateTime: '2026-12-15T13:30:00-06:00' },
      location: 'secret place', description: 'nope',
      attendees: [{ email: 'x@y.z' }] },
    { summary: 'IOP', recurringEventId: 'abc',
      start: { dateTime: '2026-12-14T18:00:00-06:00' },
      end: { dateTime: '2026-12-14T21:00:00-06:00' },
      location: 'Recovery Unplugged, 5419 S Congress Ave' },
    { summary: "Someone's birthday", start: { date: '2026-12-13' } },
    { summary: 'Cancelled thing', status: 'cancelled',
      start: { date: '2026-12-13' } },
    { summary: 'Too far', start: { date: '2026-12-25' } },
    { summary: 'Hanukkah', start: { date: '2026-12-14' } },
  ], [{ summary: "Someone's birthday", start: { date: '2026-12-13' } }]];
  const extras = shapeExtras(events, sat);
  expect(extras.map((e) => e.title)).toEqual(
    ["Someone's birthday", 'Hanukkah', 'Arza volunteer meeting']);
  expect(extras[2]).toEqual({ date: '2026-12-15', time: '13:30',
    title: 'Arza volunteer meeting', detail: '', kind: 'oneoff' });
  expect(extras[0].detail).toBe('Birthday');
  for (const e of extras)
    expect(Object.keys(e).sort())
      .toEqual(['date', 'detail', 'kind', 'time', 'title']);
  const all = shapeEvents(events, sat);
  const iop = all.find((e) => e.title === 'IOP');
  expect([iop.time, iop.endTime, iop.kind, iop.recurring])
    .toEqual(['18:00', '21:00', 'recurring', true]);
  expect(iop.location).toContain('5419 S Congress');
  for (const e of all)
    expect(Object.keys(e).sort()).toEqual(['date', 'endTime', 'kind',
      'location', 'recurring', 'time', 'title']);
});

test('agenda payloads: provisioned fetch, cache, stale, env partition', async () => {
  const dir = tmpDir('agenda-unit');
  const vars = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs',
    GOOGLE_REFRESH_TOKEN: 'rt',
    AGENDA_TOKEN_FILE: path.join(dir, 'tok'),
    AGENDA_STATE_FILE: path.join(dir, 'state') };
  const now = new Date('2026-12-12T18:00:00Z');
  const good = async () => [{ date: '2026-12-15', time: '13:30',
    endTime: '', title: 'Arza', location: '', kind: 'oneoff',
    recurring: false }];
  const p1 = await eventsPayload(vars, 'unit-a', now, good);
  expect(p1.live).toBe(true);
  expect(p1.events[0].title).toBe('Arza');
  expect(p1.windowDays).toBe(21);
  // cache: failing fetch inside ttl still serves live cache
  const boom = async () => {
    const e = new Error('down'); e.name = 'URLError'; throw e;
  };
  const p2 = await eventsPayload(vars, 'unit-a', now, boom);
  expect(p2.live).toBe(true);
  // other env has no cache: failure is honest empty, no cross-env
  const p3 = await eventsPayload(vars, 'unit-b', now, boom);
  expect([p3.live, p3.stale, p3.events]).toEqual([false, true, []]);
  expect(p3.reason).toBe('google fetch failed (URLError)');
  // extras derive from events
  const ex = await extrasPayload(vars, 'unit-a', now, null, good);
  expect(ex.extras).toEqual([{ date: '2026-12-15', time: '13:30',
    title: 'Arza', detail: '', kind: 'oneoff' }]);
  expect(ex.windowDays).toBe(8);
  // unprovisioned
  const p4 = await eventsPayload({}, 'unit-c', now, good);
  expect([p4.live, p4.stale, p4.reason])
    .toEqual([false, true, 'google oauth not provisioned']);
});

test('agenda oauth callback guards + success mode 600', async () => {
  const dir = tmpDir('agenda-callback');
  const vars = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs',
    AGENDA_TOKEN_FILE: path.join(dir, 'tok'),
    AGENDA_STATE_FILE: path.join(dir, 'state') };
  const q = (s) => new URLSearchParams(s);
  const exchange = async () => ({ refresh_token: 'rt-value' });
  expect((await handleCallback(vars, 'cb', q('code=x&state=y'), exchange))[0])
    .toBe(410);
  fs.writeFileSync(vars.AGENDA_STATE_FILE, 's3cret-state\n');
  expect((await handleCallback(vars, 'cb', q('code=x&state=wrong'),
    exchange))[0]).toBe(410);
  const [status, msg] = await handleCallback(vars, 'cb',
    q('code=x&state=s3cret-state'), exchange);
  expect(status).toBe(200);
  expect(msg).toContain('provisioned');
  expect(fs.statSync(vars.AGENDA_TOKEN_FILE).mode & 0o777).toBe(0o600);
  expect(fs.readFileSync(vars.AGENDA_TOKEN_FILE, 'utf8').trim())
    .toBe('rt-value');
  expect(fs.existsSync(vars.AGENDA_STATE_FILE)).toBe(false);
  // window closed now that a token exists
  fs.writeFileSync(vars.AGENDA_STATE_FILE, 's3cret-state\n');
  expect((await handleCallback(vars, 'cb', q('code=x&state=s3cret-state'),
    exchange))[0]).toBe(410);
});

// ---- registry -------------------------------------------------

const registrySeed = {
  updated: 'Dec 13, 2026',
  categories: [{ id: 'tools', label: 'Tools' },
    { id: 'music', label: 'Music' }],
  stats: [{ label: 'projects', value: 2 }],
  now: [{ label: 'now', title: 'building', text: 'the estate — café' }],
  projects: [
    { id: 'alpha', title: 'Alpha <b>', status: 'live', tone: 'green',
      summary: 'first — élan', categories: ['tools'], featured: true,
      details: ['d1'], tags: ['bun'],
      links: [{ label: 'site', url: 'https://example.com' },
        { label: 'source', url: 'https://github.com/casuconsulto/alpha' }] },
    { id: 'beta', title: 'Beta', status: 'wip', tone: 'amber',
      summary: 'second', categories: ['music', 'tools'],
      link: { label: 'repo', url: 'https://github.com/ozmos343/beta' } },
  ],
  githubOverrides: { gamma: { description: 'overridden', language: 'go' } },
};
const githubRepos = [
  { name: 'alpha', description: 'card-linked, subtracted',
    language: 'JavaScript', url: 'https://github.com/casuconsulto/alpha',
    pushedAt: '2026-12-20T00:00:00Z', visibility: 'PUBLIC' },
  { name: 'gamma', description: 'orig', language: 'Python',
    url: 'https://github.com/casuconsulto/gamma',
    pushedAt: '2026-12-21T00:00:00Z', visibility: 'PUBLIC' },
  { name: 'ozmos-343', description: 'excluded', language: null,
    url: 'https://github.com/casuconsulto/ozmos-343',
    pushedAt: '2026-12-22T00:00:00Z', visibility: 'PUBLIC' },
  { name: 'secret', description: 'private', language: null,
    url: 'https://github.com/casuconsulto/secret',
    pushedAt: '2026-12-23T00:00:00Z', visibility: 'PRIVATE' },
];

parityTest('registry parity vs python', async () => {
  const pyDir = tmpDir('py-registry'), jsDir = tmpDir('js-registry-state');
  for (const d of [pyDir, jsDir]) {
    fs.writeFileSync(path.join(d, 'seed.json'),
      JSON.stringify(registrySeed));
    fs.writeFileSync(path.join(d, '.deploy-token'), 'nonce-registry\n');
  }
  const { port } = await pyServer('registry', {
    REGISTRY_DB: path.join(pyDir, 'registry.db'),
    REGISTRY_SEED: path.join(pyDir, 'seed.json'),
    REGISTRY_WRITE_TOKEN: 'write-tok',
    REGISTRY_DEPLOY_TOKEN_FILE: path.join(pyDir, '.deploy-token') });
  const host = await jsHost('registry', {
    REGISTRY_DB: path.join(jsDir, 'registry.db'),
    REGISTRY_SEED: path.join(jsDir, 'seed.json'),
    REGISTRY_DEPLOY_TOKEN_FILE: path.join(jsDir, '.deploy-token') },
    { REGISTRY_WRITE_TOKEN: 'write-tok' });
  // seed both dbs + fresh github cache so no network either side
  await pyCall(port, 'registry', { path: '/registry/health' });
  await jsCall(host, 'registry', { path: '/registry/health' });
  for (const d of [pyDir, jsDir]) {
    const db = new Database(path.join(d, 'registry.db'));
    db.query('INSERT OR REPLACE INTO github_cache (id, fetched_at,'
      + ' repos_json) VALUES (1,?,?)')
      .run(Date.now() / 1000, JSON.stringify(githubRepos));
    db.close();
  }

  const newRec = { id: 'delta', title: 'Delta', status: 'live',
    summary: 'third', categories: ['tools'], tone: 'plain',
    tags: ['x'], extraField: { nested: [1, 2.5, 'é'] } };
  await runParity('registry', host, port, [
    { path: '/registry' },
    { path: '/registry', headers: html },
    { path: '/registry?format=txt' },
    { path: '/registry?format=json', headers: html },
    { path: '/registry/health' },
    { path: '/registry/manifest.json' },
    { path: '/registry/projects.json' },
    { path: '/registry/projects.txt' },
    { path: '/registry/projects' },
    { path: '/registry/projects/alpha.json' },
    { path: '/registry/projects/alpha.txt' },
    { path: '/registry/projects/nope.json' },
    { path: '/registry/github.json' },
    { path: '/registry/github.txt' },
    { path: '/registry/hub.json' },
    { path: '/registry/categories.json' },
    { path: '/registry/categories.txt' },
    { path: '/registry/now.json' },
    { path: '/registry/now.txt' },
    { path: '/registry/fragments/hub-cards.html' },
    { path: '/registry/v1/fragments/hub-cards.html' },
    { path: '/registry/.deploy-token' },
    { path: '/registry/nope' },
    { path: '/registry/projects/delta', method: 'PUT', body: newRec },
    { path: '/registry/projects/delta', method: 'PUT', body: newRec,
      headers: bearer('wrong') },
    { path: '/registry/projects/delta', method: 'PUT', body: newRec,
      headers: bearer('write-tok') },
    { path: '/registry/projects/delta', method: 'PUT',
      body: { ...newRec, title: 'Delta v2' }, headers: bearer('write-tok') },
    { path: '/registry/projects/delta.json' },
    { path: '/registry/projects', method: 'PUT', body: newRec,
      headers: bearer('write-tok') },
    { path: '/registry/projects/epsilon', method: 'PUT',
      body: { ...newRec, id: 'epsilon', categories: ['bogus'] },
      headers: bearer('write-tok') },
    { path: '/registry/projects/epsilon', method: 'PUT',
      body: { ...newRec, id: 'other' }, headers: bearer('write-tok') },
    { path: '/registry/projects/epsilon', method: 'PUT',
      body: { ...newRec, id: 'epsilon', tone: 'red' },
      headers: bearer('write-tok') },
    { path: '/registry/projects/epsilon', method: 'PUT',
      body: { ...newRec, id: 'epsilon',
        link: { label: 'x', url: 'ftp://x' } },
      headers: bearer('write-tok') },
    { path: '/registry/projects/epsilon', method: 'PUT',
      body: '{bad', headers: bearer('write-tok'), normalizeError: true },
    { path: '/registry/github-overrides/gamma', method: 'PUT',
      body: { description: 'new desc' }, headers: bearer('write-tok') },
    { path: '/registry/github-overrides/gamma', method: 'PUT',
      body: { sort: 1 }, headers: bearer('write-tok') },
    { path: '/registry/github-overrides/gamma', method: 'PUT',
      body: {}, headers: bearer('write-tok') },
    { path: '/registry/github.json' },
    { path: '/registry/projects/delta', method: 'DELETE',
      headers: bearer('write-tok') },
    { path: '/registry/projects/delta.json' },
    { path: '/registry/projects/delta', method: 'DELETE',
      headers: bearer('write-tok') },
    { path: '/registry/projects/nope', method: 'DELETE',
      headers: bearer('write-tok') },
    { path: '/registry/health' },
    { path: '/registry/projects.json' },
    { path: '/registry/health', method: 'POST', body: {} },
    { path: '/registry/health', method: 'HEAD' },
  ]);
  // db row parity (timestamps excluded)
  const dump = (p) => {
    const db = new Database(p, { readonly: true });
    const out = {
      projects: db.query('SELECT id, record_json, visible, sort'
        + ' FROM projects ORDER BY id').all(),
      overrides: db.query('SELECT repo, description, language'
        + ' FROM github_overrides ORDER BY repo').all(),
      meta: db.query("SELECT key, value_json FROM meta"
        + " WHERE key != 'seeded_at' ORDER BY key").all(),
    };
    db.close();
    return out;
  };
  expect(dump(path.join(jsDir, 'registry.db')))
    .toEqual(dump(path.join(pyDir, 'registry.db')));
});

parityTest('registry writes unconfigured: 503 parity', async () => {
  const pyDir = tmpDir('py-registry-nowrite');
  const jsDir = tmpDir('js-registry-nowrite');
  for (const d of [pyDir, jsDir])
    fs.writeFileSync(path.join(d, 'seed.json'),
      JSON.stringify(registrySeed));
  const { port } = await pyServer('registry', {
    REGISTRY_DB: path.join(pyDir, 'registry.db'),
    REGISTRY_SEED: path.join(pyDir, 'seed.json'),
    REGISTRY_WRITE_TOKEN: '' });
  const host = await jsHost('registry', {
    REGISTRY_DB: path.join(jsDir, 'registry.db'),
    REGISTRY_SEED: path.join(jsDir, 'seed.json') });
  await runParity('registry', host, port, [
    { path: '/registry/projects/delta', method: 'PUT',
      body: { id: 'delta' }, headers: bearer('anything') },
    { path: '/registry/projects/alpha', method: 'DELETE' },
  ]);
});

test('registry github stale: last-good served, error stated', async () => {
  const dir = tmpDir('registry-stale');
  fs.writeFileSync(path.join(dir, 'seed.json'),
    JSON.stringify(registrySeed));
  const vars = { REGISTRY_DB: path.join(dir, 'registry.db'),
    REGISTRY_SEED: path.join(dir, 'seed.json'),
    REGISTRY_GITHUB_TTL: '0' };
  const ctx = { tenant: 'registry', env: 'prod', vars,
    githubFetcher: async () => githubRepos };
  const req = () => new Request('http://modules.local/github.json');
  const r1 = await registryHandler(req(), ctx);
  const j1 = await r1.json();
  expect(j1.stale).toBe(false);
  expect(j1.rows.map((r) => r.name)).toEqual(['gamma']);
  expect(j1.rows[0].description).toBe('overridden');
  expect(j1.rows[0].language).toBe('GO');
  // ttl 0: next read refetches; failure serves last-good stale
  const ctxDown = { ...ctx, githubFetcher: async () => {
    throw new Error('HTTP Error 403: rate limited'); } };
  const r2 = await registryHandler(req(), ctxDown);
  const j2 = await r2.json();
  expect(j2.stale).toBe(true);
  expect(j2.github_error).toContain('403');
  expect(j2.rows.map((r) => r.name)).toEqual(['gamma']);
  expect(j2.fetched_at).toBeTruthy();
});

// ---- router integration ---------------------------------------

test('router: lazy-py dispatch in-process, env partition, refusal', async () => {
  const manifests = await enumerateModules(modulesDir);
  const picked = manifests.filter((m) =>
    ['agenda', 'digest', 'affect', 'registry'].includes(m.name));
  const dir = tmpDir('router');
  for (const m of picked) {
    m.envs = {
      prod: { data_dir: dir, secret_dir: dir, vars: {
        DIGEST_DB: path.join(dir, 'digest-prod.db'),
        AFFECT_DATA: path.join(dir, 'readout-prod.json'),
        REGISTRY_DB: path.join(dir, 'registry-prod.db'),
        REGISTRY_SEED: path.join(dir, 'no-seed.json'),
        AGENDA_TOKEN_FILE: path.join(dir, 'tok-prod'),
        AGENDA_STATE_FILE: path.join(dir, 'state-prod'),
        DEPLOY_TOKEN_FILE: path.join(dir, '.deploy-token'),
        REGISTRY_DEPLOY_TOKEN_FILE: path.join(dir, '.deploy-token'),
      } },
      preview: { data_dir: dir, secret_dir: dir, vars: {
        DIGEST_DB: path.join(dir, 'digest-preview.db'),
        AFFECT_DATA: path.join(dir, 'readout-preview.json'),
        REGISTRY_DB: path.join(dir, 'registry-preview.db'),
        REGISTRY_SEED: path.join(dir, 'no-seed.json'),
        AGENDA_TOKEN_FILE: path.join(dir, 'tok-preview'),
        AGENDA_STATE_FILE: path.join(dir, 'state-preview'),
        DEPLOY_TOKEN_FILE: path.join(dir, '.deploy-token'),
        REGISTRY_DEPLOY_TOKEN_FILE: path.join(dir, '.deploy-token'),
      } },
    };
  }
  const host = new ModuleHost(picked, { log: () => {} });
  const cfg = { tenants: [], preview_labels: {}, preview_root: dir,
    lazy_routes: [{ prefix: '/lazy-py',
      upstream: 'http://127.0.0.1:1',
      tenants: ['agenda', 'digest', 'affect', 'registry'] }] };
  const server = createRouter(cfg, 0, host);
  try {
    for (const name of ['agenda', 'digest', 'affect', 'registry']) {
      const r = await fetch(
        `http://127.0.0.1:${server.port}/lazy-py/${name}/health`);
      expect(r.status, name).toBe(200);
      expect(r.headers.get('x-module-host')).toBe('in-process');
      expect((await r.json()).ok).toBe(true);
    }
    const preview = await fetch(
      `http://127.0.0.1:${server.port}/lazy-py/digest/health?env=preview`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get('x-served-from')).toBe('preview');
    // dev env not declared for these modules: 403, no fallback
    const dev = await fetch(
      `http://127.0.0.1:${server.port}/lazy-py/digest/health?env=dev`);
    expect(dev.status).toBe(403);
    const acct = await (await fetch(
      `http://127.0.0.1:${server.port}/__modules/accounting`)).json();
    expect(acct.tenants.filter((t) => t.resident).length)
      .toBeGreaterThanOrEqual(4);
  } finally {
    server.stop(true);
  }
});

test('agenda google fetch wiring: token, calendars, window, shaping', async () => {
  const dir = tmpDir('agenda-fetch');
  const vars = { GOOGLE_CLIENT_ID: 'cid', GOOGLE_CLIENT_SECRET: 'cs',
    GOOGLE_REFRESH_TOKEN: 'rt', AGENDA_READ_TOKEN: 'read-tok',
    AGENDA_TOKEN_FILE: path.join(dir, 'tok'),
    AGENDA_STATE_FILE: path.join(dir, 'state') };
  const calls = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts = {}) => {
    calls.push({ url: String(url), opts });
    const json = (obj) => new Response(JSON.stringify(obj),
      { headers: { 'content-type': 'application/json' } });
    if (String(url).includes('oauth2.googleapis.com'))
      return json({ access_token: 'at' });
    if (String(url).includes('calendarList'))
      return json({ items: [{ id: 'a@x', selected: true },
        { id: 'skip@x', selected: false }, { id: 'b@x' }] });
    if (String(url).includes('a%40x'))
      return json({ items: [{ summary: 'Dentist',
        start: { dateTime: new Date(Date.now() + 86400000).toISOString() },
        end: { dateTime: new Date(Date.now() + 90000000).toISOString() },
        location: 'clinic' }] });
    return new Response('nope', { status: 500 }); // b@x unreadable
  };
  try {
    const ctx = { tenant: 'agenda', env: 'fetch-unit', vars };
    const res = await agendaHandler(new Request(
      'http://modules.local/events.json',
      { headers: bearer('read-tok') }), ctx);
    const body = await res.json();
    expect(body.live).toBe(true);
    expect(body.events.map((e) => e.title)).toEqual(['Dentist']);
    const tokenCall = calls.find((c) => c.url.includes('oauth2'));
    expect(tokenCall.opts.body).toContain('grant_type=refresh_token');
    expect(tokenCall.opts.body).toContain('refresh_token=rt');
    const eventCalls = calls.filter((c) => c.url.includes('/events?'));
    expect(eventCalls.length).toBe(2); // selected=false skipped
    expect(eventCalls[0].url).toContain('singleEvents=true');
    expect(eventCalls[0].url).toContain('timeMin=');
    expect(eventCalls[0].opts.headers.authorization).toBe('Bearer at');
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('registry github fetch: pagination + normalization', async () => {
  const dir = tmpDir('registry-fetch');
  fs.writeFileSync(path.join(dir, 'seed.json'),
    JSON.stringify(registrySeed));
  const vars = { REGISTRY_DB: path.join(dir, 'registry.db'),
    REGISTRY_SEED: path.join(dir, 'seed.json') };
  const realFetch = globalThis.fetch;
  let page = 0;
  globalThis.fetch = async () => {
    page += 1;
    if (page === 1)
      return new Response(JSON.stringify([
        { name: 'one', description: null, language: 'Go',
          html_url: 'https://github.com/casuconsulto/one',
          pushed_at: '2026-12-01T00:00:00Z', private: false }]),
        { headers: { link:
          '<https://api.github.com/next>; rel="next"' } });
    return new Response(JSON.stringify([
      { name: 'two', description: 'd2', language: null,
        html_url: 'https://github.com/casuconsulto/two',
        pushed_at: '2026-12-02T00:00:00Z', private: true }]));
  };
  try {
    const ctx = { tenant: 'registry', env: 'prod', vars };
    const res = await registryHandler(
      new Request('http://modules.local/github.json'), ctx);
    const body = await res.json();
    expect(page).toBe(2);
    expect(body.rows.map((r) => r.name)).toEqual(['one']);
    expect(body.rows[0].language).toBe('GO');
    expect(body.stale).toBe(false);
  } finally {
    globalThis.fetch = realFetch;
  }
});
