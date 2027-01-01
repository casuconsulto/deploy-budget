// unified auth slice 3: casu-deck device principals (fork 9).
// device registers ed25519 signing + x25519 encryption public
// keys, oz approves pairing in /account (step-up, name+scopes
// shown), refresh grant delivered encrypted to device key on
// signed check-in. refresh rotates, reuse revokes device.
// module access tokens: signed ES256, 15m, scope-narrowed.
import crypto from 'node:crypto';
import { audit, grantScope, newId, nowS, randToken,
  scopeAllowed, scopesFor, sha256hex } from './store.js';

export const REFRESH_TTL_S = 90 * 86400;
export const DEVICE_ACCESS_TTL_S = 900;
const PAIRING_TTL_S = 3600;

export function ensureDeviceTables(db) {
  db.exec(`
create table if not exists devices (
  id text primary key, principal_id text,
  human_principal_id text, name text not null,
  sign_public_key text not null, enc_public_key text not null,
  scopes text not null, status text not null default 'pending',
  created_at integer not null, paired_at integer,
  last_checkin_at integer, revoked_at integer);
create table if not exists device_pairings (
  code_hash text primary key, device_id text not null,
  created_at integer not null, expires_at integer not null,
  used_at integer);
create table if not exists device_refresh (
  token_hash text primary key, device_id text not null,
  family text not null, created_at integer not null,
  absolute_expires_at integer not null, rotated_at integer,
  revoked_at integer);
create table if not exists device_grants (
  id text primary key, device_id text not null,
  ciphertext text not null, created_at integer not null,
  expires_at integer not null, claimed_at integer);`);
}

const b64 = (b) => Buffer.from(b).toString('base64url');
export function encryptToDevice(encPublicPem, plaintext) {
  const eph = crypto.generateKeyPairSync('x25519');
  const secret = crypto.diffieHellman({
    privateKey: eph.privateKey,
    publicKey: crypto.createPublicKey(encPublicPem) });
  const key = crypto.hkdfSync('sha256', secret,
    Buffer.from('casu-device-grant'), Buffer.from('refresh'), 32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plaintext, 'utf8'),
    cipher.final()]);
  return JSON.stringify({ v: 1,
    eph: eph.publicKey.export({ type: 'spki', format: 'pem' }),
    iv: b64(iv), ct: b64(ct), tag: b64(cipher.getAuthTag()) });
}

function verifySigned(device, body) {
  if (!device || !body?.ts || !body?.sig) return false;
  if (Math.abs(nowS() - Number(body.ts)) > 300) return false;
  try {
    return crypto.verify(null,
      Buffer.from(`${device.id}.${body.ts}`),
      crypto.createPublicKey(device.sign_public_key),
      Buffer.from(body.sig, 'base64url'));
  } catch { return false; }
}
export const deviceById = (db, id) =>
  db.prepare('select * from devices where id = ?').get(id || '');

function issueRefresh(db, device, family = newId('fam')) {
  const token = randToken(32);
  const abs = nowS() + REFRESH_TTL_S;
  db.prepare(`insert into device_refresh (token_hash, device_id,
    family, created_at, absolute_expires_at) values (?,?,?,?,?)`)
    .run(sha256hex(token), device.id, family, nowS(), abs);
  return { token, family, absolute_expires_at: abs };
}
function queueGrant(db, device) {
  const r = issueRefresh(db, device);
  const payload = JSON.stringify({ refresh_token: r.token,
    device_id: device.id, scopes: JSON.parse(device.scopes),
    absolute_expires_at: r.absolute_expires_at });
  db.prepare(`insert into device_grants (id, device_id, ciphertext,
    created_at, expires_at) values (?,?,?,?,?)`)
    .run(newId('dg'), device.id,
      encryptToDevice(device.enc_public_key, payload),
      nowS(), nowS() + 7 * 86400);
  return r;
}
export function revokeDevice(db, device, by, reason) {
  db.prepare(`update devices set status='revoked', revoked_at=?
    where id=?`).run(nowS(), device.id);
  db.prepare(`update device_refresh set revoked_at=?
    where device_id=? and revoked_at is null`)
    .run(nowS(), device.id);
  db.prepare(`update access_tokens set revoked_at=?
    where principal_id=? and revoked_at is null`)
    .run(nowS(), device.principal_id);
  audit(db, { principalId: device.human_principal_id,
    kind: 'device', outcome: 'revoked',
    detail: `${device.id} by=${by} ${reason || ''}` });
}

export function registerDevice(db, body) {
  const name = String(body?.name || '').slice(0, 80).trim();
  const scopes = Array.isArray(body?.scopes)
    ? body.scopes.filter((s) => typeof s === 'string'
      && /^[a-z0-9._-]+(:[a-z0-9._-]+)+$/.test(s)
      && !s.includes('*')).slice(0, 32) : [];
  if (!name || !scopes.length) return { error: 'name and enumerated scopes required' };
  try {
    crypto.createPublicKey(body.sign_public_key);
    crypto.createPublicKey(body.enc_public_key);
  } catch { return { error: 'public keys invalid' }; }
  const id = newId('dev');
  db.prepare(`insert into devices (id, name, sign_public_key,
    enc_public_key, scopes, created_at) values (?,?,?,?,?,?)`)
    .run(id, name, body.sign_public_key, body.enc_public_key,
      JSON.stringify(scopes), nowS());
  const code = randToken(9);
  db.prepare(`insert into device_pairings (code_hash, device_id,
    created_at, expires_at) values (?,?,?,?)`)
    .run(sha256hex(code), id, nowS(), nowS() + PAIRING_TTL_S);
  audit(db, { kind: 'device', outcome: 'registered',
    detail: `${id} ${name} scopes=${scopes.join(' ')}` });
  return { device_id: id, pairing_code: code,
    pairing_path: `/account?pair=${encodeURIComponent(code)}`,
    pairing_expires_at: nowS() + PAIRING_TTL_S, status: 'pending' };
}

// oz approves in /account after step-up; consent binds to the
// name+scopes shown there. creates device principal + grants.
export function approvePairing(db, human, code) {
  const row = db.prepare(`select * from device_pairings
    where code_hash=? and used_at is null and expires_at>?`)
    .get(sha256hex(code || ''), nowS());
  if (!row) return { error: 'pairing code invalid, used, or expired' };
  const device = deviceById(db, row.device_id);
  if (!device || device.status !== 'pending')
    return { error: 'device not pending' };
  const scopes = JSON.parse(device.scopes);
  const humanScopes = scopesFor(db, human.id);
  const denied = scopes.filter((s) => !scopeAllowed(humanScopes, s));
  if (denied.length)
    return { error: `scopes beyond approver: ${denied.join(' ')}` };
  const principalId = newId('pr');
  db.prepare(`insert into principals (id, kind, username, display,
    user_handle, created_at) values (?,?,?,?,?,?)`)
    .run(principalId, 'device',
      `device:${device.id.slice(4, 16)}`,
      `${device.name} (device for ${human.username})`,
      randToken(16), nowS());
  for (const s of scopes) grantScope(db, principalId, s, human.id);
  db.prepare(`update devices set status='paired', paired_at=?,
    principal_id=?, human_principal_id=? where id=?`)
    .run(nowS(), principalId, human.id, device.id);
  db.prepare('update device_pairings set used_at=? where code_hash=?')
    .run(nowS(), row.code_hash);
  queueGrant(db, { ...device, principal_id: principalId });
  audit(db, { principalId: human.id, kind: 'device',
    outcome: 'paired', detail: `${device.id} ${device.name}` });
  return { ok: true, device_id: device.id };
}

// web-initiated: oz sends a fresh grant to a paired device.
export function sendGrant(db, human, deviceId) {
  const device = deviceById(db, deviceId);
  if (!device || device.human_principal_id !== human.id
      || device.status !== 'paired')
    return { error: 'no such paired device' };
  db.prepare(`update device_refresh set revoked_at=?
    where device_id=? and revoked_at is null`)
    .run(nowS(), device.id);
  queueGrant(db, device);
  audit(db, { principalId: human.id, kind: 'device',
    outcome: 'grant-sent', detail: device.id });
  return { ok: true };
}

export async function checkin(db, body, waitS = 0) {
  const device = deviceById(db, body?.device_id);
  if (!verifySigned(device, body))
    return { status: 401, body: { error: 'bad device signature' } };
  db.prepare('update devices set last_checkin_at=? where id=?')
    .run(nowS(), device.id);
  const deadline = Date.now() + Math.min(waitS, 25) * 1000;
  for (;;) {
    const d = deviceById(db, device.id);
    if (d.status === 'revoked')
      return { status: 200, body: { state: 'revoked' } };
    const grant = db.prepare(`select * from device_grants
      where device_id=? and claimed_at is null and expires_at>?
      order by created_at limit 1`).get(device.id, nowS());
    if (grant) {
      db.prepare('update device_grants set claimed_at=? where id=?')
        .run(nowS(), grant.id);
      return { status: 200, body: { state: 'paired',
        grant: JSON.parse(grant.ciphertext),
        scopes: JSON.parse(d.scopes) } };
    }
    if (d.status === 'paired')
      return { status: 200, body: { state: 'paired',
        scopes: JSON.parse(d.scopes) } };
    if (Date.now() >= deadline)
      return { status: 200, body: { state: d.status } };
    await new Promise((r) => setTimeout(r, 1000));
  }
}

export function refresh(db, body, signAccess) {
  const row = db.prepare('select * from device_refresh where token_hash=?')
    .get(sha256hex(body?.refresh_token || ''));
  if (!row) return { status: 401, body: { error: 'invalid refresh token' } };
  const device = deviceById(db, row.device_id);
  if (row.rotated_at) { // reuse of rotated token = stolen-file signal
    revokeDevice(db, device, 'reuse-detection', 'rotated token replayed');
    return { status: 401, body: { error: 'refresh reuse detected; device revoked', state: 'revoked' } };
  }
  if (row.revoked_at || device.status !== 'paired'
      || nowS() > row.absolute_expires_at)
    return { status: 401, body: { error: 'refresh token revoked or expired',
      state: device.status } };
  const wanted = Array.isArray(body.scopes) && body.scopes.length
    ? body.scopes : JSON.parse(device.scopes);
  const allowed = JSON.parse(device.scopes);
  const humanScopes = scopesFor(db, device.human_principal_id);
  const scopes = wanted.filter((s) => allowed.includes(s)
    && scopeAllowed(humanScopes, s));
  if (scopes.length !== wanted.length)
    return { status: 403, body: { error: 'scope beyond device grant' } };
  db.prepare('update device_refresh set rotated_at=? where token_hash=?')
    .run(nowS(), row.token_hash);
  const next = issueRefresh(db, device, row.family);
  // absolute lifetime anchored at family start, not rotation
  db.prepare(`update device_refresh set absolute_expires_at=?
    where token_hash=?`)
    .run(row.absolute_expires_at, sha256hex(next.token));
  const exp = nowS() + DEVICE_ACCESS_TTL_S;
  const access = signAccess({ iss: 'https://auth.casuconsulto.click',
    sub: device.principal_id, act: device.human_principal_id,
    device_id: device.id, scope: scopes.join(' '),
    iat: nowS(), exp, jti: newId('at') });
  db.prepare(`insert into access_tokens (token_hash, principal_id,
    client_id, scope, created_at, expires_at) values (?,?,?,?,?,?)`)
    .run(sha256hex(access), device.principal_id, 'casu-deck',
      scopes.join(' '), nowS(), exp);
  audit(db, { principalId: device.human_principal_id, kind: 'device',
    outcome: 'refreshed', detail: `${device.id} scopes=${scopes.join(' ')}` });
  return { status: 200, body: { access_token: access,
    token_type: 'Bearer', expires_in: DEVICE_ACCESS_TTL_S,
    scope: scopes.join(' '), refresh_token: next.token,
    absolute_expires_at: row.absolute_expires_at } };
}

export function listDevices(db, humanId) {
  return db.prepare(`select id, name, scopes, status, created_at,
    paired_at, last_checkin_at, revoked_at from devices
    where human_principal_id=? or status='pending'
    order by created_at desc limit 50`).all(humanId);
}
