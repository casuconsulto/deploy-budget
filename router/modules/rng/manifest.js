// rng module manifest (slice 2): generated from
// tenant-hosts/node-tenants.json; edit here from now on.
export default {
 "name": "rng",
 "isolation": "in-process",
 "cap_mb": 12,
 "strip_prefix": "/rng",
 "handler_style": "vercel-shim",
 "entry": {
  "preview": "/home/ubuntu/lazy-node-host/tenants/rng/api/router.js",
  "prod": "/home/ubuntu/lazy-node-host/tenants/rng/api/router.js"
 },
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-node-host/data/rng/preview",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/rng/preview",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/rng/preview/.env",
   "vars": {}
  },
  "prod": {
   "data_dir": "/home/ubuntu/lazy-node-host/data/rng/prod",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/rng/prod",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/rng/prod/.env",
   "vars": {}
  }
 },
 "hosts": ["rng.casuconsulto.click"],
 "paths": [
  "/rng"
 ],
 "operations": ["GET /api/generate"],
 "env_needs": [],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "vercel-shim tenant (slice 2), node-host parity env partition; secretless env_file."
};
