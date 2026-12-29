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
    "PASSKEY_STATE": "/home/ubuntu/passkeys/passkeys.json",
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
    "PASSKEY_STATE": "/home/ubuntu/passkeys/passkeys.json",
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
  "POST /tasks/auth",
  "POST /tasks/auth/passkey/login/options",
  "POST /tasks/auth/passkey/login/finish",
  "POST /tasks/auth/passkey/register/options",
  "POST /tasks/auth/passkey/register/finish",
  "POST /tasks/:id/dispatch",
  "POST /tasks/:id/check",
  "POST /tasks/:id/update"
 ],
 "env_needs": [{"name": "TASKS_READ_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "TASKS_BRIDGE_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "TASKS_UI_PASSCODE_HASH", "secret": true, "required": false, "source": "env_file"}, {"name": "TASKS_UI_SECRET", "secret": true, "required": false, "source": "env_file"}, {"name": "BIDIPOQO_SUBMIT_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "TASKS_SEED_FILE", "secret": false, "required": false, "source": "vars"}],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "passkey registry shared prod/preview via PASSKEY_STATE, as today. TASKS_SEED_FILE is slice-4-only (seed.json lives in the tenant code tree; preview tree has none). dispatch submits to bidipoqo loopback as today."
};
