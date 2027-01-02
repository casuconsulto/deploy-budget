// unified auth store: bun:sqlite, one file in data_dir.
// sqlite over json: sessions/codes/audit are concurrent-ish
// row workloads with expiry sweeps and uniqueness constraints
// (username, credential_id, code hash) the db enforces instead
// of hand-rolled json merge logic. estate precedent: paste.db.
import { Database } from 'bun:sqlite';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export const nowS = () => Math.floor(Date.now() / 1000);
export const randToken = (bytes = 32) =>
  crypto.randomBytes(bytes).toString('base64url');
export const sha256hex = (s) =>
  crypto.createHash('sha256').update(String(s)).digest('hex');
export const newId = (prefix) => `${prefix}_${randToken(12)}`;

const SCHEMA = `
create table if not exists principals (
  id text primary key, kind text not null default 'human',
  username text unique collate nocase, display text,
  email text, user_handle text unique not null,
  password_hash text, disabled_at integer,
  created_at integer not null);
create table if not exists roles (
  name text primary key, scopes text not null);
create table if not exists grants (
  id text primary key, principal_id text not null,
  role text, scope text, granted_by text,
  granted_at integer not null, expires_at integer);
create table if not exists passkeys (
  credential_id text primary key, principal_id text not null,
  public_key_cose text not null, alg integer not null,
  sign_count integer not null default 0, transports text,
  label text, created_at integer not null);
create table if not exists sessions (
  id_hash text primary key, principal_id text not null,
  auth_method text not null, created_at integer not null,
  last_seen_at integer not null, absolute_expires_at integer not null,
  stepup_until integer not null default 0, ip text, ua text);
create table if not exists clients (
  client_id text primary key, name text not null,
  redirect_uris text not null, allowed_scopes text not null,
  environment text not null default 'prod',
  secret_hash text, created_at integer not null);
create table if not exists auth_codes (
  code_hash text primary key, client_id text not null,
  principal_id text not null, redirect_uri text not null,
  scope text not null, nonce text, code_challenge text not null,
  auth_time integer not null, expires_at integer not null,
  used_at integer);
create table if not exists access_tokens (
  token_hash text primary key, principal_id text not null,
  client_id text, scope text not null,
  created_at integer not null, expires_at integer not null,
  revoked_at integer);
create table if not exists invites (
  token_hash text primary key, role text not null,
  scopes text not null, created_by text not null,
  created_at integer not null, expires_at integer not null,
  used_at integer, used_by text);
create table if not exists setup_tokens (
  token_hash text primary key, created_at integer not null,
  expires_at integer not null, used_at integer);
create table if not exists login_attempts (
  key text primary key, failures integer not null default 0,
  locked_until integer not null default 0,
  last_at integer not null);
create table if not exists audit (
  id integer primary key autoincrement, at integer not null,
  principal_id text, client_id text, kind text not null,
  outcome text not null, detail text);
create table if not exists password_resets (
  token_hash text primary key, principal_id text not null,
  channel text not null, created_by text, created_at integer not null,
  expires_at integer not null, used_at integer);
create table if not exists email_verifications (
  token_hash text primary key, principal_id text not null,
  email text not null, created_at integer not null,
  expires_at integer not null, used_at integer);
create table if not exists reset_requests (
  id text primary key, username text not null, channel text not null,
  note text, status text not null default 'pending',
  created_at integer not null, decided_by text, decided_at integer);
create table if not exists config (
  key text primary key, value text not null);
create table if not exists mail_suppressions (
  email text primary key, reason text not null,
  created_at integer not null);
`;

export function openStore(dbPath) {
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });
  const db = new Database(dbPath, { create: true });
  db.exec('pragma journal_mode=wal; pragma foreign_keys=on;');
  db.exec(SCHEMA);
  try { db.exec('alter table principals add column email_verified_at integer'); } catch {}
  try { db.exec("alter table clients add column source text not null default 'code'"); } catch {}
  try { db.exec('alter table access_tokens add column label text'); } catch {}
  try { fs.chmodSync(dbPath, 0o600); } catch {}
  const seedRole = db.prepare(
    'insert or ignore into roles (name, scopes) values (?, ?)');
  seedRole.run('admin', JSON.stringify(['*:*']));
  seedRole.run('member', JSON.stringify(['profile:read']));
  db.prepare('insert or ignore into config (key, value) values (?, ?)')
    .run('signup_mode', 'invite');
  return db;
}

export function audit(db, { principalId = null, clientId = null,
    kind, outcome, detail = null }) {
  db.prepare(`insert into audit (at, principal_id, client_id, kind,
    outcome, detail) values (?, ?, ?, ?, ?, ?)`)
    .run(nowS(), principalId, clientId, kind, outcome,
      detail ? String(detail).slice(0, 300) : null);
}

export function principalByUsername(db, username) {
  return db.prepare('select * from principals where username = ? collate nocase')
    .get(String(username || ''));
}
export function principalById(db, id) {
  return db.prepare('select * from principals where id = ?').get(id);
}
export function createPrincipal(db, { username, display, email = null,
    passwordHash, kind = 'human' }) {
  const id = newId('pr');
  db.prepare(`insert into principals (id, kind, username, display,
    email, user_handle, password_hash, created_at)
    values (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, kind, username, display || username, email,
      randToken(16), passwordHash, nowS());
  return principalById(db, id);
}
export function grantRole(db, principalId, role, grantedBy, expiresAt = null) {
  db.prepare(`insert into grants (id, principal_id, role, scope,
    granted_by, granted_at, expires_at) values (?, ?, ?, null, ?, ?, ?)`)
    .run(newId('gr'), principalId, role, grantedBy, nowS(), expiresAt);
}
export function grantScope(db, principalId, scope, grantedBy, expiresAt = null) {
  db.prepare(`insert into grants (id, principal_id, role, scope,
    granted_by, granted_at, expires_at) values (?, ?, null, ?, ?, ?, ?)`)
    .run(newId('gr'), principalId, scope, grantedBy, nowS(), expiresAt);
}

export function scopesFor(db, principalId) {
  const rows = db.prepare(`select role, scope from grants
    where principal_id = ? and (expires_at is null or expires_at > ?)`)
    .all(principalId, nowS());
  const out = new Set();
  for (const r of rows) {
    if (r.scope) out.add(r.scope);
    if (r.role) {
      const role = db.prepare('select scopes from roles where name = ?')
        .get(r.role);
      if (role) for (const s of JSON.parse(role.scopes)) out.add(s);
    }
  }
  return [...out];
}
export function rolesFor(db, principalId) {
  return db.prepare(`select distinct role from grants
    where principal_id = ? and role is not null
    and (expires_at is null or expires_at > ?)`)
    .all(principalId, nowS()).map((r) => r.role);
}
// scope check: exact, or granted pattern with * segments
// ('*:*' admin, 'estate:*:read' style). never identity checks.
export function scopeAllowed(granted, wanted) {
  if (wanted === 'openid') return true;
  const w = wanted.split(':');
  for (const g of granted) {
    const gp = g.split(':');
    if (gp.length !== w.length && g !== '*:*') continue;
    if (g === '*:*') return true;
    if (gp.every((seg, i) => seg === '*' || seg === w[i])) return true;
  }
  return false;
}
export function hasScope(db, principalId, wanted) {
  return scopeAllowed(scopesFor(db, principalId), wanted);
}

export const SESSION_ABSOLUTE_S = 30 * 86400;
export const SESSION_IDLE_S = 7 * 86400;
export function createSession(db, principalId, authMethod, ip, ua) {
  const token = randToken(32);
  const t = nowS();
  db.prepare(`insert into sessions (id_hash, principal_id, auth_method,
    created_at, last_seen_at, absolute_expires_at, ip, ua)
    values (?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(sha256hex(token), principalId, authMethod, t, t,
      t + SESSION_ABSOLUTE_S, ip || null,
      ua ? String(ua).slice(0, 200) : null);
  return token;
}
export function sessionForToken(db, token) {
  if (!token) return null;
  const row = db.prepare('select * from sessions where id_hash = ?')
    .get(sha256hex(token));
  if (!row) return null;
  const t = nowS();
  if (t > row.absolute_expires_at
      || t - row.last_seen_at > SESSION_IDLE_S) {
    db.prepare('delete from sessions where id_hash = ?').run(row.id_hash);
    return null;
  }
  if (t - row.last_seen_at > 3600)
    db.prepare('update sessions set last_seen_at = ? where id_hash = ?')
      .run(t, row.id_hash);
  const principal = principalById(db, row.principal_id);
  if (!principal || principal.disabled_at) return null;
  return { ...row, principal };
}
