// dashboard module manifest (slice 2): generated from
// tenant-hosts/node-tenants.json; edit here from now on.
export default {
 "name": "dashboard",
 "isolation": "in-process",
 "cap_mb": 12,
 "strip_prefix": "/dashboard",
 "handler_style": "vercel-shim",
 "entry": {
  "preview": "/home/ubuntu/lazy-node-host/tenants/dashboard/preview/api/dashboard/router.js",
  "prod": "/home/ubuntu/lazy-node-host/tenants/dashboard/prod/api/dashboard/router.js"
 },
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-node-host/data/dashboard/preview",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/dashboard/preview",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/dashboard/preview/.env",
   "vars": {
    "DASHBOARD_STORE_FILE": "{data_dir}/store.json"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/lazy-node-host/data/dashboard/prod",
   "secret_dir": "/home/ubuntu/lazy-node-host/secrets/dashboard/prod",
   "env_file": "/home/ubuntu/lazy-node-host/secrets/dashboard/prod/.env",
   "vars": {
    "DASHBOARD_STORE_FILE": "{data_dir}/store.json"
   }
  }
 },
 "hosts": [],
 "paths": [
  "/dashboard"
 ],
 "operations": [],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": ""
};
