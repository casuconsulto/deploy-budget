// infra admin/datastore not-found regression: one canonical
// host (api face mount) owns callback + pending/session
// cookies; chrome links preserve mount + property.
import { test, expect } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { chrome, estateOidc, guard, mountUrl }
  from './modules/_shared/admin.js';
import { CLIENT_DEFS } from './modules/auth/clients.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admin-mount-'));
const ctx = { vars: { AUTH_CLIENT_ESTATE_ADMIN_SECRET: 'test-secret' },
  dataDir: dir, log: () => {} };

test('callback uris live on the mount host, client allowlist matches', () => {
  expect(estateOidc(ctx, 'admin').redirectUri)
    .toBe('https://api.casuconsulto.click/host-router/admin/auth/callback');
  expect(estateOidc(ctx, 'store').redirectUri)
    .toBe('https://api.casuconsulto.click/host-router/admin/store/auth/callback');
  const def = CLIENT_DEFS.find((c) => c.client_id === 'estate-admin');
  expect(def.redirect_uris).toEqual([
    estateOidc(ctx, 'admin').redirectUri,
    estateOidc(ctx, 'store').redirectUri]);
});

test('chrome links preserve mount and property', () => {
  const html = chrome('paste', 'store', '<p>x</p>');
  expect(html).toContain('href="/host-router/admin?property=paste"');
  expect(html).toContain('href="/host-router/admin/store?property=paste"');
  expect(mountUrl('store', 'paste', { table: 't' }))
    .toBe('/host-router/admin/store?property=paste&table=t');
});

test('unauthenticated guard begins login returning to mount+property', async () => {
  const req = new Request(
    'https://api.casuconsulto.click/store/admin/store?property=paste');
  const g = await guard(req, ctx, 'store',
    'estate:store:read', 'estate:store:write');
  expect(g.response.status).toBe(303);
  const loc = new URL(g.response.headers.get('location'));
  expect(loc.searchParams.get('redirect_uri'))
    .toBe('https://api.casuconsulto.click/host-router/admin/store/auth/callback');
  // pending cookie is minted on the same host the callback lands on
  expect(g.response.headers.get('set-cookie'))
    .toContain('__Host-estate_admin_session_pending=');
});

test('property-local /admin redirects to canonical mount preserving property', async () => {
  const { createRouter } = await import('./host-router-bun.mjs');
  const stub = { canServe: () => true,
    moduleForHost: (h) => h === 'paste.casuconsulto.click' ? 'paste' : null,
    evictIdle: () => {}, inFlight: () => 0,
    dispatch: async () => new Response('mounted') };
  const server = createRouter({ tenants: [], preview_labels: {},
    host_tenants: [], lazy_routes: [] }, 0, stub);
  try {
    const r = await fetch(`http://127.0.0.1:${server.port}/admin/store`,
      { redirect: 'manual',
        headers: { host: 'paste.casuconsulto.click' } });
    expect(r.status).toBe(303);
    expect(r.headers.get('location')).toBe(
      'https://api.casuconsulto.click/host-router/admin/store?property=paste');
  } finally { server.stop(true); }
});
