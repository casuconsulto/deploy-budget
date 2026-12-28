// hub module manifest (slice 2): generated from
// tenant-hosts/node-tenants.json; edit here from now on.
export default {
 "name": "hub",
 "isolation": "in-process",
 "cap_mb": 12,
 "strip_prefix": "/hub",
 "handler_style": "vercel-shim",
 "entry": {
  "preview": "/home/ubuntu/lazy-node-host/tenants/hub/preview/hub-wrapper.js",
  "prod": "/home/ubuntu/lazy-node-host/tenants/hub/prod/hub-wrapper.js"
 },
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-node-host/data/hub/preview",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/hub/preview",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/hub/preview/.env",
   "vars": {}
  },
  "prod": {
   "data_dir": "/home/ubuntu/lazy-node-host/data/hub/prod",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/hub/prod",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/hub/prod/.env",
   "vars": {}
  }
 },
 "hosts": [],
 "paths": [
  "/hub"
 ],
 "operations": [],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": ""
};
