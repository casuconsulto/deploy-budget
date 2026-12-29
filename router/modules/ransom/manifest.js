// ransom module manifest (slice 4): envs/cap carried over
// from tenant-hosts/python-tenants.json; edit here from now on.
export default {
 "name": "ransom",
 "isolation": "in-process",
 "cap_mb": 20,
 "strip_prefix": "/ransom",
 "handler_style": "native",
 "entry": new URL('./index.js', import.meta.url).pathname,
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-python-host/data/ransom/preview",
   "secret_dir": "/home/ubuntu/lazy-python-host/secrets/ransom/preview",
   "env_file": "/home/ubuntu/lazy-python-host/secrets/ransom/preview/.env",
   "vars": {
    "RANSOM_CODE_ROOT": "/home/ubuntu/lazy-python-host/tenants/ransom",
    "RANSOM_RENDER_LOCK": "/tmp/ransom-render.lock",
    "RANSOM_ROOT": "{data_dir}",
    "RANSOM_TENANT": "1"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/lazy-python-host/data/ransom/prod",
   "secret_dir": "/home/ubuntu/lazy-python-host/secrets/ransom/prod",
   "env_file": "/home/ubuntu/lazy-python-host/secrets/ransom/prod/.env",
   "vars": {
    "RANSOM_CODE_ROOT": "/home/ubuntu/lazy-python-host/tenants/ransom",
    "RANSOM_RENDER_LOCK": "/tmp/ransom-render.lock",
    "RANSOM_ROOT": "{data_dir}",
    "RANSOM_TENANT": "1"
   }
  }
 },
 "hosts": [
  "ransom.casuconsulto.click",
  "ransom.preview.casuconsulto.click"
 ],
 "paths": [
  "/ransom",
  "/ransom-preview"
 ],
 "operations": [
  "GET /",
  "GET /health",
  "GET /api/me",
  "POST /api/auth",
  "POST /api/logout",
  "GET /api/coverage",
  "GET /api/corpus",
  "POST /api/say",
  "POST /api/flag",
  "GET /renders/:hash.wav",
  "GET /assets/*",
  "GET /og-image.png"
 ],
 "env_needs": [{"name": "RANSOM_PASSCODE_HASH", "secret": true, "required": false, "source": "env_file"}, {"name": "RANSOM_GUEST_PASSCODE_HASH", "secret": true, "required": false, "source": "env_file"}, {"name": "RANSOM_GUEST2_PASSCODE_HASH", "secret": true, "required": false, "source": "env_file"}, {"name": "RANSOM_SERVICE_TOKEN", "secret": true, "required": false, "source": "env_file"}],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "native port of web/server.py tenant mode; say spawns the existing python render_worker.py (numpy stays out of this process), coverage aggregation runs in a worker thread on cache miss. same corpus db/blobs/renders/flags.db."
};
