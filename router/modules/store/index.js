// store module: /admin/store sqlite explorer (enricher spec).
// own module, separate from admin. phpmyadmin is the prior art
// (oz, 2026-12-30): tables/columns are discovered live from the
// sqlite schema (sqlite_master + pragma table_info), never gated
// by declaration. manifest store:{db,tables:[{name,writable}]}
// writable}]} survives only as a writable opt-in overlay.
// authenticated admin sees all tables, all columns, all rows as
// stored — hashes/ciphertext visible as stored values, no
// decrypt/reveal machinery (oz, 2026-12-30). read-only default;
// mutations audited, values never logged.
import { Database } from 'bun:sqlite';
import fs from 'node:fs';
import { page, chrome, esc, audit, guard, mountUrl }
  from '../_shared/admin.js';
import { discoverStores } from '../_shared/discover.js';

const ident = (s) => '"' + String(s).replace(/"/g, '""') + '"';

// every module enrolled (oz 2026-12-31): stores discovered in
// prod data_dir + declared/var paths; ?db=<id> selects by exact
// id match against the discovered list (never a raw path).
// discovered sqlite is read-only; writable is declared overlay
// on the declared db only. json/jsonl view read-only, capped;
// secret-shaped filenames withheld from content view.
function storesOf(ctx, property) {
  const m = ctx.manifestOf(property);
  if (!m) return null;
  return { manifest: m, stores: discoverStores(m, property) };
}

export default async function handler(req, ctx) {
  const url = new URL(req.url);
  const property = ctx.property || url.searchParams.get('property');
  const g = await guard(req, ctx, 'store',
    'estate:store:read', 'estate:store:write');
  if (g.response) return g.response;
  const session = g.session;
  if (!property) {
    const props = ctx.manifests()
      .map((m) => `<li><a href="${mountUrl('store', m.name)}">${esc(m.name)}</a>${m.store ? ' ◆ declared store' : ' ▸ discovered'}</li>`)
      .join('');
    return page('datastore', chrome(null, 'store',
      `<p>select property (${ctx.manifests().length} enrolled)</p><ul>${props}</ul>`));
  }
  const found = storesOf(ctx, property);
  if (!found)
    return page('datastore', chrome(property, 'store',
      `<p>✗ unknown property ${esc(property)}</p>`), 404);
  const { manifest, stores } = found;
  const wantDb = url.searchParams.get('db');
  const wantFile = url.searchParams.get('file');
  const tableName0 = url.searchParams.get('table');
  const hasDeclaredDb = stores.some((s) => s.declared
    && s.kind === 'sqlite' && !s.missing);
  if (!wantDb && !wantFile && !tableName0 && req.method === 'GET'
      && !hasDeclaredDb) {
    const rows = stores.map((s) => {
      const link = s.missing ? esc(s.label)
        : `<a href="${mountUrl('store', property,
            s.kind === 'sqlite' ? { db: s.id } : { file: s.id })}">${esc(s.label)}</a>`;
      return `<tr><td>${link}</td><td>${esc(s.kind)}</td>`
        + `<td>${s.declared ? 'declared' : 'discovered'}</td>`
        + `<td>${s.missing ? '✗ missing on disk' : s.size + ' bytes'}</td>`
        + `<td>${s.withheld ? '🔒 content withheld (secret-shaped name)' : s.kind === 'sqlite' && s.declared ? '✎ declared overlay' : '🔒 read-only'}</td></tr>`;
    }).join('');
    return page('datastore', chrome(property, 'store',
      stores.length
        ? `<table><tr><th>store</th><th>kind</th><th>source</th><th>size</th><th>access</th></tr>${rows}</table>`
        : '<p>no sqlite/json stores discovered in prod data dir</p>'));
  }
  if (wantFile) {
    const f = stores.find((s) => s.id === wantFile
      && s.kind !== 'sqlite');
    if (!f) return page('datastore', chrome(property, 'store',
      '<p>✗ no such discovered file</p>'), 404);
    if (f.withheld) return page('datastore', chrome(property,
      'store', '<p>🔒 content withheld: secret-shaped filename</p>'), 403);
    let text;
    try {
      const raw = fs.readFileSync(f.path, 'utf8');
      text = f.kind === 'json'
        ? JSON.stringify(JSON.parse(raw), null, 1)
        : raw.split('\n').slice(0, 200).join('\n');
    } catch (e) {
      return page('datastore', chrome(property, 'store',
        `<p>✗ unreadable: ${esc(e.message)}</p>`), 502);
    }
    const capped = text.slice(0, 262144);
    return page(`datastore ${f.label}`, chrome(property, 'store',
      `<h2><code>${esc(f.label)}</code> <span class="muted">${esc(f.kind)} 🔒 read-only${text.length > capped.length ? ', first 256kb' : ''}</span></h2><pre>${esc(capped)}</pre>`));
  }
  const sel = wantDb
    ? stores.find((s) => s.id === wantDb && s.kind === 'sqlite')
    : stores.find((s) => s.kind === 'sqlite' && !s.missing);
  if (!sel)
    return page('datastore', chrome(property, 'store',
      '<p>✗ no such discovered sqlite store</p>'), 404);
  if (sel.missing)
    return page('datastore', chrome(property, 'store',
      `<p>✗ declared store missing on disk: <code>${esc(sel.label)}</code></p>`), 502);
  let db;
  try { db = new Database(sel.path, { readonly: !sel.declared }); }
  catch (e) {
    return page('datastore', chrome(property, 'store',
      `<p>✗ store unavailable: ${esc(e.message)}</p>`), 502);
  }
  try {
    // discovered schema is the source of tables; declared entries
    // are only the writable opt-in overlay; nothing is hidden.
    const overlay = new Map(sel.declared
      ? (manifest.store?.tables || []).map((t) => [t.name, t])
      : []);
    const discovered = db.query(
      `SELECT name, type FROM sqlite_master
       WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'
       ORDER BY type, name`).all()
      .map((r) => ({ name: r.name, kind: r.type,
        writable: Boolean(overlay.get(r.name)?.writable) }));
    const tableName = url.searchParams.get('table');
    if (req.method === 'POST') {
      const form = await req.formData();
      const action = form.get('action');
      const t = discovered.find((x) => x.name === form.get('table'));
      if (!t?.writable)
        return page('datastore', chrome(property, 'store',
          '<p>✗ table is read-only</p>'), 403);
      const pk = form.get('pk'), pkVal = form.get('pk_value');
      if (action === 'delete-row') {
        db.query(`DELETE FROM ${ident(t.name)} WHERE ${ident(pk)}=?`)
          .run(pkVal);
        audit(ctx, { surface: 'store', property, action,
          principal_id: session.principal_id,
          table: t.name, pk: String(pkVal) });
      } else if (action === 'update-cell') {
        const col = form.get('column');
        db.query(`UPDATE ${ident(t.name)} SET ${ident(col)}=? WHERE ${ident(pk)}=?`)
          .run(form.get('value'), pkVal);
        audit(ctx, { surface: 'store', property, action,
          principal_id: session.principal_id,
          table: t.name, column: col, pk: String(pkVal) });
      }
      return new Response(null, { status: 303, headers: {
        location: mountUrl('store', property, { db: sel.id, table: t.name }) } });
    }
    if (!tableName) {
      const rows = discovered.map((t) => {
        let count = '?';
        try {
          count = db.query(`SELECT COUNT(*) c FROM ${ident(t.name)}`)
            .get().c;
        } catch { count = 'missing'; }
        const ncols = db.query(`PRAGMA table_info(${ident(t.name)})`)
          .all().length;
        return `<tr><td><a href="${mountUrl('store', property, { db: sel.id, table: t.name })}">${esc(t.name)}</a></td>`
          + `<td>${esc(t.kind)}</td><td>${ncols}</td><td>${count}</td>`
          + `<td>${t.writable ? '✎ writable' : '🔒 read-only'}</td></tr>`;
      }).join('');
      const switcher = stores.length > 1
        ? `<p>stores: ${stores.map((s) => s.missing ? esc(s.label)
            : `<a href="${mountUrl('store', property, s.kind === 'sqlite' ? { db: s.id } : { file: s.id })}">${s.id === sel.id ? '▸ ' : ''}${esc(s.label)}</a>`).join(' · ')}</p>` : '';
      return page('datastore', chrome(property, 'store',
        switcher + `<table><tr><th>table</th><th>kind</th><th>columns</th><th>rows</th><th>access</th></tr>${rows}</table>`));
    }
    const t = discovered.find((x) => x.name === tableName);
    if (!t) return page('datastore', chrome(property, 'store',
      '<p>✗ no such table in discovered schema</p>'), 404);
    const cols = db.query(`PRAGMA table_info(${ident(t.name)})`).all();
    const visible = cols; // all columns, as stored (oz, 2026-12-30)
    const pk = cols.find((c) => c.pk)?.name || visible[0]?.name;
    const schema = cols.map((c) =>
      `<tr><td><code>${esc(c.name)}</code></td>`
      + `<td>${esc(c.type)}</td><td>${c.pk ? 'pk' : ''}${c.notnull ? ' not-null' : ''}</td></tr>`).join('');
    const pageN = Math.max(0, Number(url.searchParams.get('page') || 0));
    const selCols = visible.map((c) => ident(c.name)).join(',');
    const rows = db.query(
      `SELECT ${selCols} FROM ${ident(t.name)} LIMIT 50 OFFSET ?`)
      .all(pageN * 50);
    const head = visible.map((c) => `<th>${esc(c.name)}</th>`).join('')
      + (t.writable ? '<th>actions</th>' : '');
    const body = rows.map((r) => '<tr>' + visible.map((c) => {
      const v = r[c.name];
      const text = v === null ? '∅' : String(v).slice(0, 200);
      return `<td>${esc(text)}</td>`;
    }).join('') + (t.writable
      ? `<td><form method="post"><input type="hidden" name="action" value="delete-row">`
        + `<input type="hidden" name="table" value="${esc(t.name)}">`
        + `<input type="hidden" name="pk" value="${esc(pk)}">`
        + `<input type="hidden" name="pk_value" value="${esc(r[pk])}">`
        + `<input type="hidden" name="csrf" value="${esc(session.csrf)}">`
        + `<button>delete row</button></form></td>` : '') + '</tr>').join('');
    const pager = `<p>${pageN > 0
      ? `<a href="${mountUrl('store', property, { db: sel.id, table: t.name, page: pageN - 1 })}">← prev</a> ` : ''}`
      + `page ${pageN + 1} ${rows.length === 50
        ? `<a href="${mountUrl('store', property, { db: sel.id, table: t.name, page: pageN + 1 })}">next →</a>` : ''}</p>`;
    return page(`datastore ${t.name}`, chrome(property, 'store',
      `<h2>${esc(t.name)} <span class="muted">${t.writable ? '✎ writable' : '🔒 read-only'}</span></h2>`
      + `<h3>schema</h3><table><tr><th>column</th><th>type</th><th></th></tr>${schema}</table>`
      + `<h3>rows</h3>${pager}<table><tr>${head}</tr>${body}</table>${pager}`));
  } finally { try { db.close(); } catch {} }
}
