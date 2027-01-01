// password recovery (oz addendum 2026-12-31): email opt-in
// verified by confirmation link, reset link via Resend
// (oz call 2026-12-31 after SES production access denied,
// case 179870178600974; SES sandbox verified-recipients only,
// path retained labeled, never silent fallback). mailer
// fails closed/labeled until provider key+domain configured,
// never fake-sent. transactional only, well under free tier;
// bounce/complaint addresses go in mail_suppressions and are
// never re-mailed.
// admin reset by oz (step-up, audited, link shown once),
// reset request through Muse Network / bidipoqo with oz
// approval (connection possession is identity proof, never
// automatic). tokens hashed, short expiry, single use,
// sessions revoked on reset. passkey login already covers
// forgotten password.
import fs from 'node:fs';
import { audit, newId, nowS, principalByUsername, randToken,
  sha256hex } from './store.js';

export const RESET_TTL_S = 3600;
export const VERIFY_TTL_S = 24 * 3600;
const ISSUER = 'https://auth.casuconsulto.click';

// mailer: resend when RESEND_API_KEY + AUTH_MAIL_FROM present,
// else ses when its vars present, else unconfigured fail-closed.
// capture file is a test/dev seam (AUTH_MAIL_CAPTURE_FILE) —
// labeled, never set in prod manifests. provider always labeled
// in result/audit; no silent fallback between providers.
export function mailerState(vars) {
  if (vars.AUTH_MAIL_CAPTURE_FILE) return 'capture';
  if (vars.RESEND_API_KEY && vars.AUTH_MAIL_FROM) return 'resend';
  if (vars.SES_ACCESS_KEY_ID && vars.SES_SECRET_ACCESS_KEY
      && vars.SES_FROM) return 'ses';
  return 'unconfigured';
}
export function isSuppressed(db, email) {
  try {
    return !!db.prepare(
      'select email from mail_suppressions where email = ?')
      .get(String(email).toLowerCase());
  } catch { return false; }
}
export function suppress(db, email, reason) {
  db.prepare(`insert or replace into mail_suppressions
    (email, reason, created_at) values (?, ?, ?)`)
    .run(String(email).toLowerCase(), reason, nowS());
}
export async function sendMail(vars, { to, subject, text }) {
  const state = mailerState(vars);
  if (state === 'capture') {
    fs.appendFileSync(vars.AUTH_MAIL_CAPTURE_FILE,
      JSON.stringify({ to, subject, text }) + '\n', { mode: 0o600 });
    return { sent: true, via: 'capture' };
  }
  if (state === 'unconfigured')
    return { sent: false, via: 'unconfigured',
      error: 'mailer unconfigured: RESEND_API_KEY + '
        + 'AUTH_MAIL_FROM (verified domain) not set' };
  if (state === 'resend') {
    const payload = { from: vars.AUTH_MAIL_FROM, to: [to],
      subject, text };
    // reply-to only when inbound actually lands (mx live);
    // AUTH_MAIL_REPLY_TO stays unset until then.
    if (vars.AUTH_MAIL_REPLY_TO)
      payload.reply_to = vars.AUTH_MAIL_REPLY_TO;
    const r = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: { 'content-type': 'application/json',
        authorization: `Bearer ${vars.RESEND_API_KEY}` },
      body: JSON.stringify(payload),
    });
    if (!r.ok) {
      let detail = '';
      try {
        const j = await r.json();
        detail = [j.name, j.message].filter(Boolean).join(': ')
          .slice(0, 200);
      } catch { /* non-json error body */ }
      return { sent: false, via: 'resend',
        error: `resend refused: ${r.status}${detail ? ` ${detail}` : ''}` };
    }
    return { sent: true, via: 'resend' };
  }
  // SES API v2 with SigV4 (no sdk dependency)
  const region = vars.SES_REGION || 'us-east-1';
  const host = `email.${region}.amazonaws.com`;
  const body = JSON.stringify({
    FromEmailAddress: vars.SES_FROM,
    Destination: { ToAddresses: [to] },
    Content: { Simple: { Subject: { Data: subject },
      Body: { Text: { Data: text } } } },
  });
  const { createHash, createHmac } = await import('node:crypto');
  const hash = (s) => createHash('sha256').update(s).digest('hex');
  const hmac = (k, s) => createHmac('sha256', k).update(s).digest();
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const date = amzDate.slice(0, 8);
  const canonical = ['POST', '/v2/email/outbound-emails', '',
    `content-type:application/json\nhost:${host}\n`
      + `x-amz-date:${amzDate}\n`,
    'content-type;host;x-amz-date', hash(body)].join('\n');
  const scope = `${date}/${region}/ses/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope,
    hash(canonical)].join('\n');
  const kDate = hmac('AWS4' + vars.SES_SECRET_ACCESS_KEY, date);
  const kRegion = hmac(kDate, region);
  const kService = hmac(kRegion, 'ses');
  const kSigning = hmac(kService, 'aws4_request');
  const signature = createHmac('sha256', kSigning)
    .update(toSign).digest('hex');
  const r = await fetch(`https://${host}/v2/email/outbound-emails`, {
    method: 'POST',
    headers: { 'content-type': 'application/json',
      'x-amz-date': amzDate,
      authorization: `AWS4-HMAC-SHA256 `
        + `Credential=${vars.SES_ACCESS_KEY_ID}/${scope}, `
        + `SignedHeaders=content-type;host;x-amz-date, `
        + `Signature=${signature}` },
    body,
  });
  if (!r.ok) return { sent: false, via: 'ses',
    error: `ses refused: ${r.status}` };
  return { sent: true, via: 'ses' };
}

export function issueReset(db, principal, channel, createdBy) {
  const token = randToken(32);
  db.prepare(`insert into password_resets (token_hash,
    principal_id, channel, created_by, created_at, expires_at)
    values (?, ?, ?, ?, ?, ?)`)
    .run(sha256hex(token), principal.id, channel, createdBy,
      nowS(), nowS() + RESET_TTL_S);
  audit(db, { principalId: principal.id, kind: 'password-reset',
    outcome: 'issued', detail: `channel=${channel}` });
  return `${ISSUER}/reset?token=${token}`;
}

export async function requestEmailReset(c, username) {
  // generic outcome either way: no account enumeration
  const principal = principalByUsername(c.db, username);
  if (!principal || principal.disabled_at || !principal.email
      || !principal.email_verified_at)
    return { sent: false, reason: 'no-verified-email' };
  if (isSuppressed(c.db, principal.email)) {
    audit(c.db, { principalId: principal.id,
      kind: 'password-reset', outcome: 'email-suppressed',
      detail: 'bounce/complaint suppression' });
    return { sent: false, via: 'suppressed',
      reason: 'suppressed' };
  }
  const link = issueReset(c.db, principal, 'email', 'self');
  const mail = await sendMail(c.vars, { to: principal.email,
    subject: 'casuconsulto password reset',
    text: `reset your password (link expires in 1 hour, `
      + `single use):\n${link}\n\nif you did not ask for this, `
      + `ignore it; your password is unchanged.` });
  audit(c.db, { principalId: principal.id, kind: 'password-reset',
    outcome: mail.sent ? 'emailed' : 'email-failed',
    detail: mail.via });
  return mail;
}

export async function setEmail(c, principal, email) {
  if (isSuppressed(c.db, email))
    return { sent: false, via: 'suppressed',
      reason: 'suppressed' };
  const token = randToken(32);
  c.db.prepare('update principals set email = ?, '
    + 'email_verified_at = null where id = ?')
    .run(email, principal.id);
  c.db.prepare(`insert into email_verifications (token_hash,
    principal_id, email, created_at, expires_at)
    values (?, ?, ?, ?, ?)`)
    .run(sha256hex(token), principal.id, email, nowS(),
      nowS() + VERIFY_TTL_S);
  const link = `${ISSUER}/verify-email?token=${token}`;
  const mail = await sendMail(c.vars, { to: email,
    subject: 'verify your casuconsulto email',
    text: `confirm this email for password recovery `
      + `(expires in 24 hours):\n${link}` });
  audit(c.db, { principalId: principal.id, kind: 'email',
    outcome: mail.sent ? 'verify-sent' : 'verify-unsent',
    detail: mail.via });
  return mail;
}

export function verifyEmail(db, token) {
  const row = db.prepare(`select * from email_verifications
    where token_hash = ? and used_at is null and expires_at > ?`)
    .get(sha256hex(token || ''), nowS());
  if (!row) return false;
  db.prepare('update email_verifications set used_at = ? '
    + 'where token_hash = ?').run(nowS(), row.token_hash);
  db.prepare(`update principals set email_verified_at = ?
    where id = ? and email = ?`)
    .run(nowS(), row.principal_id, row.email);
  audit(db, { principalId: row.principal_id, kind: 'email',
    outcome: 'verified' });
  return true;
}

export async function consumeReset(db, token, newPasswordHash) {
  const row = db.prepare(`select * from password_resets
    where token_hash = ? and used_at is null and expires_at > ?`)
    .get(sha256hex(token || ''), nowS());
  if (!row) return false;
  db.prepare('update password_resets set used_at = ? '
    + 'where token_hash = ?').run(nowS(), row.token_hash);
  db.prepare('update principals set password_hash = ? where id = ?')
    .run(newPasswordHash, row.principal_id);
  // sessions revoked on reset, all of them
  db.prepare('delete from sessions where principal_id = ?')
    .run(row.principal_id);
  db.prepare('delete from access_tokens where principal_id = ?')
    .run(row.principal_id);
  const p = db.prepare('select username from principals where id = ?')
    .get(row.principal_id);
  if (p) db.prepare('delete from login_attempts where key like ?')
    .run(`${p.username.toLowerCase()}|%`);
  audit(db, { principalId: row.principal_id, kind: 'password-reset',
    outcome: 'consumed', detail: `channel=${row.channel}` });
  return true;
}

// network/bidipoqo request: recorded pending, oz approval is
// the identity decision, never automatic. approval issues a
// one-time link shown once for delivery through that channel.
export function recordResetRequest(db, { username, channel, note }) {
  const id = newId('rr');
  db.prepare(`insert into reset_requests (id, username, channel,
    note, created_at) values (?, ?, ?, ?, ?)`)
    .run(id, String(username || ''), channel,
      note ? String(note).slice(0, 300) : null, nowS());
  audit(db, { kind: 'password-reset', outcome: 'requested',
    detail: `channel=${channel} user=${username}` });
  return id;
}
export function decideResetRequest(db, id, approve, decidedBy) {
  const row = db.prepare('select * from reset_requests where id = ?')
    .get(id);
  if (!row || row.status !== 'pending') return null;
  db.prepare(`update reset_requests set status = ?,
    decided_by = ?, decided_at = ? where id = ?`)
    .run(approve ? 'approved' : 'denied', decidedBy, nowS(), id);
  audit(db, { kind: 'password-reset',
    outcome: approve ? 'request-approved' : 'request-denied',
    detail: `channel=${row.channel} user=${row.username}` });
  if (!approve) return { denied: true };
  const principal = principalByUsername(db, row.username);
  if (!principal) return { denied: true, reason: 'no such user' };
  return { link: issueReset(db, principal, row.channel, decidedBy) };
}
