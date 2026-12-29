// themes module manifest: native in-process, catalogue root
// injected via ctx.contentDir (oz 2026-12-28), no chdir.
export default {
 "name": "themes",
 "isolation": "in-process",
 "cap_mb": 12,
 "strip_prefix": "/themes",
 "handler_style": "native",
 "entry": new URL('./index.js', import.meta.url).pathname,
 "envs": {
  "preview": {
   "content_dir": "/home/ubuntu/lazy-node-host/tenants/themes/preview",
   "data_dir": "/home/ubuntu/lazy-node-host/data/themes/preview",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/themes/preview",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/themes/preview/.env",
   "vars": {}
  },
  "prod": {
   "content_dir": "/home/ubuntu/lazy-node-host/tenants/themes/prod",
   "data_dir": "/home/ubuntu/lazy-node-host/data/themes/prod",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/themes/prod",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/themes/prod/.env",
   "vars": {}
  }
 },
 "hosts": ["themes.casuconsulto.click"],
 "paths": [
  "/themes"
 ],
 "operations": ["GET /healthz", "GET /catalogue.json"],
 "enriches": [{ "point": "catalogue", "precedence": 0,
   "targets": ["themes.casuconsulto.click"] }],
 "env_needs": [],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "content injection: route(pathname, ctx.contentDir), absolute paths under injected root, no chdir. rollback: isolation worker + handler_style vercel-shim + entry tenant wrapper, restart."
};
