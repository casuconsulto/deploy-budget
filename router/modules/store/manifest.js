// store module manifest (enricher spec): /admin/store sqlite
// explorer, own module separate from admin.
export default {
 "name": "store",
 "isolation": "in-process",
 "cap_mb": 8,
 "strip_prefix": "",
 "handler_style": "native",
 "entry": new URL('./index.js', import.meta.url).pathname,
 "envs": { "prod": {
   "data_dir": "/home/ubuntu/host-router/data/store",
   "secret_dir": "/home/ubuntu/paste/secrets",
   "env_file": "/home/ubuntu/paste/.env",
   "vars": {} } },
 "hosts": ["infra.casuconsulto.click"],
 "paths": ["/admin/store"],
 "operations": ["GET /admin/store", "POST /admin/store"],
 "enriches": [{ "point": "admin/store", "precedence": 0 }],
 "env_needs": [{ "name": "PASTE_PASSCODE_HASH", "secret": true,
   "required": true, "source": "env_file" }],
 "pinned_envs": [], "streaming_paths": [],
 "notes": "sqlite explorer over schema discovered live (phpmyadmin prior art); manifest tables are only writable opt-in overlay; authed admin sees all tables/columns/rows as stored; read-only default, mutations audited. rollback: remove manifest, /admin/store 404s, properties unaffected."
};
