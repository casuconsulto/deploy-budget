// daily module manifest (slice 2): generated from
// tenant-hosts/node-tenants.json; edit here from now on.
export default {
 "name": "daily",
 "isolation": "in-process",
 "cap_mb": 12,
 "strip_prefix": "/daily",
 "handler_style": "vercel-shim",
 "entry": {
  "preview": "/home/ubuntu/lazy-node-host/tenants/daily/preview/api/router.js",
  "prod": "/home/ubuntu/lazy-node-host/tenants/daily/prod/api/router.js"
 },
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-node-host/data/daily/preview",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/daily/preview",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/daily/preview/.env",
   "vars": {}
  },
  "prod": {
   "data_dir": "/home/ubuntu/lazy-node-host/data/daily/prod",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/daily/prod",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/daily/prod/.env",
   "vars": {}
  }
 },
 "hosts": ["daily.casuconsulto.click"],
 "paths": [
  "/daily"
 ],
 "operations": ["GET /cad-pems"],
 "env_needs": [],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "vercel-shim tenant (slice 2), node-host parity env partition; secretless env_file."
};
