// tacitus minter api tests (oz, 2027-01-02).
import { describe, expect, test } from 'bun:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import handler from './index.js';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-minter-'));
const ctx = {
  vars: { AUTH_RP_ID: 'auth.casuconsulto.click',
    AUTH_ORIGIN: 'https://auth.casuconsulto.click' },
  dataDir: path.join(dir, 'data'),
  secretDir: path.join(dir, 'secrets'),
  env: 'prod', log: () => {},
};
const req = (p, opts = {}) => new Request(
  `https://auth.casuconsulto.click${p}`, opts);
const mint = (sub, body, token) => handler(req(`/api/mint/${sub}`, {
  method: 'POST',
  headers: { 'content-type': 'application/json',
    ...(token ? { authorization: `Bearer ${token}` } : {}) },
  body: JSON.stringify(body),
}), ctx);
let tacitusToken = '';
let mintedSecret = '';

describe('tacitus minter api', () => {
  test('setup oz; no-token refused; tacitus bootstrapped', async () => {
    await handler(req('/healthz'), ctx);
    const boot = fs.readFileSync(path.join(
      dir, 'secrets', 'bootstrap-token.txt'), 'utf8').trim();
    const r = await handler(req('/setup', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ token: boot, username: 'oz',
        display: 'oz', password: 'correct horse battery' }).toString(),
    }), ctx);
    expect(r.status).toBe(303);
    const denied = await mint('token', { principal: 'x',
      scopes: ['progress:report'], instruction_ref: 'test' });
    expect(denied.status).toBe(401);
    const file = path.join(dir, 'secrets', 'tacitus-auth-token');
    tacitusToken = fs.readFileSync(file, 'utf8').trim();
    expect(tacitusToken.length).toBeGreaterThan(20);
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const list = await handler(req('/api/mint/list', {
      headers: { authorization: `Bearer ${tacitusToken}` } }), ctx);
    expect(list.status).toBe(200);
    const body = await list.json();
    const tac = body.principals.find((p) => p.display === 'tacitus');
    expect(tac.kind).toBe('service');
    expect(tac.roles).toContain('admin');
    expect(tac.scopes).toContain('*:*');
    expect(JSON.stringify(body)).not.toContain(tacitusToken);
  });

  test('missing instruction_ref and *:* refused', async () => {
    let r = await mint('token', { principal: 'x',
      scopes: ['progress:report'] }, tacitusToken);
    expect(r.status).toBe(400);
    r = await mint('token', { principal: 'x', scopes: ['*:*'],
      instruction_ref: 'oz test 2027-01-02' }, tacitusToken);
    expect(r.status).toBe(400);
    r = await mint('client', { client_id: 'evil', name: 'evil',
      redirect_uris: ['https://evil.example/cb'], scopes: ['*:*'],
      instruction_ref: 'oz test' }, tacitusToken);
    expect(r.status).toBe(400);
  });

  test('mint token, userinfo validates, audit has ref not secret',
    async () => {
      const r = await mint('token', { principal: 'progress-producer',
        scopes: ['progress:report', 'progress:read'],
        destination: 'file:~/.config/casu/progress-api-token',
        instruction_ref: 'oz ruling 2027-01-02 minter' },
        tacitusToken);
      expect(r.status).toBe(200);
      const body = await r.json();
      mintedSecret = body.secret;
      expect(body.scopes).toEqual(
        ['progress:report', 'progress:read']);
      const ui = await handler(req('/userinfo', {
        headers: { authorization: `Bearer ${mintedSecret}` } }), ctx);
      expect(ui.status).toBe(200);
      const info = await ui.json();
      expect(info.name).toBe('progress-producer');
      expect(info.scope).toContain('progress:report');
      const { Database } = await import('bun:sqlite');
      const db = new Database(path.join(dir, 'data', 'auth.db'));
      const rows = db.prepare(
        "select detail from audit where kind = 'mint-api'").all();
      const text = rows.map((x) => x.detail).join('\n');
      expect(text).toContain('oz ruling 2027-01-02 minter');
      expect(text).toContain('progress-api-token');
      expect(text).not.toContain(mintedSecret);
      expect(text).not.toContain(tacitusToken);
      db.close();
    });

  test('wrong-scope token cannot mint; grant + revoke work',
    async () => {
      const denied = await mint('token', { principal: 'y',
        scopes: ['progress:read'], instruction_ref: 'oz test' },
        mintedSecret);
      expect(denied.status).toBe(403);
      let r = await mint('grant', { principal: 'corebump-operator',
        create_service: true, scopes: ['harness:inference:use'],
        instruction_ref: 'oz ruling 2027-01-02' }, tacitusToken);
      expect(r.status).toBe(200);
      const list = await (await handler(req('/api/mint/list', {
        headers: { authorization: `Bearer ${tacitusToken}` } }),
        ctx)).json();
      const tok = list.tokens.find(
        (t) => t.principal === 'progress-producer');
      r = await mint('revoke', { kind: 'token', id: tok.id,
        instruction_ref: 'oz test revoke' }, tacitusToken);
      expect(r.status).toBe(200);
      const ui = await handler(req('/userinfo', {
        headers: { authorization: `Bearer ${mintedSecret}` } }), ctx);
      expect(ui.status).toBe(401);
    });
});
