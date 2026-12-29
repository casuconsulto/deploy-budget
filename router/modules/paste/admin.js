// paste vendored admin extension (enricher spec): sections +
// actions derived from declared operations paste.list /
// paste.disable / paste.delete / retitle. loaded host-mediated
// by admin module; db via ctx.db() (declared store), every
// mutation audited, bodies/token hashes never rendered.
const act = (action, id, label, extra = '') =>
  `<form method="post" style="display:inline">`
  + `<input type="hidden" name="section" value="pastes">`
  + `<input type="hidden" name="action" value="${action}">`
  + `<input type="hidden" name="id" value="${id}">${extra}`
  + `<button>${label}</button></form>`;

export default {
  sections: [{
    id: 'pastes', label: 'pastes',
    render(ctx) {
      const db = ctx.db();
      try {
        const rows = db.query(
          `SELECT id, slug, title, language, created_at, expires_at,
             burn, disabled_at, deleted_at, creator, view_count,
             secret_flag FROM pastes ORDER BY created_at DESC LIMIT 100`)
          .all();
        const body = rows.map((r) => {
          const state = r.deleted_at ? '✗ deleted'
            : r.disabled_at ? '⊘ disabled' : '● live';
          return `<tr><td><code>${ctx.esc(r.slug || r.id)}</code></td>`
            + `<td>${ctx.esc(r.title || '')}</td>`
            + `<td>${ctx.esc(r.language || '')}</td>`
            + `<td>${state}${r.burn ? ' 🔥 burn' : ''}`
            + `${r.secret_flag ? ' ⚠ secret-flag' : ''}</td>`
            + `<td>${r.view_count}</td>`
            + `<td>${act('disable', ctx.esc(r.id), 'disable')} `
            + `${act('delete', ctx.esc(r.id), 'delete')} `
            + `<form method="post" style="display:inline">`
            + `<input type="hidden" name="section" value="pastes">`
            + `<input type="hidden" name="action" value="retitle">`
            + `<input type="hidden" name="id" value="${ctx.esc(r.id)}">`
            + `<input name="title" value="${ctx.esc(r.title || '')}" size="16">`
            + `<button>retitle</button></form></td></tr>`;
        }).join('');
        return `<table><tr><th>id/slug</th><th>title</th><th>lang</th>`
          + `<th>state</th><th>views</th><th>actions</th></tr>${body}</table>`;
      } finally { db.close(); }
    },
    actions: {
      disable(ctx, form) {
        const db = ctx.db();
        try {
          db.query('UPDATE pastes SET disabled_at=? WHERE id=?')
            .run(Date.now(), form.get('id'));
        } finally { db.close(); }
        ctx.audit({ action: 'paste.disable', id: form.get('id') });
        return `disabled ${form.get('id')}`;
      },
      delete(ctx, form) {
        const db = ctx.db();
        try {
          db.query('UPDATE pastes SET body=NULL, deleted_at=? WHERE id=?')
            .run(Date.now(), form.get('id'));
        } finally { db.close(); }
        ctx.audit({ action: 'paste.delete', id: form.get('id') });
        return `deleted ${form.get('id')}`;
      },
      retitle(ctx, form) {
        const title = String(form.get('title') || '').slice(0, 200);
        const db = ctx.db();
        try {
          db.query('UPDATE pastes SET title=? WHERE id=?')
            .run(title, form.get('id'));
        } finally { db.close(); }
        ctx.audit({ action: 'paste.retitle', id: form.get('id') });
        return `retitled ${form.get('id')}`;
      },
    },
  }],
};
