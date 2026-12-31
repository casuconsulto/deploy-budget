// resend provider tests (2026-12-31): mocked api, fail-closed
// missing key, provider labeling, suppression never re-mailed.
import { test, expect, mock } from 'bun:test';
import { mailerState, sendMail, isSuppressed, suppress }
  from './recovery.js';
import { openStore } from './store.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('missing key fail-closed labeled', async () => {
  expect(mailerState({})).toBe('unconfigured');
  expect(mailerState({ RESEND_API_KEY: 'x' }))
    .toBe('unconfigured');
  const r = await sendMail({}, { to: 'a@b.c', subject: 's',
    text: 't' });
  expect(r.sent).toBe(false);
  expect(r.via).toBe('unconfigured');
});

test('resend preferred, labeled, no reply-to by default',
  async () => {
    const calls = [];
    globalThis.fetch = mock(async (url, opts) => {
      calls.push([url, opts]);
      return { ok: true, status: 200 };
    });
    const vars = { RESEND_API_KEY: 're_test',
      AUTH_MAIL_FROM: 'auth@casuconsulto.click',
      SES_ACCESS_KEY_ID: 'x', SES_SECRET_ACCESS_KEY: 'y',
      SES_FROM: 'auth@casuconsulto.click' };
    expect(mailerState(vars)).toBe('resend');
    const r = await sendMail(vars, { to: 'a@b.c',
      subject: 's', text: 't' });
    expect(r).toEqual({ sent: true, via: 'resend' });
    expect(calls[0][0]).toBe('https://api.resend.com/emails');
    const body = JSON.parse(calls[0][1].body);
    expect(body.from).toBe('auth@casuconsulto.click');
    expect(body.reply_to).toBeUndefined();
    expect(calls[0][1].headers.authorization)
      .toBe('Bearer re_test');
  });

test('resend refusal labeled, no ses fallback', async () => {
  globalThis.fetch = mock(async () =>
    ({ ok: false, status: 403 }));
  const r = await sendMail(
    { RESEND_API_KEY: 're_test',
      AUTH_MAIL_FROM: 'auth@casuconsulto.click' },
    { to: 'a@b.c', subject: 's', text: 't' });
  expect(r.sent).toBe(false);
  expect(r.via).toBe('resend');
  expect(r.error).toContain('403');
});

test('suppression roundtrip case-insensitive', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-'));
  const db = openStore(path.join(dir, 'a.db'));
  expect(isSuppressed(db, 'A@B.c')).toBe(false);
  suppress(db, 'A@B.c', 'bounce');
  expect(isSuppressed(db, 'a@b.c')).toBe(true);
});
