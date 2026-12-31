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
