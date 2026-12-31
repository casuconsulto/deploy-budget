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
import { page, chrome, esc, audit, guard }
  from '../_shared/admin.js';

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
    const props = ctx.manifests().filter((m) => m.admin)
      .map((m) => `<li><a href="/admin?property=${esc(m.name)}">${esc(m.name)}</a></li>`)
      .join('');
    return page('admin', chrome(null, 'admin',
      `<p>select property</p><ul>${props || '<li>none declared</li>'}</ul>`));
  }
  const manifest = ctx.manifestOf(property);
  if (!manifest)
    return page('admin', chrome(property, 'admin',
      `<p>✗ unknown property ${esc(property)}</p>`), 404);
  let ext = null;
  try { ext = await ctx.loadExtension(property); }
  catch (e) {
    ctx.log(`admin extension failed ${property}: ${e.message}`);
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
      location: `/admin?property=${encodeURIComponent(property)}`
        + `&done=${encodeURIComponent(String(result || 'done'))}` } });
  }
  const done = url.searchParams.get('done');
  let inner = done ? `<p>✓ ${esc(done)}</p>` : '';
  if (!ext) {
    inner += `<p>${esc(property)} declares no admin extension.</p>`
      + (manifest.store
        ? `<p><a href="/admin/store?property=${esc(property)}">datastore →</a></p>` : '');
  } else {
    for (const section of ext.sections || []) {
      inner += `<section><h2>${esc(section.label)}</h2>`;
      try {
        // csrf: inject into extension POST forms server-side
        inner += String(await section.render(ectx)).replace(
          /<form method="post"([^>]*)>/gi,
          `<form method="post"$1><input type="hidden" name="csrf" value="${session.csrf}">`);
      }
      catch (e) {
        ctx.log(`admin section failed ${property}/${section.id}: ${e.message}`);
        inner += '<p>✗ section failed</p>';
      }
      inner += '</section>';
    }
  }
  return page(`${property} admin`, chrome(property, 'admin', inner));
}
