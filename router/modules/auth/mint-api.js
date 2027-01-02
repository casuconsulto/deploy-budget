// tacitus minter api (oz, 2027-01-02): "tacitus should have
// a *:* OIDC account auth thingy and there should be a minter
// mcp connector so i dont have to do the things" + "the
// secrets can be relayed into vault if need be."
// bearer api token with scope auth:mint (tacitus principal
// holds admin role *:*; its token scope is enumerated
// auth:mint). every mutation requires instruction_ref (oz
// words/date/chat) audited with requester + scopes +
// destination, never the secret. *:* minting refused by
// mint.js parseScopes even here. kill switch: revoke the
// tacitus token in /account api tokens list.
import fs from 'node:fs';
import path from 'node:path';
import {
  audit, createPrincipal, grantRole, hasScope, nowS,
  principalById, principalByUsername, randToken, rolesFor,
  scopeAllowed, scopesFor, sha256hex,
} from './store.js';
import {
  NEVER_EXPIRES, deleteClient, giveGrant, listApiTokens,
  listClients, mintApiToken, mintClient, revokeApiToken,
  revokeGrant,
} from './mint.js';

// bootstrap: service principal 'tacitus' + admin role + one
// auth:mint api token written to secret_dir/tacitus-auth-token
// (mode 600) at creation only. gated on a human admin existing
// so fresh installs still claim via setup token first.
export function ensureTacitus(db, secretDir) {
  const humanAdmin = db.prepare(`select p.id from principals p
    join grants g on g.principal_id = p.id and g.role = 'admin'
    where p.kind = 'human' limit 1`).get();
  if (!humanAdmin) return null;
  let tacitus = db.prepare(`select * from principals
    where kind = 'service' and display = 'tacitus'`).get();
  if (!tacitus) {
    tacitus = createPrincipal(db, { username: 'tacitus',
      display: 'tacitus', passwordHash: null, kind: 'service' });
    grantRole(db, tacitus.id, 'admin', humanAdmin.id);
    const token = randToken(32);
    db.prepare(`insert into access_tokens (token_hash,
      principal_id, client_id, scope, label, created_at,
      expires_at) values (?, ?, 'api', 'auth:mint',
      'tacitus minter (kill switch: revoke here)', ?, ?)`)
      .run(sha256hex(token), tacitus.id, nowS(), NEVER_EXPIRES);
    fs.mkdirSync(secretDir, { recursive: true, mode: 0o700 });
    const file = path.join(secretDir, 'tacitus-auth-token');
    fs.writeFileSync(file, token + '\n', { mode: 0o600 });
    fs.chmodSync(file, 0o600);
    audit(db, { principalId: tacitus.id, kind: 'mint-api',
      outcome: 'tacitus-bootstrapped',
      detail: 'admin role + auth:mint token to secret_dir file' });
  }
  return tacitus;
}

const RATE_MAX = 30;
const RATE_WINDOW_S = 600;
const rateLog = new Map();
function rateOk(principalId) {
  const t = nowS();
  const hits = (rateLog.get(principalId) || [])
    .filter((x) => t - x < RATE_WINDOW_S);
  if (hits.length >= RATE_MAX) return false;
  hits.push(t);
  rateLog.set(principalId, hits);
  return true;
}
export function _resetRateForTest() { rateLog.clear(); }

function scopesText(v) {
  return Array.isArray(v) ? v.join(' ') : String(v || '');
}

function resolvePrincipal(db, ref) {
  const name = String(ref || '').trim();
  if (!name) return null;
  return principalById(db, name) || principalByUsername(db, name)
    || db.prepare('select * from principals where display = ?')
      .get(name) || null;
}

// returns {status, body}; caller renders json. accessRow is
// the validated bearer access_tokens row or null.
export function handleMintApi(db, accessRow, method, sub, body) {
  if (!accessRow) return { status: 401,
    body: { error: 'bearer api token required' } };
  const requester = principalById(db, accessRow.principal_id);
  if (!requester || requester.disabled_at)
    return { status: 401, body: { error: 'invalid_token' } };
  const tokenScopes = String(accessRow.scope || '').split(/\s+/);
  if (!scopeAllowed(tokenScopes, 'auth:mint')
      && !hasScope(db, requester.id, 'auth:mint'))
    return { status: 403,
      body: { error: 'scope auth:mint required' } };

  if (method === 'GET' && sub === 'list') {
    return { status: 200, body: { ok: true,
      clients: listClients(db, 200, 0).map((r) => ({
        client_id: r.client_id, name: r.name,
        environment: r.environment, source: r.source || 'code',
        allowed_scopes: JSON.parse(r.allowed_scopes),
        redirect_uris: JSON.parse(r.redirect_uris),
        confidential: !!r.secret_hash })),
      tokens: listApiTokens(db, 200, 0).map((r) => ({
        id: r.token_hash.slice(0, 16), principal: r.display,
        username: r.username, label: r.label, scope: r.scope,
        created_at: r.created_at,
        expires_at: r.expires_at === NEVER_EXPIRES
          ? null : r.expires_at,
        revoked: !!r.revoked_at })),
      principals: db.prepare(
        'select * from principals order by kind, display')
        .all().map((p) => ({ id: p.id, username: p.username,
          display: p.display, kind: p.kind,
          roles: rolesFor(db, p.id),
          scopes: scopesFor(db, p.id) })),
      grants: db.prepare(`select g.id, p.username, g.role,
        g.scope, g.granted_at from grants g
        join principals p on p.id = g.principal_id
        order by g.granted_at desc limit 200`).all(),
    } };
  }

  if (method !== 'POST')
    return { status: 404, body: { error: 'not found' } };
  const instruction = String(body?.instruction_ref || '')
    .trim().slice(0, 200);
  if (!instruction) return { status: 400, body: {
    error: 'instruction_ref required (oz words/date/chat)' } };
  if (!rateOk(requester.id))
    return { status: 429, body: { error: 'mint rate limit' } };
  const destination = String(body?.destination || 'caller')
    .slice(0, 200);
  const auditMint = (kind, outcome, detail) => audit(db, {
    principalId: requester.id, kind: 'mint-api', outcome,
    detail: `${kind} by=${requester.username} dest=${destination} instruction=${instruction} ${detail}` });

  if (sub === 'token') {
    const out = mintApiToken(db, requester, {
      name: body.principal || body.name, label: body.label,
      scopes: scopesText(body.scopes), days: body.days ?? '' });
    if (out.error) return { status: 400, body: { error: out.error } };
    auditMint('token', 'minted',
      `principal=${out.principal.username} scopes=${out.scopes.join(' ')}`);
    return { status: 200, body: { ok: true, secret: out.token,
      principal: out.principal.display,
      username: out.principal.username, label: out.label,
      scopes: out.scopes,
      expires_at: out.expires_at === NEVER_EXPIRES
        ? null : out.expires_at } };
  }
  if (sub === 'client') {
    const out = mintClient(db, requester, {
      client_id: body.client_id, name: body.name,
      environment: body.environment || 'prod',
      kind: body.kind || (body.confidential
        ? 'confidential' : 'public'),
      redirect_uris: Array.isArray(body.redirect_uris)
        ? body.redirect_uris.join(' ') : body.redirect_uris,
      scopes: scopesText(body.scopes) });
    if (out.error) return { status: 400, body: { error: out.error } };
    auditMint('client', 'minted', `client_id=${out.client_id}`);
    return { status: 200, body: { ok: true,
      client_id: out.client_id, secret: out.secret } };
  }
  if (sub === 'grant') {
    let principal = resolvePrincipal(db, body.principal);
    if (!principal && body.create_service) {
      const name = String(body.principal || '').trim().slice(0, 80);
      if (!name) return { status: 400,
        body: { error: 'principal required' } };
      const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-')
        .replace(/^-|-$/g, '').slice(0, 40) || 'service';
      principal = createPrincipal(db, {
        username: `svc-${slug}-${randToken(4).toLowerCase()}`,
        display: name, passwordHash: null, kind: 'service' });
    }
    if (!principal) return { status: 404,
      body: { error: 'no such principal' } };
    const out = giveGrant(db, requester, {
      principal_id: principal.id, scopes: scopesText(body.scopes) });
    if (out.error) return { status: 400, body: { error: out.error } };
    auditMint('grant', 'given',
      `to=${principal.username} scopes=${out.scopes.join(' ')}`);
    return { status: 200, body: { ok: true,
      principal: principal.display, username: principal.username,
      scopes: out.scopes } };
  }
  if (sub === 'revoke') {
    const kind = body.kind;
    let out;
    if (kind === 'token') {
      const prefix = String(body.id || '');
      const row = prefix.length >= 12 && db.prepare(
        `select token_hash from access_tokens
         where token_hash like ? and revoked_at is null`)
        .get(`${prefix}%`);
      out = row ? revokeApiToken(db, requester, row.token_hash)
        : { error: 'no such live token' };
    } else if (kind === 'client') {
      out = deleteClient(db, requester, body.id);
    } else if (kind === 'grant') {
      out = revokeGrant(db, requester, body.id);
    } else return { status: 400,
      body: { error: 'kind must be token, client, or grant' } };
    if (out.error) return { status: 400, body: { error: out.error } };
    auditMint(kind, 'revoked', `id=${String(body.id).slice(0, 40)}`);
    return { status: 200, body: { ok: true } };
  }
  return { status: 404, body: { error: 'not found' } };
}
