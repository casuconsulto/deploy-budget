// central logging slice 3: estate wiring tests. run:
// bun test router/logs-wiring.test.mjs
import { test, expect } from 'bun:test';
import { ModuleHost, LOG_PROPERTY } from './modules.mjs';

function manifest(name) {
  return { name, isolation: 'in-process', cap_mb: 8,
    handler_style: 'native', entry: '/nonexistent.mjs',
    envs: { prod: { data_dir: '/tmp', vars: {} } } };
}

function capture() {
  const sent = [];
  const fetchFn = async (url, opts) => {
    sent.push({ url, headers: opts.headers,
      body: JSON.parse(opts.body) });
    return { ok: true, status: 200,
      json: async () => ({ ok: true, fingerprints: [] }) };
  };
  return { sent, fetchFn };
}

test('host failure events forward per-tenant with mapped property', async () => {
  const { sent, fetchFn } = capture();
  const host = new ModuleHost([manifest('affect'), manifest('rng')],
    { log: () => {}, logs_tokens: { 'affect-api': 'tok-a', rng: 'tok-r' },
      logs_fetch: fetchFn });
  host.log('load_failed', { tenant: 'affect', env: 'prod',
    error: 'Error: boom token=sekrit' });
  host.log('header_timeout', { tenant: 'rng', env: 'prod' });
  host.log('evict', { tenant: 'rng', env: 'prod' }); // local only
  await host.loggerFor('affect').flush();
  await host.loggerFor('rng').flush();
  expect(sent.length).toBe(2);
  expect(sent[0].body.events[0].property).toBe('affect-api');
  expect(sent[0].body.events[0].level).toBe('error');
  expect(sent[0].body.events[0].kind).toBe('estate.load_failed');
  expect(JSON.stringify(sent[0].body)).not.toContain('sekrit');
  expect(sent[1].body.events[0].level).toBe('warning');
});

test('ctx.log forwards, failure-shaped defaults error', async () => {
  const { sent, fetchFn } = capture();
  const host = new ModuleHost([manifest('themes')],
    { log: () => {}, logs_tokens: { themes: 'tok-t' },
      logs_fetch: fetchFn });
  const inst = host.instances.get('themes/prod');
  const ctx = host.ctxFor(inst, {});
  ctx.log('themes generation failed: Error: x');
  ctx.log('admin audit {}', 'info', 'admin.audit');
  await host.loggerFor('themes').flush();
  const events = sent.flatMap(s => s.body.events);
  expect(events.map(e => e.level)).toEqual(['error', 'info']);
  expect(events[1].kind).toBe('admin.audit');
});

test('estate modules map to enrolled properties', async () => {
  expect(LOG_PROPERTY.admin).toBe('estate-admin');
  expect(LOG_PROPERTY.store).toBe('estate-store');
  expect(LOG_PROPERTY['switch-writer']).toBe('switch-writer');
  const { sent, fetchFn } = capture();
  const host = new ModuleHost(
    [manifest('admin'), manifest('store'), manifest('switch-writer')],
    { log: () => {}, logs_fetch: fetchFn,
      logs_tokens: { 'estate-admin': 'tok-a', 'estate-store': 'tok-s',
        'switch-writer': 'tok-w' } });
  for (const m of ['admin', 'store', 'switch-writer'])
    host.log('load', { tenant: m, env: 'prod' });
  for (const m of ['admin', 'store', 'switch-writer'])
    await host.loggerFor(m).flush();
  expect(sent.map(s => s.body.events[0].property).sort())
    .toEqual(['estate-admin', 'estate-store', 'switch-writer']);
});

test('missing tokens stay local, never throw', () => {
  const host = new ModuleHost([manifest('admin'), manifest('rng')],
    { log: () => {}, logs_tokens: {} });
  expect(host.loggerFor('admin')).toBeNull();
  expect(host.loggerFor('rng')).toBeNull();
  host.log('load_failed', { tenant: 'rng', env: 'prod' });
});

test('auth + secrets map to enrolled properties', () => {
  expect(LOG_PROPERTY.auth).toBe('auth');
  expect(LOG_PROPERTY.secrets).toBe('secret-registry');
});

test('secrets canary: planted value never reaches emitted payload', async () => {
  const { sent, fetchFn } = capture();
  const host = new ModuleHost([manifest('secrets')],
    { log: () => {}, logs_fetch: fetchFn,
      logs_tokens: { 'secret-registry': 'tok-s' } });
  const canary = 'CANARY-SECRET-VALUE-9f27';
  const ctx = host.ctxFor(host.instances.get('secrets/prod'), {});
  // every seam a value could ride: msg, fields, error field,
  // explicit kind, host event error.
  ctx.log(`secrets scope-denied principal_id=p1 value=${canary}`);
  ctx.log(`secrets module cold start entries=248 ${canary}`);
  ctx.log(`read failed ${canary}`, 'error', 'secrets.error',
    { outcome: 'error', value: canary, note: canary });
  ctx.log('secrets read', 'info', 'secrets.read',
    { outcome: 'ok', count: 3, entry: canary });
  host.log('load_failed', { tenant: 'secrets', env: 'prod',
    error: `Error: ${canary}` });
  await host.loggerFor('secrets').flush();
  const payload = JSON.stringify(sent);
  expect(payload).not.toContain(canary);
  const events = sent.flatMap(s => s.body.events);
  expect(events.map(e => e.kind)).toEqual(
    ['secrets.denied', 'secrets.load', 'secrets.error',
     'secrets.read', 'estate.load_failed']);
  expect(events.map(e => e.level)).toEqual(
    ['warning', 'info', 'error', 'info', 'error']);
  expect(events[0].fields.actor).toBe('p1');
  expect(events[1].fields.count).toBe(248);
  expect(events[3].fields).toEqual(
    { env: 'prod', outcome: 'ok', count: 3 });
  for (const e of events) {
    expect(e.property).toBe('secret-registry');
    for (const k of Object.keys(e.fields))
      expect(['env', 'outcome', 'actor', 'count']).toContain(k);
  }
});

test('unkinded ctx.log defaults to <module>.log, not tenant.log', async () => {
  const { sent, fetchFn } = capture();
  const host = new ModuleHost([manifest('paste')],
    { log: () => {}, logs_fetch: fetchFn,
      logs_tokens: { paste: 'tok-p' } });
  host.ctxFor(host.instances.get('paste/prod'), {})
    .log('paste module cold start');
  await host.loggerFor('paste').flush();
  expect(sent[0].body.events[0].kind).toBe('paste.log');
});

test('tenantError forwards tenant.error, rate-bounded 10/min', async () => {
  const { sent, fetchFn } = capture();
  const host = new ModuleHost([manifest('cads')],
    { log: () => {}, logs_fetch: fetchFn,
      logs_tokens: { cads: 'tok-c' } });
  let admitted = 0;
  for (let i = 0; i < 25; i++)
    if (host.tenantError('cads', 'error',
      'python tenant cads upstream 5xx',
      { env: 'prod', outcome: '5xx', status: 502 })) admitted += 1;
  expect(admitted).toBe(10);
  await host.loggerFor('cads').flush();
  const events = sent.flatMap(s => s.body.events);
  expect(events.length).toBe(10);
  expect(events[0].kind).toBe('tenant.error');
  expect(events[0].level).toBe('error');
  expect(events[0].fields.module).toBe('cads');
  expect(events[0].property).toBe('cads');
});

test('worker ctx.log forwards central with kind/level', async () => {
  const { sent, fetchFn } = capture();
  const host = new ModuleHost([manifest('aohell')],
    { log: () => {}, logs_fetch: fetchFn,
      logs_tokens: { aohell: 'tok-a' } });
  host.workerMessage(host.instances.get('aohell/prod'),
    { type: 'log', msg: 'generation failed: x',
      level: 'error', kind: 'aohell.generation_failed' });
  await host.loggerFor('aohell').flush();
  expect(sent[0].body.events[0].kind)
    .toBe('aohell.generation_failed');
  expect(sent[0].body.events[0].level).toBe('error');
});
