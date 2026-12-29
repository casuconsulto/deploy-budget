// cads module manifest (slice 4): envs/cap carried over
// from tenant-hosts/python-tenants.json; edit here from now on.
export default {
 "name": "cads",
 "isolation": "in-process",
 "cap_mb": 10,
 "strip_prefix": "/cads",
 "handler_style": "native",
 "entry": new URL('./index.js', import.meta.url).pathname,
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/cads-preview/data",
   "secret_dir": "/home/ubuntu/cads-preview",
   "env_file": "/home/ubuntu/cads-preview/.env",
   "vars": {
    "CADS_DB": "/home/ubuntu/cads-preview/data/cads.db",
    "CADS_DEPLOY_TOKEN_FILE": "/home/ubuntu/cads-preview/.deploy-token"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/cads/data",
   "secret_dir": "/home/ubuntu/cads",
   "env_file": "/home/ubuntu/cads/.env",
   "vars": {
    "CADS_DB": "/home/ubuntu/cads/data/cads.db",
    "CADS_DEPLOY_TOKEN_FILE": "/home/ubuntu/cads/.deploy-token"
   }
  }
 },
 "hosts": [
  "cads.preview.casuconsulto.click"
 ],
 "paths": [
  "/cads"
 ],
 "operations": [
  "GET /cads/health",
  "GET /cads/manifest.json",
  "GET /cads/entries.json",
  "GET /cads/entries.csv",
  "GET /cads/entries.txt",
  "GET /cads/latest.json",
  "GET /cads/measures.json",
  "GET /cads/lifelog.json",
  "POST /cads/entries",
  "POST /cads/lifelog",
  "POST /cads/followups",
  "PUT /cads/journal",
  "POST /cads/journal/merge",
  "GET /cads/revisions.json"
 ],
 "env_needs": [{"name": "CADS_WRITE_TOKEN", "secret": true, "required": false, "source": "env_file"}],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "native port of cads-api app.py; same sqlite db/schema, redaction on public reads. capture.py chat parsing stays python-side (not http surface)."
};
