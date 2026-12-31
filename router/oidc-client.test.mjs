// unified-auth slice 2: shared oidc client against the real
// IdP handler in-process, synthetic principals only.
import { test, expect, beforeAll } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import authHandler from './modules/auth/index.js';
import { beginLogin, csrfOk, handleCallback, liveSession,
  oidcConfig, requireScope } from './modules/_shared/oidc.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'oidc-client-'));
const authCtx = {
  vars: { AUTH_RP_ID: 'auth.casuconsulto.click',
    AUTH_ORIGIN: 'https://auth.casuconsulto.click',
    AUTH_CLIENT_ESTATE_ADMIN_SECRET: 'test-estate-secret' },
  dataDir: path.join(dir, 'auth-data'),
  secretDir: path.join(dir, 'auth-secrets'),
  env: 'prod', log: () => {},
};
let idpDown = false;
const fetchImpl = async (url, opts = {}) => {
  if (idpDown) throw new Error('idp down');
  return authHandler(new Request(url, opts), authCtx);
};
const ctx = { vars: { AUTH_CLIENT_ESTATE_ADMIN_SECRET:
    'test-estate-secret', __fetchImpl: fetchImpl },
  dataDir: path.join(dir, 'admin-data'), log: () => {} };
const cfg = () => oidcConfig(ctx, {
  clientId: 'estate-admin',
  secretVar: 'AUTH_CLIENT_ESTATE_ADMIN_SECRET',
  redirectUri:
    'https://api.casuconsulto.click/host-router/admin/auth/callback',
  scopes: ['estate:admin:read', 'estate:admin:write'],
  cookie: '__Host-estate_admin_session',
});
const form = (obj) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(obj).toString(),
});
let idpCookie = '';
let sessionCookie = '';
let csrf = '';

beforeAll(async () => {
  // bootstrap admin (synthetic oz) + invite member read-only
  await authHandler(new Request(
    'https://auth.casuconsulto.click/healthz'), authCtx);
  const token = fs.readFileSync(path.join(dir, 'auth-secrets',
    'bootstrap-token.txt'), 'utf8').trim();
  let r = await authHandler(new Request(
    'https://auth.casuconsulto.click/setup',
    form({ token, username: 'oz', password: 'correct horse battery' })),
    authCtx);
  idpCookie = r.headers.get('set-cookie').split(';')[0];
});

async function loginThrough(returnTo = '/admin') {
  const c = cfg();
  const begin = beginLogin(c, { returnTo });
  expect(begin.status).toBe(303);
  const pending = begin.headers.get('set-cookie').split(';')[0];
  const authorizeUrl = begin.headers.get('location');
  expect(authorizeUrl).toContain('/authorize?');
  const r = await authHandler(new Request(authorizeUrl,
    { headers: { cookie: idpCookie } }), authCtx);
  expect(r.status).toBe(303);
  const callback = r.headers.get('location');
  expect(callback).toContain('/admin/auth/callback?code=');
  const done = await handleCallback(new Request(callback,
    { headers: { cookie: pending } }), ctx, c);
  expect(done.status).toBe(303);
  expect(done.headers.get('location')).toBe(returnTo);
  const cookies = done.headers.getSetCookie
    ? done.headers.getSetCookie() : [done.headers.get('set-cookie')];
  sessionCookie = cookies[0].split(';')[0];
  return done;
}

test('code flow mints property session with scopes + csrf', async () => {
  await loginThrough();
  const req = new Request('https://api.casuconsulto.click/host-router/admin',
    { headers: { cookie: sessionCookie } });
  const session = await liveSession(req, ctx, cfg());
  expect(session.username).toBe('oz');
  expect(requireScope(session, 'estate:admin:write')).toBe(true);
  csrf = session.csrf;
  expect(csrfOk(req, session, { csrf })).toBe(true);
  expect(csrfOk(req, session, { csrf: 'nope' })).toBe(false);
});

test('state mismatch refused', async () => {
  const c = cfg();
  const begin = beginLogin(c, { returnTo: '/admin' });
  const pending = begin.headers.get('set-cookie').split(';')[0];
  const r = await handleCallback(new Request(
    'https://api.casuconsulto.click/host-router/admin/auth/callback'
    + '?code=x&state=wrong', { headers: { cookie: pending } }),
    ctx, c);
  expect(r.status).toBe(400);
});

test('idp down: existing session stands, new login fails closed',
  async () => {
    // age the introspection cache so liveSession re-checks
    const file = path.join(dir, 'admin-data', 'oidc-sessions.json');
    const sessions = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const s of Object.values(sessions)) s.introspected_at = 0;
    fs.writeFileSync(file, JSON.stringify(sessions));
    idpDown = true;
    const req = new Request('https://api.casuconsulto.click/host-router/admin',
      { headers: { cookie: sessionCookie } });
    expect(await liveSession(req, ctx, cfg())).not.toBeNull();
    const c = cfg();
    const begin = beginLogin(c, { returnTo: '/admin' });
    const pending = begin.headers.get('set-cookie').split(';')[0];
    const r = await handleCallback(new Request(
      'https://api.casuconsulto.click/host-router/admin/auth/callback'
      + `?code=x&state=${new URL(begin.headers.get('location'))
        .searchParams.get('state')}`,
      { headers: { cookie: pending } }), ctx, c);
    expect(r.status).toBe(503);
    idpDown = false;
  });

test('expired property session: no session, silent re-authorize',
  async () => {
    const file = path.join(dir, 'admin-data', 'oidc-sessions.json');
    const sessions = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const s of Object.values(sessions)) s.expires_at = 1;
    fs.writeFileSync(file, JSON.stringify(sessions));
    const req = new Request('https://api.casuconsulto.click/host-router/admin',
      { headers: { cookie: sessionCookie } });
    expect(await liveSession(req, ctx, cfg())).toBeNull();
    // IdP session still live -> authorize redirects straight back
    await loginThrough('/admin?property=paste');
  });

test('read-only member cannot write scope', async () => {
  // invite member with read scope only, log in as them
  const acct = await authHandler(new Request(
    'https://auth.casuconsulto.click/account',
    { headers: { cookie: idpCookie } }), authCtx);
  const acctCsrf = (await acct.text())
    .match(/name="csrf" value="([a-f0-9]+)"/)[1];
  let r = await authHandler(new Request(
    'https://auth.casuconsulto.click/account/invites',
    { ...form({ csrf: acctCsrf, role: 'member',
        scopes: 'estate:admin:read' }),
      headers: { cookie: idpCookie,
        'content-type': 'application/x-www-form-urlencoded' } }),
    authCtx);
  const inviteToken = (await r.text())
    .match(/invite\?token=([A-Za-z0-9_-]+)/)[1];
  r = await authHandler(new Request(
    'https://auth.casuconsulto.click/invite/accept',
    form({ token: inviteToken, username: 'reader',
      password: 'reader good password' })), authCtx);
  const readerCookie = r.headers.get('set-cookie').split(';')[0];
  const saved = idpCookie;
  idpCookie = readerCookie;
  // authorize asks read+write; member holds read only ->
  // code issued narrowed, property session cannot write
  await loginThrough();
  const req = new Request('https://api.casuconsulto.click/host-router/admin',
    { headers: { cookie: sessionCookie } });
  const session = await liveSession(req, ctx, cfg());
  expect(session.username).toBe('reader');
  expect(requireScope(session, 'estate:admin:read')).toBe(true);
  expect(requireScope(session, 'estate:admin:write')).toBe(false);
  idpCookie = saved;
});
