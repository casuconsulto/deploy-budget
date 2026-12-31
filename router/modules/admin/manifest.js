// admin module manifest (enricher spec): /admin generic admin,
// own module separate from store.
export default {
 "name": "admin",
 "isolation": "in-process",
 "cap_mb": 8,
 "strip_prefix": "",
 "handler_style": "native",
 "entry": new URL('./index.js', import.meta.url).pathname,
 "envs": { "prod": {
   "data_dir": "/home/ubuntu/host-router/data/admin",
   "secret_dir": "/home/ubuntu/host-router/secrets",
   "env_file": "/home/ubuntu/host-router/.env",
   "vars": {} } },
 "hosts": ["infra.casuconsulto.click"],
 "paths": ["/admin"],
 "operations": ["GET /admin", "POST /admin"],
 "enriches": [{ "point": "admin", "precedence": 0 }],
 "env_needs": [{ "name": "AUTH_CLIENT_ESTATE_ADMIN_SECRET",
   "secret": true, "required": true, "source": "env_file" }],
 "pinned_envs": [], "streaming_paths": [],
 "notes": "generic admin from vendored per-property extensions, core chrome/auth/audit. rollback: remove manifest, /admin 404s, properties unaffected."
};
