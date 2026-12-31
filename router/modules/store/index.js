// store module: /admin/store sqlite explorer (enricher spec).
// own module, separate from admin. phpmyadmin is the prior art
// (oz, 2026-12-30): tables/columns are discovered live from the
// sqlite schema (sqlite_master + pragma table_info), never gated
// by declaration. manifest store:{db,tables:[{name,writable,
// hide_columns}]} survives only as a safety overlay: writable
// opt-in per table, hide_columns never displayed (token hashes,
// paste bodies). read-only default; mutations audited, values
// never logged.
import { Database } from 'bun:sqlite';
import path from 'node:path';
import { authed, login, loginForm, page, chrome, esc, audit }
  from '../_shared/admin.js';

const ident = (s) => '"' + String(s).replace(/"/g, '""') + '"';

function openStore(ctx, property) {
  const m = ctx.manifestOf(property);
  if (!m?.store) return null;
  const ecfg = m.envs?.prod || {};
  const fmt = { data_dir: ecfg.data_dir || '', tenant: property, env: 'prod' };
  const dbPath = String(m.store.db || '{data_dir}/store.db')
    .replace(/\{(\w+)\}/g, (_, n) => fmt[n] ?? '');
  return { manifest: m, db: new Database(dbPath, { readonly: false }),
    dbPath };
}

export default async function handler(req, ctx) {
  const url = new URL(req.url);
  const property = ctx.property || url.searchParams.get('property');
  const back = url.pathname + url.search;
  if (!authed(req, ctx)) {
    if (req.method === 'POST') return login(req, ctx, back);
    return page('datastore', chrome(property, 'store',
      `<p>oz session required</p>${loginForm(back)}`), 401);
  }
  if (!property) {
    const props = ctx.manifests().filter((m) => m.store)
      .map((m) => `<li><a href="/admin/store?property=${esc(m.name)}">${esc(m.name)}</a></li>`)
      .join('');
    return page('datastore', chrome(null, 'store',
      `<p>select property</p><ul>${props || '<li>none with a store db</li>'}</ul>`));
  }
  let opened;
  try { opened = openStore(ctx, property); }
  catch (e) {
    return page('datastore', chrome(property, 'store',
      `<p>✗ store unavailable: ${esc(e.message)}</p>`), 502);
  }
  if (!opened)
    return page('datastore', chrome(property, 'store',
      `<p>✗ ${esc(property)} has no store db</p>`), 404);
  const { manifest, db } = opened;
  try {
    // discovered schema is the source of tables; declared entries
    // are only the writable/hide_columns safety overlay.
    const overlay = new Map((manifest.store.tables || [])
      .map((t) => [t.name, t]));
    const discovered = db.query(
      `SELECT name, type FROM sqlite_master
       WHERE type IN ('table','view') AND name NOT LIKE 'sqlite_%'
       ORDER BY type, name`).all()
      .map((r) => ({ name: r.name, kind: r.type,
        writable: Boolean(overlay.get(r.name)?.writable),
        hide_columns: overlay.get(r.name)?.hide_columns || [] }));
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
          table: t.name, pk: String(pkVal) });
      } else if (action === 'update-cell') {
        const col = form.get('column');
        if ((t.hide_columns || []).includes(col))
          return page('datastore', chrome(property, 'store',
            '<p>✗ column hidden</p>'), 403);
        db.query(`UPDATE ${ident(t.name)} SET ${ident(col)}=? WHERE ${ident(pk)}=?`)
          .run(form.get('value'), pkVal);
        audit(ctx, { surface: 'store', property, action,
          table: t.name, column: col, pk: String(pkVal) });
      }
      return new Response(null, { status: 303, headers: {
        location: `/admin/store?property=${encodeURIComponent(property)}&table=${encodeURIComponent(t.name)}` } });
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
        return `<tr><td><a href="/admin/store?property=${esc(property)}&table=${esc(t.name)}">${esc(t.name)}</a></td>`
          + `<td>${esc(t.kind)}</td><td>${ncols}</td><td>${count}</td>`
          + `<td>${t.writable ? '✎ writable' : '🔒 read-only'}</td></tr>`;
      }).join('');
      return page('datastore', chrome(property, 'store',
        `<table><tr><th>table</th><th>kind</th><th>columns</th><th>rows</th><th>access</th></tr>${rows}</table>`));
    }
    const t = discovered.find((x) => x.name === tableName);
    if (!t) return page('datastore', chrome(property, 'store',
      '<p>✗ no such table in discovered schema</p>'), 404);
    const cols = db.query(`PRAGMA table_info(${ident(t.name)})`).all();
    const hide = new Set(t.hide_columns || []);
    const visible = cols.filter((c) => !hide.has(c.name));
    const pk = cols.find((c) => c.pk)?.name || visible[0]?.name;
    const schema = cols.map((c) =>
      `<tr><td><code>${esc(c.name)}</code>${hide.has(c.name) ? ' (hidden)' : ''}</td>`
      + `<td>${esc(c.type)}</td><td>${c.pk ? 'pk' : ''}${c.notnull ? ' not-null' : ''}</td></tr>`).join('');
    const pageN = Math.max(0, Number(url.searchParams.get('page') || 0));
    const sel = visible.map((c) => ident(c.name)).join(',');
    const rows = db.query(
      `SELECT ${sel} FROM ${ident(t.name)} LIMIT 50 OFFSET ?`)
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
        + `<button>delete row</button></form></td>` : '') + '</tr>').join('');
    const pager = `<p>${pageN > 0
      ? `<a href="/admin/store?property=${esc(property)}&table=${esc(t.name)}&page=${pageN - 1}">← prev</a> ` : ''}`
      + `page ${pageN + 1} ${rows.length === 50
        ? `<a href="/admin/store?property=${esc(property)}&table=${esc(t.name)}&page=${pageN + 1}">next →</a>` : ''}</p>`;
    return page(`datastore ${t.name}`, chrome(property, 'store',
      `<h2>${esc(t.name)} <span class="muted">${t.writable ? '✎ writable' : '🔒 read-only'}</span></h2>`
      + `<h3>schema</h3><table><tr><th>column</th><th>type</th><th></th></tr>${schema}</table>`
      + `<h3>rows</h3>${pager}<table><tr>${head}</tr>${body}</table>${pager}`));
  } finally { try { db.close(); } catch {} }
}
