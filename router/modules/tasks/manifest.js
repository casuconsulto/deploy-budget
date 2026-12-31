// tasks module manifest (slice 4): envs/cap carried over
// from tenant-hosts/python-tenants.json; edit here from now on.
export default {
 "name": "tasks",
 "isolation": "in-process",
 "cap_mb": 12,
 "strip_prefix": "/tasks",
 "handler_style": "native",
 "entry": new URL('./index.js', import.meta.url).pathname,
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/tasks-preview/data",
   "secret_dir": "/home/ubuntu/tasks-preview",
   "env_file": "/home/ubuntu/tasks-preview/.env",
   "vars": {
    "TASKS_DATA_DIR": "{data_dir}",
    "TASKS_DEPLOY_TOKEN_FILE": "/home/ubuntu/tasks-preview/.deploy-token",
    "TASKS_SEED_FILE": "/home/ubuntu/tasks-preview/seed.json"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/tasks/data",
   "secret_dir": "/home/ubuntu/tasks",
   "env_file": "/home/ubuntu/tasks/.env",
   "vars": {
    "TASKS_DATA_DIR": "{data_dir}",
    "TASKS_DEPLOY_TOKEN_FILE": "/home/ubuntu/tasks/.deploy-token",
    "TASKS_SEED_FILE": "/home/ubuntu/tasks/seed.json"
   }
  }
 },
 "hosts": [
  "tasks.preview.casuconsulto.click"
 ],
 "paths": [
  "/tasks"
 ],
 "operations": [
  "GET /tasks/health",
  "GET /tasks",
  "POST /tasks",
  "GET /tasks/:id",
  "PATCH /tasks/:id",
  "GET /tasks/:id/history",
  "GET /tasks/export",
  "GET /tasks/view",
  "GET /tasks/auth",
  "GET /tasks/auth/callback",
  "POST /tasks/auth/logout",
  "POST /tasks/:id/dispatch",
  "POST /tasks/:id/check",
  "POST /tasks/:id/update"
 ],
 "env_needs": [{"name": "TASKS_READ_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "TASKS_BRIDGE_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "AUTH_CLIENT_TASKS_SECRET", "secret": true, "required": false, "source": "env_file"}, {"name": "AUTH_CLIENT_TASKS_PREVIEW_SECRET", "secret": true, "required": false, "source": "env_file"}, {"name": "BIDIPOQO_SUBMIT_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "TASKS_SEED_FILE", "secret": false, "required": false, "source": "vars"}],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "auth: unified-auth oidc (tasks/tasks-preview clients), scopes tasks:tasks:read/write + tasks:dispatch:send; read/bridge bearer tokens stay (agent lane). TASKS_SEED_FILE is slice-4-only (seed.json lives in the tenant code tree; preview tree has none). dispatch submits to bidipoqo loopback as today."
};
