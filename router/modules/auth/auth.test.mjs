// unified auth slice 1 tests: synthetic authenticator +
// oidc-lite protocol refusals. run: bun test router/modules/auth/
import { describe, expect, test, beforeAll } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import handler from './index.js';
import { scopeAllowed } from './store.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-test-'));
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
const form = (obj) => ({
  method: 'POST',
  headers: { 'content-type': 'application/x-www-form-urlencoded' },
  body: new URLSearchParams(obj).toString(),
});
let cookie = '';
let csrf = '';

// minimal cbor encoder for attestation (maps with int/text keys)
function cbor(v) {
  if (typeof v === 'number') {
    if (v >= 0) return head(0, v);
    return head(1, -1 - v);
  }
  if (typeof v === 'string') {
    const b = Buffer.from(v);
    return Buffer.concat([head(3, b.length), b]);
  }
  if (Buffer.isBuffer(v)) return Buffer.concat([head(2, v.length), v]);
  if (v instanceof Map) {
    const parts = [head(5, v.size)];
    for (const [k, val] of v) parts.push(cbor(k), cbor(val));
    return Buffer.concat(parts);
  }
  throw new Error('cbor type');
}
function head(major, n) {
  if (n < 24) return Buffer.from([(major << 5) | n]);
  if (n < 256) return Buffer.from([(major << 5) | 24, n]);
  return Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
}

const authnr = crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
const credId = crypto.randomBytes(16);
let signCount = 0;
function authData(withAttested) {
  const rpHash = crypto.createHash('sha256')
    .update('auth.casuconsulto.click').digest();
  const flags = Buffer.from([0x01 | 0x04 | (withAttested ? 0x40 : 0)]);
  const count = Buffer.alloc(4);
  count.writeUInt32BE(signCount);
  const parts = [rpHash, flags, count];
  if (withAttested) {
    const jwk = authnr.publicKey.export({ format: 'jwk' });
    const cose = cbor(new Map([[1, 2], [3, -7], [-1, 1],
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')]]));
    const len = Buffer.alloc(2);
    len.writeUInt16BE(credId.length);
    parts.push(Buffer.alloc(16), len, credId, cose);
  }
  return Buffer.concat(parts);
}
const clientData = (type, challenge, origin =
  'https://auth.casuconsulto.click') => Buffer.from(JSON.stringify(
  { type, challenge, origin, crossOrigin: false }));

describe('unified auth slice 1', () => {
  test('healthz + discovery + jwks, setup open', async () => {
    const h = await (await handler(req('/healthz'), ctx)).json();
    expect(h.ok).toBe(true);
    expect(h.setup_open).toBe(true);
    expect(h.signup_mode).toBe('invite');
    const d = await (await handler(
      req('/.well-known/openid-configuration'), ctx)).json();
    expect(d.issuer).toBe('https://auth.casuconsulto.click');
    expect(d.code_challenge_methods_supported).toEqual(['S256']);
    const j = await (await handler(req('/jwks.json'), ctx)).json();
    expect(j.keys[0].alg).toBe('ES256');
  });
  test('setup without token refused; with token creates admin', async () => {
    let r = await handler(req('/setup?token=wrong'), ctx);
    expect(r.status).toBe(403);
    const token = fs.readFileSync(
      path.join(dir, 'secrets', 'bootstrap-token.txt'), 'utf8').trim();
    r = await handler(req('/setup', form({ token, username: 'oz',
      display: 'oz', password: 'correct horse battery' })), ctx);
    expect(r.status).toBe(303);
    cookie = r.headers.get('set-cookie').split(';')[0];
    expect(fs.existsSync(
      path.join(dir, 'secrets', 'bootstrap-token.txt'))).toBe(false);
    r = await handler(req('/setup?token=' + token), ctx);
    expect(r.status).toBe(410);
  });
  test('account page, csrf required on mutations', async () => {
    const r = await handler(req('/account',
      { headers: { cookie } }), ctx);
    expect(r.status).toBe(200);
    const body = await r.text();
    expect(body).toContain('sessions (');
    csrf = body.match(/name="csrf" value="([a-f0-9]+)"/)[1];
    const bad = await handler(req('/account/sessions/revoke-all',
      { ...form({ csrf: 'nope' }), headers: { cookie,
        'content-type': 'application/x-www-form-urlencoded' } }), ctx);
    expect(bad.status).toBe(403);
  });
  test('step-up gate: fresh login satisfies, stale needs confirm', async () => {
    // just logged in: ceremony inside window, no re-ask
    let r = await handler(req('/account', { headers: { cookie } }), ctx);
    expect(await r.text()).toContain('pair device');
    // age the session past the window: gated again
    const { Database } = await import('bun:sqlite');
    const db = new Database(path.join(dir, 'data', 'auth.db'));
    db.prepare('update sessions set created_at = created_at - 3600')
      .run();
    db.close();
    r = await handler(req('/api/passkey/register/options',
      { method: 'POST', headers: { cookie,
        'content-type': 'application/json' }, body: '{}' }), ctx);
    expect(r.status).toBe(403);
    r = await handler(req('/account/stepup',
      { ...form({ csrf, password: 'correct horse battery' }),
        headers: { cookie,
          'content-type': 'application/x-www-form-urlencoded' } }), ctx);
    expect(r.status).toBe(303);
  });
  test('synthetic authenticator register -> login', async () => {
    let r = await handler(req('/api/passkey/register/options',
      { method: 'POST', headers: { cookie,
        'content-type': 'application/json' }, body: '{}' }), ctx);
    expect(r.status).toBe(200);
    const { options } = await r.json();
    expect(options.rp).toEqual({ id: 'auth.casuconsulto.click',
      name: 'auth.casuconsulto.click' });
    expect(options.authenticatorSelection.residentKey).toBe('required');
    const att = cbor(new Map([['fmt', 'none'],
      ['attStmt', new Map()], ['authData', authData(true)]]));
    const credential = { id: credId.toString('base64url'),
      rawId: credId.toString('base64url'), type: 'public-key',
      response: {
        clientDataJSON: clientData('webauthn.create',
          options.challenge).toString('base64url'),
        attestationObject: att.toString('base64url'),
        transports: ['internal'] } };
    r = await handler(req('/api/passkey/register/finish',
      { method: 'POST', headers: { cookie,
        'content-type': 'application/json' },
        body: JSON.stringify({ credential }) }), ctx);
    expect(r.status).toBe(200);
    // login ceremony
    signCount = 1;
    r = await handler(req('/api/passkey/login/options',
      { method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{}' }), ctx);
    const loginOpts = (await r.json()).options;
    const ad = authData(false);
    const cd = clientData('webauthn.get', loginOpts.challenge);
    const sig = crypto.sign('sha256', Buffer.concat([ad,
      crypto.createHash('sha256').update(cd).digest()]),
      { key: authnr.privateKey, dsaEncoding: 'der' });
    const assertion = { id: credId.toString('base64url'),
      rawId: credId.toString('base64url'), type: 'public-key',
      response: { clientDataJSON: cd.toString('base64url'),
        authenticatorData: ad.toString('base64url'),
        signature: sig.toString('base64url') } };
    r = await handler(req('/api/passkey/login/finish',
      { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credential: assertion }) }), ctx);
    expect(r.status).toBe(200);
    cookie = r.headers.get('set-cookie').split(';')[0];
    // counter regression refused (same count again)
    r = await handler(req('/api/passkey/login/options',
      { method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{}' }), ctx);
    const o2 = (await r.json()).options;
    const cd2 = clientData('webauthn.get', o2.challenge);
    const sig2 = crypto.sign('sha256', Buffer.concat([ad,
      crypto.createHash('sha256').update(cd2).digest()]),
      { key: authnr.privateKey, dsaEncoding: 'der' });
    r = await handler(req('/api/passkey/login/finish',
      { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credential: { ...assertion,
          response: { ...assertion.response,
            clientDataJSON: cd2.toString('base64url'),
            signature: sig2.toString('base64url') } } }) }), ctx);
    expect(r.status).toBe(400);
    // wrong origin refused
    signCount = 2;
    r = await handler(req('/api/passkey/login/options',
      { method: 'POST', headers: { 'content-type': 'application/json' },
        body: '{}' }), ctx);
    const o3 = (await r.json()).options;
    const ad3 = authData(false);
    const cd3 = clientData('webauthn.get', o3.challenge,
      'https://evil.example');
    const sig3 = crypto.sign('sha256', Buffer.concat([ad3,
      crypto.createHash('sha256').update(cd3).digest()]),
      { key: authnr.privateKey, dsaEncoding: 'der' });
    r = await handler(req('/api/passkey/login/finish',
      { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ credential: { ...assertion,
          response: { clientDataJSON: cd3.toString('base64url'),
            authenticatorData: ad3.toString('base64url'),
            signature: sig3.toString('base64url') } } }) }), ctx);
    expect(r.status).toBe(400);
  });
  test('password login, fixation, rate limit', async () => {
    const oldCookie = cookie;
    let r = await handler(req('/login', { ...form({ username: 'oz',
      password: 'correct horse battery', next: '/account' }),
      headers: { cookie: oldCookie,
        'content-type': 'application/x-www-form-urlencoded' } }), ctx);
    expect(r.status).toBe(303);
    const newCookie = r.headers.get('set-cookie').split(';')[0];
    expect(newCookie).not.toBe(oldCookie);
    r = await handler(req('/account', { headers: { cookie: oldCookie } }),
      ctx);
    expect(r.status).toBe(303); // old session revoked
    cookie = newCookie;
    for (let i = 0; i < 5; i++)
      await handler(req('/login', form({ username: 'oz',
        password: 'wrong-password' })), ctx);
    r = await handler(req('/login', form({ username: 'oz',
      password: 'correct horse battery' })), ctx);
    expect(r.status).toBe(429);
  });
  test('oidc code+pkce flow, replay, redirect tricks, scope', async () => {
    const verifier = 'test-verifier-' + 'x'.repeat(40);
    const challenge = crypto.createHash('sha256').update(verifier)
      .digest('base64url');
    const base = '/authorize?client_id=auth-test-client'
      + '&response_type=code&scope=openid%20profile%20estate:store:read'
      + `&code_challenge=${challenge}&code_challenge_method=S256`
      + '&state=st1&nonce=n1&redirect_uri=';
    // redirect uri tricks refused (exact allowlist)
    for (const bad of ['https://auth.casuconsulto.click/test/callback/',
      'https://auth.casuconsulto.click.evil.example/test/callback',
      'https://auth.casuconsulto.click/test/callback?x=1'])
      expect((await handler(req(base + encodeURIComponent(bad),
        { headers: { cookie } }), ctx)).status).toBe(400);
    // undeclared scope refused via redirect error
    let r = await handler(req(base.replace('estate:store:read',
      'estate:admin') + encodeURIComponent(
      'https://auth.casuconsulto.click/test/callback'),
      { headers: { cookie } }), ctx);
    expect(r.headers.get('location')).toContain('error=invalid_scope');
    // happy path silent authorize
    r = await handler(req(base + encodeURIComponent(
      'https://auth.casuconsulto.click/test/callback'),
      { headers: { cookie } }), ctx);
    expect(r.status).toBe(303);
    const loc = new URL(r.headers.get('location'));
    expect(loc.searchParams.get('state')).toBe('st1');
    const code = loc.searchParams.get('code');
    // pkce mismatch burns code
    r = await handler(req('/token', form({
      grant_type: 'authorization_code', code,
      client_id: 'auth-test-client',
      redirect_uri: 'https://auth.casuconsulto.click/test/callback',
      code_verifier: 'wrong-verifier-' + 'y'.repeat(40) })), ctx);
    expect(r.status).toBe(400);
    r = await handler(req('/token', form({
      grant_type: 'authorization_code', code,
      client_id: 'auth-test-client',
      redirect_uri: 'https://auth.casuconsulto.click/test/callback',
      code_verifier: verifier })), ctx);
    expect(r.status).toBe(400); // replay after burn
    // fresh code, correct exchange
    r = await handler(req(base + encodeURIComponent(
      'https://auth.casuconsulto.click/test/callback'),
      { headers: { cookie } }), ctx);
    const code2 = new URL(r.headers.get('location'))
      .searchParams.get('code');
    r = await handler(req('/token', form({
      grant_type: 'authorization_code', code: code2,
      client_id: 'auth-test-client',
      redirect_uri: 'https://auth.casuconsulto.click/test/callback',
      code_verifier: verifier })), ctx);
    expect(r.status).toBe(200);
    const tok = await r.json();
    expect(tok.id_token.split('.')).toHaveLength(3);
    const claims = JSON.parse(Buffer.from(
      tok.id_token.split('.')[1], 'base64url').toString());
    expect(claims.nonce).toBe('n1');
    expect(claims.preferred_username).toBe('oz');
    // userinfo + introspect + revoke
    r = await handler(req('/userinfo', { headers: {
      authorization: `Bearer ${tok.access_token}` } }), ctx);
    expect((await r.json()).preferred_username).toBe('oz');
    // introspect/revoke need confidential-client auth now;
    // token-as-bearer and public test client both refused
    r = await handler(req('/introspect',
      form({ token: tok.access_token })), ctx);
    expect(r.status).toBe(401);
    r = await handler(req('/revoke',
      form({ token: tok.access_token })), ctx);
    expect(r.status).toBe(401);
  });
  test('confidential client: secret required at token/introspect/revoke', async () => {
    const verifier = 'admin-verifier-' + 'a'.repeat(40);
    const challenge = crypto.createHash('sha256').update(verifier)
      .digest('base64url');
    const redirect = 'https://api.casuconsulto.click/host-router/admin/auth/callback';
    const authorize = async () => {
      const r = await handler(req('/authorize?client_id=estate-admin'
        + '&response_type=code&scope=openid%20estate:admin:read'
        + `&code_challenge=${challenge}&code_challenge_method=S256`
        + '&state=s&nonce=n&redirect_uri='
        + encodeURIComponent(redirect), { headers: { cookie } }), ctx);
      expect(r.status).toBe(303);
      return new URL(r.headers.get('location')).searchParams.get('code');
    };
    // wrong secret refused at token
    let r = await handler(req('/token', form({
      grant_type: 'authorization_code', code: await authorize(),
      client_id: 'estate-admin', client_secret: 'wrong',
      redirect_uri: redirect, code_verifier: verifier })), ctx);
    expect(r.status).toBe(401);
    // correct secret exchanges
    r = await handler(req('/token', form({
      grant_type: 'authorization_code', code: await authorize(),
      client_id: 'estate-admin',
      client_secret: 'test-estate-admin-secret',
      redirect_uri: redirect, code_verifier: verifier })), ctx);
    expect(r.status).toBe(200);
    const tok = await r.json();
    // introspect with client auth, then revoke, then inactive
    const clientForm = { token: tok.access_token,
      client_id: 'estate-admin',
      client_secret: 'test-estate-admin-secret' };
    r = await handler(req('/introspect', form(clientForm)), ctx);
    expect((await r.json()).active).toBe(true);
    r = await handler(req('/revoke', form(clientForm)), ctx);
    expect(r.status).toBe(200);
    r = await handler(req('/introspect', form(clientForm)), ctx);
    expect((await r.json()).active).toBe(false);
  });
  test('device token introspects cross-client, oauth stays bound', async () => {
    // regression 2027-01-01: device access tokens carry
    // client_id casu-deck; tunes/hardchats introspect as
    // themselves and got active:false, so a paired deck's
    // daemon poll 401d forever ("token expired").
    const { Database } = await import('bun:sqlite');
    const db = new Database(path.join(dir, 'data', 'auth.db'));
    const now = Math.floor(Date.now() / 1000);
    const seed = (token, clientId) => db.prepare(
      `insert into access_tokens (token_hash, principal_id,
       client_id, scope, created_at, expires_at)
       values (?,?,?,?,?,?)`).run(
      crypto.createHash('sha256').update(token).digest('hex'),
      'pr-device-test', clientId,
      'tunes:command:send', now, now + 900);
    seed('device-token-test', 'casu-deck');
    seed('other-client-token-test', 'some-other-client');
    db.close();
    const asAdmin = (token) => handler(req('/introspect', form({
      token, client_id: 'estate-admin',
      client_secret: 'test-estate-admin-secret' })), ctx);
    let r = await asAdmin('device-token-test');
    const body = await r.json();
    expect(body.active).toBe(true);
    expect(body.scope).toBe('tunes:command:send');
    r = await asAdmin('other-client-token-test');
    expect((await r.json()).active).toBe(false);
  });
  test('scope matrix', () => {
    expect(scopeAllowed(['*:*'], 'estate:store:write')).toBe(true);
    expect(scopeAllowed(['profile:read'], 'estate:store:read'))
      .toBe(false);
    expect(scopeAllowed(['estate:*:read'], 'estate:store:read'))
      .toBe(true);
    expect(scopeAllowed(['estate:store:read'], 'estate:store:write'))
      .toBe(false);
  });
  test('invite flow creates member account', async () => {
    const acct = await handler(req('/account',
      { headers: { cookie } }), ctx);
    csrf = (await acct.text())
      .match(/name="csrf" value="([a-f0-9]+)"/)[1];
    let r = await handler(req('/account/invites',
      { ...form({ csrf, role: 'member', scopes: 'estate:store:read' }),
        headers: { cookie,
          'content-type': 'application/x-www-form-urlencoded' } }), ctx);
    expect(r.status).toBe(200);
    const inviteToken = (await r.text())
      .match(/invite\?token=([A-Za-z0-9_-]+)/)[1];
    r = await handler(req('/invite/accept', form({
      token: inviteToken, username: 'friend',
      password: 'another good password' })), ctx);
    expect(r.status).toBe(303);
    // invite reuse refused
    r = await handler(req('/invite/accept', form({
      token: inviteToken, username: 'friend2',
      password: 'another good password' })), ctx);
    expect(r.status).toBe(403);
  });
  test('expired code refused', async () => {
    const verifier = 'exp-verifier-' + 'z'.repeat(40);
    const challenge = crypto.createHash('sha256').update(verifier)
      .digest('base64url');
    const r0 = await handler(req('/authorize?client_id=auth-test-client'
      + '&response_type=code&scope=openid'
      + `&code_challenge=${challenge}&code_challenge_method=S256`
      + '&redirect_uri=' + encodeURIComponent(
        'https://auth.casuconsulto.click/test/callback'),
      { headers: { cookie } }), ctx);
    const code = new URL(r0.headers.get('location'))
      .searchParams.get('code');
    const { Database } = await import('bun:sqlite');
    const db = new Database(path.join(dir, 'data', 'auth.db'));
    db.prepare('update auth_codes set expires_at = 1').run();
    db.close();
    const r = await handler(req('/token', form({
      grant_type: 'authorization_code', code,
      client_id: 'auth-test-client',
      redirect_uri: 'https://auth.casuconsulto.click/test/callback',
      code_verifier: verifier })), ctx);
    expect(r.status).toBe(400);
  });
  test('password recovery: email verify, reset, admin, network', async () => {
    const mailLines = () => fs.existsSync(path.join(dir, 'mail.jsonl'))
      ? fs.readFileSync(path.join(dir, 'mail.jsonl'), 'utf8')
        .trim().split('\n').filter(Boolean).map((l) => JSON.parse(l))
      : [];
    const acct = await handler(req('/account',
      { headers: { cookie } }), ctx);
    csrf = (await acct.text())
      .match(/name="csrf" value="([a-f0-9]+)"/)[1];
    // set email -> verification mail captured -> verify
    let r = await handler(req('/account/email',
      { ...form({ csrf, email: 'oz@example.com' }),
        headers: { cookie,
          'content-type': 'application/x-www-form-urlencoded' } }), ctx);
    expect(r.status).toBe(200);
    const verifyLink = mailLines().at(-1).text
      .match(/verify-email\?token=([A-Za-z0-9_-]+)/)[1];
    r = await handler(req(`/verify-email?token=${verifyLink}`), ctx);
    expect(r.status).toBe(200);
    // forgot -> reset mail -> consume -> sessions revoked
    r = await handler(req('/forgot', form({ username: 'oz' })), ctx);
    expect(r.status).toBe(200);
    const resetToken = mailLines().at(-1).text
      .match(/reset\?token=([A-Za-z0-9_-]+)/)[1];
    r = await handler(req('/reset', form({ token: resetToken,
      password: 'brand new password' })), ctx);
    expect(r.status).toBe(303);
    r = await handler(req('/account', { headers: { cookie } }), ctx);
    expect(r.status).toBe(303); // session revoked on reset
    // reset token single use
    r = await handler(req('/reset', form({ token: resetToken,
      password: 'another password ok' })), ctx);
    expect(r.status).toBe(403);
    // login with new password
    r = await handler(req('/login', form({ username: 'oz',
      password: 'brand new password', next: '/account' })), ctx);
    expect(r.status).toBe(303);
    cookie = r.headers.get('set-cookie').split(';')[0];
    // network request -> pending -> admin approve needs step-up
    r = await handler(req('/forgot/request', form({
      username: 'friend', channel: 'muse-network',
      note: 'joe on muse network' })), ctx);
    expect(r.status).toBe(200);
    // stale session: gated controls hidden until step-up
    const { Database: Db3 } = await import('bun:sqlite');
    const db3 = new Db3(path.join(dir, 'data', 'auth.db'));
    db3.prepare('update sessions set created_at = created_at - 3600, '
      + 'stepup_until = 0').run();
    db3.close();
    const acct2 = await handler(req('/account',
      { headers: { cookie } }), ctx);
    const body2 = await acct2.text();
    expect(body2).toContain('joe on muse network');
    // unusable controls are not offered before step-up
    expect(body2).not.toContain('reset-requests/decide');
    expect(body2).not.toContain('pair device');
    csrf = body2.match(/name="csrf" value="([a-f0-9]+)"/)[1];
    const { Database: Db2 } = await import('bun:sqlite');
    const db2 = new Db2(path.join(dir, 'data', 'auth.db'));
    const reqId = db2.prepare(
      "select id from reset_requests where status = 'pending'")
      .get().id;
    db2.close();
    r = await handler(req('/account/reset-requests/decide',
      { ...form({ csrf, id: reqId, decision: 'approve' }),
        headers: { cookie,
          'content-type': 'application/x-www-form-urlencoded' } }), ctx);
    expect(r.status).toBe(403); // step-up required
    r = await handler(req('/account/stepup',
      { ...form({ csrf, password: 'brand new password' }),
        headers: { cookie,
          'content-type': 'application/x-www-form-urlencoded' } }), ctx);
    expect(r.status).toBe(303);
    r = await handler(req('/account/reset-requests/decide',
      { ...form({ csrf, id: reqId, decision: 'approve' }),
        headers: { cookie,
          'content-type': 'application/x-www-form-urlencoded' } }), ctx);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('/reset?token=');
    // admin reset direct
    r = await handler(req('/account/admin-reset',
      { ...form({ csrf, username: 'friend' }),
        headers: { cookie,
          'content-type': 'application/x-www-form-urlencoded' } }), ctx);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain('/reset?token=');
  });
  test('fail closed unconfigured', async () => {
    const r = await handler(req('/login'),
      { vars: {}, env: 'prod', log: () => {} });
    expect(r.status).toBe(503);
  });
});
