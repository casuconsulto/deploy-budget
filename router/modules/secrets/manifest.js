// secrets module manifest (secret registry slice 1,
// 2026-12-31): estate enumeration copy of secret-registry
// modules/secrets/manifest.js — keep in sync. host_dispatch:
// secrets.casuconsulto.click routes here by declaration.
// names+locations only; unified-auth oidc client secrets,
// scope secrets:registry:read.
export default {
 "name": "secrets",
 "isolation": "in-process",
 "cap_mb": 12,
 "strip_prefix": "/secrets",
 "handler_style": "native",
 "entry": "/home/ubuntu/secret-registry/modules/secrets/index.js",
 "host_dispatch": true,
 "envs": {
  "prod": {
   "data_dir": "/home/ubuntu/secret-registry/data",
   "secret_dir": "/home/ubuntu/secret-registry/secrets",
   "env_file": "/home/ubuntu/secret-registry/.env",
   "vars": {
    "SECRETS_SEED_PATH": "/home/ubuntu/secret-registry/seed.json",
    "SECRETS_BASE_URL": "https://secrets.casuconsulto.click",
    "DEPLOY_TOKEN_FILE": "/home/ubuntu/secret-registry/.deploy-token"
   }
  }
 },
 "hosts": ["secrets.casuconsulto.click"],
 "paths": ["/", "/entry/", "/api/entries", "/api/meta", "/healthz", "/auth/"],
 "operations": [
  { "name": "secrets.list", "tier": "operator",
    "description": "list/search secret registry entries (name, kind, owner, locations, notes — never values), filter by q/kind/owner. operator tier, secrets:registry:read. read-only.",
    "cli": { "verb": ["secrets", "list"] },
    "api": { "method": "GET", "path": "/api/entries" },
    "surfaces": ["cli", "api"] },
  { "name": "secrets.show", "tier": "operator",
    "description": "one secret registry entry by exact name: kind, owner, locations, notes — never a value. operator tier. read-only.",
    "cli": { "verb": ["secrets", "show"] },
    "api": { "method": "GET", "path": "/api/entries/<name>" },
    "surfaces": ["cli", "api"] },
  { "name": "secrets.doctor", "tier": "read",
    "description": "secret registry doctor: healthz, entry count, auth configured (never a value). read-only.",
    "cli": { "verb": ["secrets", "doctor"] },
    "api": { "method": "GET", "path": "/healthz" },
    "surfaces": ["cli", "api"] }
 ],
 "env_needs": [
  { "name": "AUTH_CLIENT_SECRETS_SECRET", "secret": true, "required": true, "source": "env_file" },
  { "name": "SECRETS_SEED_PATH", "secret": false, "required": true, "source": "vars" },
  { "name": "SECRETS_BASE_URL", "secret": false, "required": true, "source": "vars" },
  { "name": "DEPLOY_TOKEN_FILE", "secret": false, "required": true, "source": "vars" }
 ],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "secret registry slice 1: seed.json 248 entries names+locations only, no values anywhere; code tree /home/ubuntu/secret-registry synced from secret-registry repo; prod env only."
};
