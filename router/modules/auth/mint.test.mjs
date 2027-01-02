// mint mechanism tests (2027-01-02): clients, api tokens,
// grants via /account admin ui handlers.
import { describe, expect, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import handler from './index.js';
import { knownScopes } from './mint.js';
import { CLIENT_DEFS } from './clients.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-mint-test-'));
const ctx = {
  vars: { AUTH_RP_ID: 'auth.casuconsulto.click',
    AUTH_ORIGIN: 'https://auth.casuconsulto.click',
    AUTH_CLIENT_ESTATE_ADMIN_SECRET: 'test-estate-admin-secret',
    AUTH_MAIL_CAPTURE_FILE: path.join(dir, 'mail.jsonl') },
  dataDir: path.join(dir, 'data'),
  secretDir: path.join(dir, 'secrets'),
  env: 'prod', log: () => {},
};
const req = (p, opts = {}) => new Request(
  `https://auth.casuconsulto.click${p}`, opts);
const form = (obj, cookie) => ({
  method: 'POST',
  headers: { cookie,
    'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(obj).toString(),
});
let cookie = '';
let csrf = '';
const post = (p, obj, ck = cookie) =>
  handler(req(p, form({ csrf, ...obj }, ck)), ctx);
const account = async (ck = cookie) => {
  const r = await handler(req('/account', { headers: { cookie: ck } }), ctx);
  return { r, body: await r.text() };
};
const db = async () => {
  const { Database } = await import('bun:sqlite');
  return new Database(path.join(dir, 'data', 'auth.db'));
};

describe('mint mechanism', () => {
  test('setup admin, mint sections visible with controls', async () => {
    await handler(req('/healthz'), ctx);
    const token = fs.readFileSync(
      path.join(dir, 'secrets', 'bootstrap-token.txt'), 'utf8').trim();
    const r = await handler(req('/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token, username: 'oz',
        display: 'oz', password: 'correct horse battery' }).toString(),
    }), ctx);
    expect(r.status).toBe(303);
    cookie = r.headers.get('set-cookie').split(';')[0];
    const { body } = await account();
    csrf = body.match(/name="csrf" value="([a-f0-9]+)"/)[1];
    expect(body).toContain('clients (');
    expect(body).toContain('api tokens (0)');
    expect(body).toContain('principals + grants (');
    expect(body).toContain('mint client');
    expect(body).toContain('mint api token');
    expect(body).toContain('source=code');
  });

  test('scope chip picker: known scopes + markup', async () => {
    const d = await db();
    const known = knownScopes(d, CLIENT_DEFS);
    d.close();
    expect(known).toContain('openid');
    expect(known).toContain('profile');
    expect(known).toContain('profile:read'); // member role
    expect(known).toContain('estate:store:read'); // code client
    expect(known).toContain('harness:inference:use'); // 343 api keys
    expect(known).not.toContain('*:*'); // admin role excluded
    expect(known).not.toContain('*');
    expect(known).toEqual([...known].sort());
    const { body } = await account();
    expect(body).toContain('data-scope-picker');
    expect(body).toContain('list="known-scopes"');
    expect(body).toContain('<datalist id="known-scopes">');
    expect(body).toContain('<option value="estate:store:read">');
    expect(body).not.toContain('<option value="*:*">');
    expect(body).toContain('data-scope-value');
    expect(body).toContain('name="scopes" data-scope-value');
    // every mint surface got a picker: invite, client mint,
    // token mint, grant give (>= 4)
    expect(body.split('data-scope-picker').length - 1)
      .toBeGreaterThanOrEqual(4);
  });

  test('mint public client, authorize flow works', async () => {
    const r = await post('/account/clients/create', {
      client_id: 'thing-preview', name: 'thing preview',
      environment: 'preview', kind: 'public',
      redirect_uris: 'https://thing.preview.casuconsulto.click/auth/callback',
      scopes: 'openid profile thing:read' });
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('public pkce client, no secret');
    const verifier = 'v'.repeat(43);
    const challenge = crypto.createHash('sha256').update(verifier)
      .digest('base64url');
    const auth = await handler(req('/authorize?client_id=thing-preview'
      + '&response_type=code&scope=openid%20thing:read'
      + `&code_challenge=${challenge}&code_challenge_method=S256`
      + '&redirect_uri=' + encodeURIComponent(
        'https://thing.preview.casuconsulto.click/auth/callback'),
      { headers: { cookie } }), ctx);
    expect(auth.status).toBe(303);
    const code = new URL(auth.headers.get('location'))
      .searchParams.get('code');
    expect(code).toBeTruthy();
    const tok = await handler(req('/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ grant_type: 'authorization_code',
        code, client_id: 'thing-preview',
        redirect_uri: 'https://thing.preview.casuconsulto.click/auth/callback',
        code_verifier: verifier }).toString() }), ctx);
    expect(tok.status).toBe(200);
    const j = await tok.json();
    expect(j.scope).toContain('thing:read');
  });

  test('mint confidential client, secret shown once, update+delete ui row', async () => {
    const r = await post('/account/clients/create', {
      client_id: 'thing', name: 'thing', environment: 'prod',
      kind: 'confidential',
      redirect_uris: 'https://thing.casuconsulto.click/auth/callback',
      scopes: 'openid thing:write' });
    const body = await r.text();
    expect(body).toContain('client secret, shown once');
    const secret = body.match(/<code>([A-Za-z0-9_-]{40,})<\/code>/)[1];
    const { body: acct } = await account();
    expect(acct).not.toContain(secret);
    // code-seeded read-only
    const bad = await post('/account/clients/delete',
      { client_id: 'estate-admin' });
    expect(bad.status).toBe(400);
    const upd = await post('/account/clients/update', {
      client_id: 'thing', name: 'thing renamed', environment: 'prod',
      redirect_uris: 'https://thing.casuconsulto.click/auth/callback',
      scopes: 'openid thing:read thing:write' });
    expect(upd.status).toBe(303);
    const del = await post('/account/clients/delete',
      { client_id: 'thing' });
    expect(del.status).toBe(303);
    const d = await db();
    expect(d.prepare("select * from clients where client_id='thing'")
      .get()).toBeNull();
    const auditRows = d.prepare(
      "select detail from audit where kind='client'").all();
    expect(JSON.stringify(auditRows)).not.toContain(secret);
    d.close();
  });

  test('mint api token, userinfo+introspect validate, revoke kills', async () => {
    const r = await post('/account/tokens/create', {
      name: 'progress reporter', label: 'vm reporter',
      scopes: 'progress:report', days: '' });
    const body = await r.text();
    expect(body).toContain('token, shown once');
    expect(body).toContain('expires:\nnever');
    const token = body.match(/<code>([A-Za-z0-9_-]{40,})<\/code>/)[1];
    const ui = await handler(req('/userinfo',
      { headers: { authorization: `Bearer ${token}` } }), ctx);
    expect(ui.status).toBe(200);
    const uj = await ui.json();
    expect(uj.scope).toBe('progress:report');
    expect(uj.name).toBe('progress reporter');
    // introspect as a confidential resource client
    const intro = await handler(req('/introspect', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token,
        client_id: 'estate-admin',
        client_secret: 'test-estate-admin-secret' }).toString() }), ctx);
    const ij = await intro.json();
    expect(ij.active).toBe(true);
    expect(ij.scope).toBe('progress:report');
    // reuse principal by name, 90-day expiry
    const r2 = await post('/account/tokens/create', {
      name: 'progress reporter', label: 'second',
      scopes: 'progress:read', days: '90' });
    expect(r2.status).toBe(200);
    const d = await db();
    const principals = d.prepare(
      "select * from principals where kind='service'").all();
    expect(principals.length).toBe(1);
    const hash = crypto.createHash('sha256').update(token)
      .digest('hex');
    d.close();
    const rev = await post('/account/tokens/revoke',
      { token_hash: hash });
    expect(rev.status).toBe(303);
    const ui2 = await handler(req('/userinfo',
      { headers: { authorization: `Bearer ${token}` } }), ctx);
    expect(ui2.status).toBe(401);
  });

  test('*:* refused for tokens, clients, grants', async () => {
    for (const [p, obj] of [
      ['/account/tokens/create',
        { name: 'x', scopes: '*:*', days: '' }],
      ['/account/clients/create',
        { client_id: 'wild', name: 'wild', environment: 'prod',
          kind: 'public',
          redirect_uris: 'https://wild.casuconsulto.click/cb',
          scopes: '*:*' }],
    ]) {
      const r = await post(p, obj);
      expect(r.status).toBe(400);
      expect(await r.text()).toContain('wildcard scope refused');
    }
    const d = await db();
    const oz = d.prepare(
      "select id from principals where username='oz'").get();
    d.close();
    const r = await post('/account/grants/give',
      { principal_id: oz.id, scopes: '*:*' });
    expect(r.status).toBe(400);
  });

  test('grant give/revoke changes authorize scope for member', async () => {
    // invite a member, accept, log in
    const inv = await post('/account/invites',
      { role: 'member', scopes: '' });
    const invBody = await inv.text();
    const invToken = invBody.match(/invite\?token=([A-Za-z0-9_-]+)/)[1];
    const acc = await handler(req('/invite/accept', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: invToken, username: 'joe',
        display: 'joe', password: 'joe password ok' }).toString() }), ctx);
    expect(acc.status).toBe(303);
    const joeCookie = acc.headers.get('set-cookie').split(';')[0];
    const challenge = crypto.createHash('sha256')
      .update('w'.repeat(43)).digest('base64url');
    const authorize = () => handler(req(
      '/authorize?client_id=thing-preview&response_type=code'
      + '&scope=openid%20thing:read'
      + `&code_challenge=${challenge}&code_challenge_method=S256`
      + '&redirect_uri=' + encodeURIComponent(
        'https://thing.preview.casuconsulto.click/auth/callback'),
      { headers: { cookie: joeCookie } }), ctx);
    // no grant: access_denied redirect
    let r = await authorize();
    expect(new URL(r.headers.get('location')).searchParams
      .get('error')).toBe('access_denied');
    // non-admin mint refused + controls hidden
    const { body: joeAcct } = await account(joeCookie);
    expect(joeAcct).not.toContain('mint client');
    const joeCsrf = joeAcct.match(/name="csrf" value="([a-f0-9]+)"/)[1];
    const refused = await handler(req('/account/tokens/create',
      form({ csrf: joeCsrf, name: 'evil', scopes: 'thing:read',
        days: '' }, joeCookie)), ctx);
    expect(refused.status).toBe(403);
    // give grant, authorize succeeds
    const d = await db();
    const joe = d.prepare(
      "select id from principals where username='joe'").get();
    d.close();
    const give = await post('/account/grants/give',
      { principal_id: joe.id, scopes: 'thing:read' });
    expect(give.status).toBe(303);
    r = await authorize();
    expect(new URL(r.headers.get('location')).searchParams
      .get('code')).toBeTruthy();
    // revoke grant, denied again
    const d2 = await db();
    const grant = d2.prepare(
      "select id from grants where principal_id=? and scope='thing:read'")
      .get(joe.id);
    d2.close();
    const rev = await post('/account/grants/revoke',
      { grant_id: grant.id });
    expect(rev.status).toBe(303);
    r = await authorize();
    expect(new URL(r.headers.get('location')).searchParams
      .get('error')).toBe('access_denied');
  });

  test('stale step-up: controls hidden, mutations refused', async () => {
    const d = await db();
    d.prepare('update sessions set created_at = created_at - 3600, '
      + 'stepup_until = 0').run();
    d.close();
    const { body } = await account();
    expect(body).toContain('clients (');
    expect(body).not.toContain('mint client');
    expect(body).not.toContain('mint api token');
    expect(body).not.toContain('give scopes');
    const r = await post('/account/tokens/create',
      { name: 'stale', scopes: 'thing:read', days: '' });
    expect(r.status).toBe(403);
  });
});
