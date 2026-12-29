// slice 4 parity: switch-writer bun module vs
// service/switch_writer.py, same request sequence against
// separate fixture dbs.
import { test, expect, beforeAll, afterAll } from 'bun:test';
import fs from 'node:fs';
import path from 'node:path';
import handler from './modules/switch-writer/index.js';
import { startPythonTenant, both, ctxFor, tmpDir, normalize }
  from './slice4-testutil.mjs';

const HERE = path.dirname(new URL(import.meta.url).pathname);
let py, ctx;
const auth = { authorization: 'Bearer fixture-token' };

beforeAll(async () => {
  const pyDir = tmpDir('switch-py'), jsDir = tmpDir('switch-js');
  for (const d of [pyDir, jsDir])
    fs.writeFileSync(path.join(d, '.env'),
      'BUDGET_TOKEN=fixture-token\nBACKUP_KEY=must-not-leak\n');
  py = await startPythonTenant({ dir: path.join(HERE, '..', 'service'),
    mod: 'switch_writer',
    env: { BUDGET_DB: path.join(pyDir, 'budget.db'),
      BUDGET_TOKEN_FILE: path.join(pyDir, '.env') } });
  ctx = ctxFor({ BUDGET_DB: path.join(jsDir, 'budget.db'),
    BUDGET_TOKEN_FILE: path.join(jsDir, '.env') });
});
afterAll(() => py.stop());

async function parity(spec) {
  const { py: p, js: j } = await both(py.base, handler, ctx, {
    ...spec,
    pyPath: '/switch-writer' + spec.jsPath,
  });
  expect(j.status).toBe(p.status);
  expect(normalize(j.text)).toBe(normalize(p.text));
  return j;
}

test('health + mode default + refusals', async () => {
  await parity({ jsPath: '/health' });
  await parity({ jsPath: '/switch/blog/mode' });
  await parity({ jsPath: '/switch/Bad_Slug/mode' });
  await parity({ jsPath: '/nope' });
  await parity({ jsPath: '/switch' });
  await parity({ jsPath: '/switch', headers:
    { authorization: 'Bearer wrong' } });
  await parity({ jsPath: '/switch', headers: auth });
  await parity({ jsPath: '/switch/blog', headers: auth });
});

test('flip + ledger shape + validation', async () => {
  await parity({ method: 'POST', jsPath: '/switch/blog', headers: auth,
    body: { mode: 'preview' } });
  await parity({ method: 'POST', jsPath: '/switch/blog', headers: auth,
    body: { mode: 'sideways', reason: 'r', updated_by: 'oz' } });
  await parity({ method: 'POST', jsPath: '/switch/blog', headers: auth,
    body: { mode: 'preview', reason: 'parity', updated_by: 'oz' } });
  await parity({ jsPath: '/switch/blog/mode' });
  await parity({ jsPath: '/switch/blog', headers: auth });
  await parity({ jsPath: '/switch', headers: auth });
  await parity({ method: 'POST', jsPath: '/switch/blog',
    body: { mode: 'prod', reason: 'r', updated_by: 'oz' } });
  await parity({ method: 'POST', jsPath: '/switch/blog', headers: auth,
    body: 'not json' });
});
