// switch-writer module manifest (slice 4): envs/cap carried over
// from tenant-hosts/python-tenants.json; edit here from now on.
export default {
 "name": "switch-writer",
 "isolation": "in-process",
 "cap_mb": 25,
 "strip_prefix": "/switch-writer",
 "handler_style": "native",
 "entry": new URL('./index.js', import.meta.url).pathname,
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-python-host/data/switch-writer/preview",
   "secret_dir": "/home/ubuntu/lazy-python-host/secrets/switch-writer/preview",
   "vars": {
    "BUDGET_DB": "{data_dir}/budget.db",
    "BUDGET_TOKEN_FILE": "{secret_dir}/budget-token"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/deploy-budget/data",
   "secret_dir": "/home/ubuntu/deploy-budget",
   "vars": {
    "BUDGET_DB": "/home/ubuntu/deploy-budget/data/budget.db",
    "BUDGET_TOKEN_FILE": "/home/ubuntu/deploy-budget/.env"
   }
  }
 },
 "hosts": ["api.casuconsulto.click"],
 "paths": [
  "/switch-writer",
  "/budget/switch"
 ],
 "operations": [
  "GET /health",
  "GET /switch/:slug/mode",
  "GET /switch",
  "GET /switch/:slug",
  "POST /switch/:slug"
 ],
 "env_needs": [{"name": "BUDGET_TOKEN", "secret": true, "required": false, "source": "env_file"}, {"name": "BUDGET_DB", "secret": false, "required": true, "source": "vars"}, {"name": "BUDGET_TOKEN_FILE", "secret": false, "required": true, "source": "vars"}],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "writer-only slice of deploy-budget; ingest/backup/ssr stay in the canonical budget unit. prod writes the canonical ledger db, token line only from the canonical .env."
};
