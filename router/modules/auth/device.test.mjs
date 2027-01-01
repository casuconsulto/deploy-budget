// slice 3 device tests: register -> pair (step-up human) ->
// signed check-in grant decrypt -> refresh rotate/narrow ->
// reuse revokes. run: bun test router/modules/auth/device.test.mjs
import { describe, expect, test } from 'bun:test';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { openStore, createPrincipal, grantRole, nowS }
  from './store.js';
import { approvePairing, checkin, ensureDeviceTables,
  refresh, registerDevice, revokeDevice, deviceById }
  from './device.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-test-'));
const db = openStore(path.join(dir, 'auth.db'));
ensureDeviceTables(db);
const human = createPrincipal(db, { username: 'oz',
  passwordHash: 'x' });
grantRole(db, human.id, 'admin', 'test');
const sign = crypto.generateKeyPairSync('ed25519');
const enc = crypto.generateKeyPairSync('x25519');
const pem = (k) => k.export({ type: 'spki', format: 'pem' });
let reg; let grantPayload; let firstRefresh;

function decrypt(g) {
  const secret = crypto.diffieHellman({ privateKey: enc.privateKey,
    publicKey: crypto.createPublicKey(g.eph) });
  const key = crypto.hkdfSync('sha256', secret,
    Buffer.from('casu-device-grant'), Buffer.from('refresh'), 32);
  const d = crypto.createDecipheriv('aes-256-gcm', key,
    Buffer.from(g.iv, 'base64url'));
  d.setAuthTag(Buffer.from(g.tag, 'base64url'));
  return JSON.parse(Buffer.concat([
    d.update(Buffer.from(g.ct, 'base64url')), d.final()]).toString());
}
const signed = (id) => {
  const ts = nowS();
  return { device_id: id, ts, sig: crypto.sign(null,
    Buffer.from(`${id}.${ts}`), sign.privateKey)
    .toString('base64url') };
};
const signAccess = (claims) => 'jwt.' +
  Buffer.from(JSON.stringify(claims)).toString('base64url') +
  '.' + crypto.randomBytes(8).toString('base64url');

describe('device pairing + refresh', () => {
  test('register rejects wildcard scopes', () => {
    const out = registerDevice(db, { name: 'lenovo',
      sign_public_key: pem(sign.publicKey),
      enc_public_key: pem(enc.publicKey), scopes: ['*:*'] });
    expect(out.error).toBeTruthy();
  });
  test('register pending, checkin pending, bad sig refused', async () => {
    reg = registerDevice(db, { name: 'lenovo',
      sign_public_key: pem(sign.publicKey),
      enc_public_key: pem(enc.publicKey),
      scopes: ['hardchats:irc:read', 'hardchats:irc:write'] });
    expect(reg.status).toBe('pending');
    expect(reg.pairing_path)
      .toBe(`/account?pair=${encodeURIComponent(reg.pairing_code)}`);
    const bad = await checkin(db, { device_id: reg.device_id,
      ts: nowS(), sig: 'AAAA' });
    expect(bad.status).toBe(401);
    const ok = await checkin(db, signed(reg.device_id));
    expect(ok.body.state).toBe('pending');
  });
  test('approve pairs, grant encrypted to device key', async () => {
    expect(approvePairing(db, human, 'wrong').error).toBeTruthy();
    expect(approvePairing(db, human, reg.pairing_code).ok).toBe(true);
    const out = await checkin(db, signed(reg.device_id));
    expect(out.body.state).toBe('paired');
    grantPayload = decrypt(out.body.grant);
    expect(grantPayload.scopes).toContain('hardchats:irc:write');
    firstRefresh = grantPayload.refresh_token;
  });
  test('refresh narrows scopes, rotates, 15m access', () => {
    const out = refresh(db, { refresh_token: firstRefresh,
      scopes: ['hardchats:irc:read'] }, signAccess);
    expect(out.status).toBe(200);
    expect(out.body.scope).toBe('hardchats:irc:read');
    expect(out.body.expires_in).toBe(900);
    expect(out.body.refresh_token).not.toBe(firstRefresh);
    const claims = JSON.parse(Buffer.from(
      out.body.access_token.split('.')[1], 'base64url'));
    expect(claims.act).toBe(human.id);
    grantPayload.refresh_token = out.body.refresh_token;
  });
  test('scope beyond grant refused without burning token', () => {
    const out = refresh(db, {
      refresh_token: grantPayload.refresh_token,
      scopes: ['estate:admin'] }, signAccess);
    expect(out.status).toBe(403);
  });
  test('reuse of rotated token revokes device', () => {
    const out = refresh(db, { refresh_token: firstRefresh,
      scopes: ['hardchats:irc:read'] }, signAccess);
    expect(out.status).toBe(401);
    expect(deviceById(db, reg.device_id).status).toBe('revoked');
    const after = refresh(db, {
      refresh_token: grantPayload.refresh_token }, signAccess);
    expect(after.status).toBe(401);
  });
});
