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
 "hosts": ["dashboard.casuconsulto.click"],
 "paths": [
  "/dashboard"
 ],
 "operations": ["GET /api/dashboard/health"],
 "env_needs": [{"name": "DASHBOARD_REFRESH_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "DASHBOARD_UI_PASSCODE_HASH", "secret": true, "required": false, "source": "env_file"}, {"name": "TASKS_BRIDGE_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "TASKS_READ_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "AGENDA_READ_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "DASHBOARD_TRAVEL_CONFIG", "secret": false, "required": false, "source": "env_file"}, {"name": "DASHBOARD_STORE_FILE", "secret": false, "required": false, "source": "env_file"}],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "vercel-shim tenant (slice 2), node-host parity env partition."
};
