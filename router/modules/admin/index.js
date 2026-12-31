// admin module: /admin generic admin (enricher spec). own
// module, separate from store. property populates via vendored
// extension declared in its manifest admin.extension, loaded
// host-mediated (ctx.loadExtension); core chrome/auth/audit
// from _shared/admin.js. extension shape:
//   { sections: [{id, label, render(ctx) -> html,
//       actions: {name: async (ctx, form) -> string}}] }
// ctx for extension: {property, manifest, audit, esc, db()}
// db() opens the property's declared store db (or null).
import { Database } from 'bun:sqlite';
import { page, chrome, esc, audit, guard, mountUrl }
  from '../_shared/admin.js';
import { discoverStores, listDataFiles, prodEnv }
  from '../_shared/discover.js';

// generic admin (oz 2026-12-31): every module is enrolled by
// default — overview/operations/data from its manifest + prod
// data_dir; a vendored extension adds sections, never gates.
function genericSections(property, manifest) {
  const ops = (manifest.operations || []).map((o) =>
    typeof o === 'string' ? o
      : `${o.api?.method || ''} ${o.api?.path || o.name || ''}`.trim());
  const needs = (manifest.env_needs || []).map((n) =>
    `${n.name}${n.secret ? ' (secret)' : ''}${n.required ? ' required' : ''}`);
  const { root, files, truncated, missing } =
    listDataFiles(manifest, property);
  const stores = discoverStores(manifest, property);
  const kv = (k, v) => `<tr><th>${esc(k)}</th><td>${esc(v)}</td></tr>`;
  let h = '<section><h2>overview</h2><table>'
    + kv('hosts', (manifest.hosts || []).join(', ') || '—')
    + kv('paths', (manifest.paths || []).join(', ') || '—')
    + kv('isolation', `${manifest.isolation || '—'} / ${manifest.handler_style || '—'} cap ${manifest.cap_mb ?? '—'}mb`)
    + kv('data dir (prod)', root || '—')
    + kv('admin extension', manifest.admin?.extension || 'none — generic admin')
    + kv('notes', manifest.notes || '—')
    + '</table></section>';
  h += `<section><h2>operations (${ops.length})</h2>`
    + (ops.length ? `<ul>${ops.map((o) => `<li><code>${esc(o)}</code></li>`).join('')}</ul>` : '<p>none declared</p>')
    + '</section>';
  h += `<section><h2>env needs (names only)</h2>`
    + (needs.length ? `<ul>${needs.map((n) => `<li><code>${esc(n)}</code></li>`).join('')}</ul>` : '<p>none declared</p>')
    + '</section>';
  h += `<section><h2>datastore</h2>`
    + (stores.length
      ? `<ul>${stores.map((s) => `<li>${esc(s.kind)} <code>${esc(s.label)}</code>${s.declared ? ' declared' : ' discovered'}${s.missing ? ' ✗ missing on disk' : ''}</li>`).join('')}</ul>`
      : '<p>no sqlite/json stores discovered in prod data dir</p>')
    + `<p><a href="${mountUrl('store', property)}">datastore →</a></p></section>`;
  h += `<section><h2>data files (${files.length}${truncated ? '+, truncated' : ''})</h2>`
    + (missing ? '<p>✗ prod data dir missing on this host</p>'
      : files.length
        ? `<table><tr><th>file</th><th>bytes</th><th>modified</th></tr>${files.slice(0, 200).map((f) => `<tr><td><code>${esc(f.rel)}</code></td><td>${f.size}</td><td>${esc(f.mtime)}</td></tr>`).join('')}</table>${files.length > 200 ? `<p class="muted">first 200 of ${files.length}</p>` : ''}`
        : '<p>empty</p>')
    + '</section>';
  return h;
}

function extCtx(ctx, property) {
  const manifest = ctx.manifestOf(property);
  return { property, manifest, esc,
    audit: (entry) => audit(ctx, { surface: 'admin', property, ...entry }),
    db: () => {
      if (!manifest?.store) return null;
      const ecfg = manifest.envs?.prod || {};
      const fmt = { data_dir: ecfg.data_dir || '', tenant: property, env: 'prod' };
      const p = String(manifest.store.db || '{data_dir}/store.db')
        .replace(/\{(\w+)\}/g, (_, n) => fmt[n] ?? '');
      return new Database(p);
    } };
}

export default async function handler(req, ctx) {
  const url = new URL(req.url);
  const property = ctx.property || url.searchParams.get('property');
  const g = await guard(req, ctx, 'admin',
    'estate:admin:read', 'estate:admin:write');
  if (g.response) return g.response;
  const session = g.session;
  if (!property) {
    const props = ctx.manifests()
      .map((m) => `<li><a href="${mountUrl('admin', m.name)}">${esc(m.name)}</a>${m.admin?.extension ? ' ◆ extension' : ' ▸ generic'}</li>`)
      .join('');
    return page('admin', chrome(null, 'admin',
      `<p>select property (${ctx.manifests().length} enrolled)</p><ul>${props}</ul>`));
  }
  const manifest = ctx.manifestOf(property);
  if (!manifest)
    return page('admin', chrome(property, 'admin',
      `<p>✗ unknown property ${esc(property)}</p>`), 404);
  let ext = null;
  try { ext = await ctx.loadExtension(property); }
  catch (e) {
    ctx.log(`admin extension failed ${property}: ${e.message}`,
      'error', 'admin.extension_failed', { property });
    return page('admin', chrome(property, 'admin',
      `<p>✗ admin extension failed to load</p>`), 502);
  }
  const ectx = extCtx(ctx, property);
  ectx.principal_id = session.principal_id;
  ectx.csrf = session.csrf;
  if (req.method === 'POST') {
    const form = await req.formData();
    const section = (ext?.sections || [])
      .find((s) => s.id === form.get('section'));
    const action = section?.actions?.[form.get('action')];
    if (!action)
      return page('admin', chrome(property, 'admin',
        '<p>✗ unknown action</p>'), 400);
    audit(ctx, { surface: 'admin', property,
      action: form.get('action'), section: form.get('section'),
      principal_id: session.principal_id });
    const result = await action(ectx, form);
    return new Response(null, { status: 303, headers: {
      location: mountUrl('admin', property,
        { done: String(result || 'done') }) } });
  }
  const done = url.searchParams.get('done');
  let inner = done ? `<p>✓ ${esc(done)}</p>` : '';
  inner += genericSections(property, manifest);
  if (ext) {
    for (const section of ext.sections || []) {
      inner += `<section><h2>${esc(section.label)}</h2>`;
      try {
        // csrf: inject into extension POST forms server-side
        inner += String(await section.render(ectx)).replace(
          /<form method="post"([^>]*)>/gi,
          `<form method="post"$1><input type="hidden" name="csrf" value="${session.csrf}">`);
      }
      catch (e) {
        ctx.log(`admin section failed ${property}/${section.id}: ${e.message}`,
          'error', 'admin.section_failed',
          { property, section: section.id });
        inner += '<p>✗ section failed</p>';
      }
      inner += '</section>';
    }
  }
  return page(`${property} admin`, chrome(property, 'admin', inner));
}
