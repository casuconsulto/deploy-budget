// themes module manifest (slice 2): generated from
// tenant-hosts/node-tenants.json; edit here from now on.
export default {
 "name": "themes",
 "isolation": "worker",
 "cap_mb": 12,
 "strip_prefix": "/themes",
 "handler_style": "vercel-shim",
 "entry": {
  "preview": "/home/ubuntu/lazy-node-host/tenants/themes/preview/themes-wrapper.cjs",
  "prod": "/home/ubuntu/lazy-node-host/tenants/themes/prod/themes-wrapper.cjs"
 },
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-node-host/data/themes/preview",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/themes/preview",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/themes/preview/.env",
   "vars": {}
  },
  "prod": {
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
 "env_needs": [],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "wrapper chdir()s process-global cwd around handler (catalogue resolved relative to cwd); in router process that races static serving. stays proxied until cwd-relative lookup fixed or worker runner exists."
};
