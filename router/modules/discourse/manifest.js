// discourse module manifest (slice 4): envs/cap carried over
// from tenant-hosts/python-tenants.json; edit here from now on.
export default {
 "name": "discourse",
 "isolation": "in-process",
 "cap_mb": 10,
 "strip_prefix": "/discourse",
 "handler_style": "native",
 "entry": new URL('./index.js', import.meta.url).pathname,
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/discourse-preview/data",
   "secret_dir": "/home/ubuntu/discourse-preview",
   "env_file": "/home/ubuntu/discourse-preview/.env",
   "vars": {
    "DISCOURSE_DB": "/home/ubuntu/discourse-preview/data/discourse.db",
    "DISCOURSE_DEPLOY_TOKEN_FILE": "/home/ubuntu/discourse-preview/.deploy-token"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/discourse/data",
   "secret_dir": "/home/ubuntu/discourse",
   "env_file": "/home/ubuntu/discourse/.env",
   "vars": {
    "DISCOURSE_DB": "/home/ubuntu/discourse/data/discourse.db",
    "DISCOURSE_DEPLOY_TOKEN_FILE": "/home/ubuntu/discourse/.deploy-token"
   }
  }
 },
 "hosts": [
  "discourse.preview.casuconsulto.click"
 ],
 "paths": [
  "/discourse"
 ],
 "operations": [
  "GET /discourse/health",
  "GET /discourse/manifest.json",
  "GET /discourse/index.json",
  "GET /discourse/index.txt",
  "GET /discourse/:id.json",
  "GET /discourse/:id.txt",
  "GET /discourse/:id/turns.json",
  "GET /discourse/:id/fragment",
  "POST /discourse",
  "POST /discourse/:id/revise",
  "POST /discourse/:id/turns",
  "POST /discourse/:id/publish",
  "POST /discourse/:id/commentary",
  "GET /discourse/commentary/queue.json",
  "POST /discourse/commentary/sweep",
  "POST /discourse/commentary/drafts/:id/approve"
 ],
 "env_needs": [{"name": "DISCOURSE_WRITE_TOKEN", "secret": true, "required": false, "source": "env_file"}],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "native port of discourse-api app.py; same sqlite db/schema, private discourses invisible on public reads, redaction on public reads. commentary rate-limit state is in-module."
};
