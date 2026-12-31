// generic admin/datastore enrollment (oz 2026-12-31): every
// host-router module is wired into admin + datastore without a
// per-property declaration. datastore stores are discovered at
// request time from the property's prod data_dir (bounded scan)
// plus declared store.db and env-var paths pointing at data
// files; sqlite by header/ext, json/jsonl by ext. discovered
// stores are read-only — writable stays the declared overlay.
// secret-shaped filenames are listed, never content-viewed.
import fs from 'node:fs';
import path from 'node:path';

export const SECRET_NAME = /(token|secret|credential|password|passwd|private|api[-_]?key|\.env$)/i;
const SKIP_DIR = new Set(['node_modules', '.git', '__pycache__']);
const MAX_ENTRIES = 600;
const MAX_DEPTH = 3;

export function prodEnv(manifest) {
  return manifest?.envs?.prod || {};
}
export function expandPath(p, manifest, property) {
  const ecfg = prodEnv(manifest);
  const fmt = { data_dir: ecfg.data_dir || '', tenant: property,
    env: 'prod' };
  return String(p || '').replace(/\{(\w+)\}/g,
    (_, n) => fmt[n] ?? '');
}

function classify(p) {
  if (/-(wal|shm|journal)$/i.test(p)) return null;
  if (/\.(db|sqlite|sqlite3)$/i.test(p)) return 'sqlite';
  if (/\.jsonl$/i.test(p)) return 'jsonl';
  if (/\.json$/i.test(p)) return 'json';
  return null;
}
function isSqliteHeader(p) {
  try {
    const fd = fs.openSync(p, 'r');
    const buf = Buffer.alloc(16);
    const n = fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    return n >= 16 && buf.toString('latin1')
      .startsWith('SQLite format 3\0');
  } catch { return false; }
}

/** bounded recursive file listing under data_dir. */
export function listDataFiles(manifest, property) {
  const root = prodEnv(manifest).data_dir;
  const out = [];
  if (!root || !fs.existsSync(root)) return { root: root || null,
    files: out, truncated: false, missing: true };
  let truncated = false;
  const walk = (dir, depth) => {
    let names;
    try { names = fs.readdirSync(dir).sort(); } catch { return; }
    for (const name of names) {
      if (out.length >= MAX_ENTRIES) { truncated = true; return; }
      const p = path.join(dir, name);
      let st;
      try { st = fs.statSync(p); } catch { continue; }
      if (st.isDirectory()) {
        if (depth < MAX_DEPTH && !SKIP_DIR.has(name))
          walk(p, depth + 1);
      } else if (st.isFile()) {
        out.push({ path: p,
          rel: path.relative(root, p),
          size: st.size, mtime: st.mtime.toISOString() });
      }
    }
  };
  walk(root, 0);
  return { root, files: out, truncated, missing: false };
}

/** discovered stores for a property: [{id,kind,label,path,size,
 * declared,withheld}] — id is the rel label, resolved by exact
 * match against this list, never joined from user input. */
export function discoverStores(manifest, property) {
  const byPath = new Map();
  const add = (p, declared) => {
    if (!p) return;
    const kind = classify(p);
    if (!kind) return;
    let st = null;
    try { st = fs.statSync(p); } catch { /* declared-but-absent
      still listed so the gap is named, not hidden */ }
    if (!declared && !st?.isFile()) return;
    if (kind === 'sqlite' && st?.isFile() && !isSqliteHeader(p)
        && st.size > 0) return; // .db that is not sqlite: not a store
    const prev = byPath.get(p);
    byPath.set(p, { path: p, kind, declared: declared || !!prev?.declared,
      size: st?.size ?? null, missing: !st?.isFile() });
  };
  if (manifest?.store?.db)
    add(expandPath(manifest.store.db, manifest, property), true);
  for (const v of Object.values(prodEnv(manifest).vars || {}))
    if (typeof v === 'string' && /\.(db|sqlite|sqlite3|json|jsonl)$/i
        .test(v)) add(expandPath(v, manifest, property), false);
  const { root, files } = listDataFiles(manifest, property);
  for (const f of files) add(f.path, false);
  const stores = [...byPath.values()].map((s) => {
    const label = root && s.path.startsWith(root + path.sep)
      ? path.relative(root, s.path) : path.basename(s.path);
    return { ...s, id: label, label,
      withheld: s.kind !== 'sqlite' && SECRET_NAME.test(label) };
  });
  // declared sqlite first (back-compat default), then sqlite,
  // then json/jsonl, each by label.
  const rank = (s) => (s.declared && s.kind === 'sqlite' ? 0
    : s.kind === 'sqlite' ? 1 : 2);
  return stores.sort((a, b) => rank(a) - rank(b)
    || a.label.localeCompare(b.label));
}
