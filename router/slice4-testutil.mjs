// slice 4 parity harness: run the python tenant being ported
// on an ephemeral loopback port with fixture env, drive the
// same requests at it and at the bun module handler, compare
// status + body (volatile ids/timestamps normalized by the
// caller). the python driver string is test scaffolding only —
// it imports the tenant's existing code, ships nowhere, and
// dies with the python host in slice 6.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export function tmpDir(label) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `slice4-${label}-`));
}

const DRIVER = `
import os, sys, json
sys.path.insert(0, os.environ['PY_TENANT_DIR'])
mod = __import__(os.environ.get('PY_TENANT_MOD', 'app'))
from http.server import ThreadingHTTPServer
srv = ThreadingHTTPServer(('127.0.0.1', 0), mod.Handler)
print(srv.server_address[1], flush=True)
srv.serve_forever()
`;

// opts: {dir, mod='app', env={}} -> {base, stop}
export async function startPythonTenant({ dir, mod = 'app', env = {} }) {
  const proc = spawn('python3', ['-c', DRIVER], {
    env: { ...process.env, ...env, PY_TENANT_DIR: dir, PY_TENANT_MOD: mod },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  proc.stderr.on('data', (d) => { err += d; });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d;
      const line = buf.split('\n')[0].trim();
      if (/^\d+$/.test(line)) resolve(Number(line));
    });
    proc.on('exit', (code) =>
      reject(new Error(`python tenant exited ${code}: ${err}`)));
    setTimeout(() => reject(new Error(`python tenant start timeout: ${err}`)),
      15000);
  });
  return { base: `http://127.0.0.1:${port}`,
    stop: () => proc.kill('SIGKILL') };
}

// one request against both surfaces. pyPath is the path the
// python tenant sees (tenant-prefixed), jsPath the stripped
// path the module handler sees. returns {py, js} each
// {status, headers, text, json}.
export async function both(pyBase, handler, ctx, spec) {
  const { method = 'GET', pyPath, jsPath, body } = spec;
  const headers = { connection: 'close', ...(spec.headers || {}) };
  const init = { method, headers,
    body: body === undefined ? undefined
      : typeof body === 'string' ? body : JSON.stringify(body) };
  if (body !== undefined && typeof body !== 'string'
      && !headers['content-type'])
    init.headers = { ...headers, 'content-type': 'application/json' };
  const pyRes = await fetch(pyBase + pyPath, { ...init, redirect: 'manual' });
  const pyText = await pyRes.text();
  const jsRes = await handler(
    new Request('http://modules.local' + jsPath, init), ctx);
  const jsText = await jsRes.text();
  const pack = (status, hdrs, text) => ({ status, headers: hdrs, text,
    json: () => JSON.parse(text) });
  return { py: pack(pyRes.status, pyRes.headers, pyText),
    js: pack(jsRes.status, jsRes.headers, jsText) };
}

export function ctxFor(vars, env = 'prod') {
  return { tenant: 'test', env, vars, dataDir: null, secretDir: null,
    log: () => {}, accounting: () => ({}) };
}

// normalize volatile values for body comparison: uuids, iso
// timestamps, epoch-ish numbers named in keys the caller lists.
export function normalize(text) {
  return text
    .replace(/\b(dsc|drf)_[0-9a-f]+\b/g, '$1_<id>')
    .replace(/("draft_key": ")[^"]+"/g, '$1<key>"')
    .replace(/(\?key=)[A-Za-z0-9_-]+/g, '$1<key>')
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
      '<uuid>')
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:?\d{2})?/g,
      '<ts>')
    .replace(/\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/g, '<ts>');
}

const ASGI_DRIVER = `
import os, sys
sys.path.insert(0, os.environ['PY_TENANT_DIR'])
mod = __import__(os.environ.get('PY_TENANT_MOD', 'app'))
import uvicorn
config = uvicorn.Config(mod.app, host='127.0.0.1', port=0,
                        log_level='error')
srv = uvicorn.Server(config)
import asyncio
async def main():
    task = asyncio.create_task(srv.serve())
    while not srv.started:
        await asyncio.sleep(0.05)
    print(srv.servers[0].sockets[0].getsockname()[1], flush=True)
    await task
asyncio.run(main())
`;

// fastapi tenant variant: opts {dir, mod, env, python}
export async function startPythonAsgi({ dir, mod = 'app', env = {},
                                        python = 'python3' }) {
  const proc = spawn(python, ['-c', ASGI_DRIVER], {
    env: { ...process.env, ...env, PY_TENANT_DIR: dir,
      PY_TENANT_MOD: mod },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let err = '';
  proc.stderr.on('data', (d) => { err += d; });
  const port = await new Promise((resolve, reject) => {
    let buf = '';
    proc.stdout.on('data', (d) => {
      buf += d;
      const line = buf.split('\n')[0].trim();
      if (/^\d+$/.test(line)) resolve(Number(line));
    });
    proc.on('exit', (code) =>
      reject(new Error(`asgi tenant exited ${code}: ${err}`)));
    setTimeout(() => reject(
      new Error(`asgi tenant start timeout: ${err}`)), 20000);
  });
  return { base: `http://127.0.0.1:${port}`,
    stop: () => proc.kill('SIGKILL') };
}
