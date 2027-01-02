// mint mechanism (oz, 2027-01-02): admin ui in /account for
// clients, api tokens, grants. code-seeded clients stay
// read-only (source=code); ui rows source=ui, editable +
// deletable. secrets/tokens shown once, hash at rest, never
// audited with value. enumerated scopes only: segment * ok,
// *:* refused (fork 7).
import {
  audit, createPrincipal, grantScope, newId, nowS, principalById,
  randToken, sha256hex,
} from './store.js';

export const NEVER_EXPIRES = 4102444800; // 2100-01-01, display "never"
const SCOPE_RE = /^[a-z0-9][a-z0-9._-]*(:([a-z0-9][a-z0-9._-]*|\*))+$/;

// known scopes for chip-picker autocomplete (oz, 2027-01-02):
// union of code-declared client scopes, db client scopes,
// grant scopes, role scopes. *:* and bare * never offered.
export function knownScopes(db, clientDefs = []) {
  const out = new Set(['openid', 'profile']);
  const add = (s) => {
    if (typeof s === 'string' && s && s !== '*:*' && s !== '*')
      out.add(s);
  };
  for (const def of clientDefs)
    for (const s of def.allowed_scopes || []) add(s);
  const addJson = (rows, key) => {
    for (const row of rows) {
      try {
        for (const s of JSON.parse(row[key] || '[]')) add(s);
      } catch { /* malformed row contributes nothing */ }
    }
  };
  addJson(db.prepare('select allowed_scopes from clients').all(),
    'allowed_scopes');
  addJson(db.prepare('select scopes from roles').all(), 'scopes');
  for (const row of db.prepare(
    'select distinct scope from grants where scope is not null').all())
    add(row.scope);
  return [...out].sort();
}

export function parseScopes(input, { oidc = false } = {}) {
  const list = [...new Set(String(input || '')
    .split(/[\s,]+/).filter(Boolean))];
  if (!list.length) return { error: 'at least one scope required' };
  if (list.length > 64) return { error: 'too many scopes (max 64)' };
  for (const s of list) {
    if (s === '*:*' || s === '*')
      return { error: `wildcard scope refused: ${s}` };
    if (oidc && (s === 'openid' || s === 'profile')) continue;
    if (!SCOPE_RE.test(s)) return { error: `scope looks wrong: ${s}` };
  }
  return { scopes: list };
}

function parseRedirects(input) {
  const list = [...new Set(String(input || '')
    .split(/[\s,]+/).filter(Boolean))];
  if (!list.length) return { error: 'at least one redirect uri required' };
  for (const u of list) {
    let parsed;
    try { parsed = new URL(u); } catch {
      return { error: `redirect uri looks wrong: ${u}` };
    }
    if (parsed.protocol !== 'https:'
        && !(parsed.protocol === 'http:'
          && ['localhost', '127.0.0.1'].includes(parsed.hostname)))
      return { error: `redirect uri must be https: ${u}` };
    if (parsed.hash) return { error: `redirect uri has fragment: ${u}` };
  }
  return { redirects: list };
}

const ENVS = ['prod', 'preview', 'dev'];
function clientFields(form) {
  const name = String(form.name || '').trim().slice(0, 80);
  if (!name) return { error: 'name required' };
  const environment = ENVS.includes(form.environment)
    ? form.environment : null;
  if (!environment) return { error: 'environment must be prod, preview, or dev' };
  const r = parseRedirects(form.redirect_uris);
  if (r.error) return r;
  const s = parseScopes(form.scopes, { oidc: true });
  if (s.error) return s;
  return { name, environment, redirects: r.redirects, scopes: s.scopes };
}

export function mintClient(db, admin, form) {
  const clientId = String(form.client_id || '').trim().toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{1,63}$/.test(clientId))
    return { error: 'client id: lowercase letters, digits, dashes' };
  const f = clientFields(form);
  if (f.error) return f;
  const existing = db.prepare(
    'select client_id, source from clients where client_id = ?')
    .get(clientId);
  if (existing)
    return { error: `client id already exists (source=${existing.source || 'code'})` };
  const confidential = form.kind === 'confidential';
  const secret = confidential ? randToken(32) : null;
  db.prepare(`insert into clients (client_id, name, redirect_uris,
    allowed_scopes, environment, secret_hash, source, created_at)
    values (?, ?, ?, ?, ?, ?, 'ui', ?)`)
    .run(clientId, f.name, JSON.stringify(f.redirects),
      JSON.stringify(f.scopes), f.environment,
      secret ? sha256hex(secret) : null, nowS());
  audit(db, { principalId: admin.id, clientId, kind: 'client',
    outcome: 'minted',
    detail: `${f.environment} ${confidential ? 'confidential' : 'public-pkce'} scopes=${f.scopes.join(' ')}` });
  return { ok: true, client_id: clientId, secret };
}

export function updateClient(db, admin, form) {
  const row = db.prepare('select * from clients where client_id = ?')
    .get(String(form.client_id || ''));
  if (!row) return { error: 'no such client' };
  if ((row.source || 'code') !== 'ui')
    return { error: 'code-seeded client is read-only here' };
  const f = clientFields(form);
  if (f.error) return f;
  db.prepare(`update clients set name = ?, redirect_uris = ?,
    allowed_scopes = ?, environment = ? where client_id = ?`)
    .run(f.name, JSON.stringify(f.redirects),
      JSON.stringify(f.scopes), f.environment, row.client_id);
  audit(db, { principalId: admin.id, clientId: row.client_id,
    kind: 'client', outcome: 'updated',
    detail: `${f.environment} scopes=${f.scopes.join(' ')}` });
  return { ok: true, client_id: row.client_id };
}

export function deleteClient(db, admin, clientId) {
  const row = db.prepare('select * from clients where client_id = ?')
    .get(String(clientId || ''));
  if (!row) return { error: 'no such client' };
  if ((row.source || 'code') !== 'ui')
    return { error: 'code-seeded client is read-only here' };
  db.prepare(`update access_tokens set revoked_at = ?
    where client_id = ? and revoked_at is null`)
    .run(nowS(), row.client_id);
  db.prepare('delete from auth_codes where client_id = ?')
    .run(row.client_id);
  db.prepare('delete from clients where client_id = ?')
    .run(row.client_id);
  audit(db, { principalId: admin.id, clientId: row.client_id,
    kind: 'client', outcome: 'deleted' });
  return { ok: true, client_id: row.client_id };
}

export function listClients(db, limit, offset) {
  return db.prepare(`select * from clients
    order by source, client_id limit ? offset ?`).all(limit, offset);
}

function servicePrincipal(db, name) {
  const existing = db.prepare(
    "select * from principals where kind = 'service' and display = ?")
    .get(name);
  if (existing) return existing;
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '').slice(0, 40) || 'service';
  return createPrincipal(db, {
    username: `svc-${slug}-${randToken(4).toLowerCase()}`,
    display: name, passwordHash: null, kind: 'service' });
}

export function mintApiToken(db, admin, form) {
  const name = String(form.name || '').trim().slice(0, 80);
  if (!name) return { error: 'principal name required' };
  const label = String(form.label || '').trim().slice(0, 80) || name;
  const s = parseScopes(form.scopes);
  if (s.error) return s;
  let expiresAt = NEVER_EXPIRES;
  const daysRaw = String(form.days || '').trim();
  if (daysRaw) {
    const days = Number(daysRaw);
    if (!Number.isInteger(days) || days < 1 || days > 3650)
      return { error: 'expiry days: blank for never, else 1-3650' };
    expiresAt = nowS() + days * 86400;
  }
  const principal = servicePrincipal(db, name);
  const token = randToken(32);
  db.prepare(`insert into access_tokens (token_hash, principal_id,
    client_id, scope, label, created_at, expires_at)
    values (?, ?, 'api', ?, ?, ?, ?)`)
    .run(sha256hex(token), principal.id, s.scopes.join(' '),
      label, nowS(), expiresAt);
  audit(db, { principalId: admin.id, kind: 'api-token',
    outcome: 'minted',
    detail: `principal=${principal.username} label=${label} scopes=${s.scopes.join(' ')} expires=${expiresAt === NEVER_EXPIRES ? 'never' : expiresAt}` });
  return { ok: true, token, principal, label,
    scopes: s.scopes, expires_at: expiresAt };
}

export function revokeApiToken(db, admin, tokenHash) {
  const row = db.prepare(
    'select * from access_tokens where token_hash = ?')
    .get(String(tokenHash || ''));
  if (!row || row.revoked_at) return { error: 'no such live token' };
  db.prepare('update access_tokens set revoked_at = ? where token_hash = ?')
    .run(nowS(), row.token_hash);
  audit(db, { principalId: admin.id, kind: 'api-token',
    outcome: 'revoked',
    detail: `principal_id=${row.principal_id} label=${row.label || ''}` });
  return { ok: true };
}

export function listApiTokens(db, limit, offset) {
  return db.prepare(`select t.*, p.username, p.display
    from access_tokens t join principals p on p.id = t.principal_id
    where t.client_id = 'api'
    order by t.revoked_at is not null, t.created_at desc
    limit ? offset ?`).all(limit, offset);
}

export function giveGrant(db, admin, form) {
  const principal = principalById(db, String(form.principal_id || ''));
  if (!principal) return { error: 'no such principal' };
  const s = parseScopes(form.scopes);
  if (s.error) return s;
  for (const scope of s.scopes)
    grantScope(db, principal.id, scope, admin.id);
  audit(db, { principalId: admin.id, kind: 'grant',
    outcome: 'given',
    detail: `to=${principal.username} scopes=${s.scopes.join(' ')}` });
  return { ok: true, principal, scopes: s.scopes };
}

export function revokeGrant(db, admin, grantId) {
  const row = db.prepare('select * from grants where id = ?')
    .get(String(grantId || ''));
  if (!row) return { error: 'no such grant' };
  if (!row.scope)
    return { error: 'role grants are not revocable here' };
  db.prepare('delete from grants where id = ?').run(row.id);
  const principal = principalById(db, row.principal_id);
  audit(db, { principalId: admin.id, kind: 'grant',
    outcome: 'revoked',
    detail: `from=${principal?.username || row.principal_id} scope=${row.scope}` });
  return { ok: true };
}

export { newId };
