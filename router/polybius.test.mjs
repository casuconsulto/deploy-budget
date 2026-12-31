// polybius shell (spec polybius-log-viewer slice B mount 1):
// healthz public, api gated logs:read, shell redirects to
// unified auth requesting logs:read. run:
// bun test router/polybius.test.mjs
import { test, expect } from 'bun:test';
import handler from './modules/polybius/index.js';
import manifest from './modules/polybius/manifest.js';

const ctx = { env: 'prod', dataDir: '/tmp/polybius-test',
  vars: { AUTH_CLIENT_POLYBIUS_SECRET: 'test-secret-not-printed',
    CASU_LOGS_TOKENS_FILE: '/nonexistent/logs-tokens.json' },
  log: () => {} };

test('manifest declares host_dispatch polybius only', () => {
  expect(manifest.host_dispatch).toBe(true);
  expect(manifest.hosts).toEqual(['polybius.casuconsulto.click']);
});

test('healthz names configured-ness, never values', async () => {
  const res = await handler(
    new Request('https://polybius.casuconsulto.click/healthz'), ctx);
  expect(res.status).toBe(200);
  const body = await res.json();
  expect(body.service).toBe('polybius');
  expect(body.auth_configured).toBe(true);
  expect(JSON.stringify(body)).not.toContain('test-secret');
});

test('api without session is 401 logs:read, not empty stream', async () => {
  const res = await handler(new Request(
    'https://polybius.casuconsulto.click/api/logs/query',
    { method: 'POST', body: JSON.stringify({ filter: {} }),
      headers: { 'content-type': 'application/json' } }), ctx);
  expect(res.status).toBe(401);
  const body = await res.json();
  expect(body.error).toContain('logs:read');
});

test('shell without session redirects to unified auth', async () => {
  const res = await handler(
    new Request('https://polybius.casuconsulto.click/'), ctx);
  expect(res.status).toBe(303);
  const loc = res.headers.get('location');
  expect(loc).toContain('auth.casuconsulto.click/authorize');
  expect(loc).toContain('client_id=polybius');
  expect(decodeURIComponent(loc)).toContain('logs:read');
});
