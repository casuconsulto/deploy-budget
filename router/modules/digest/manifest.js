// digest module manifest (slice 3): native bun tenant.
// envs mirror tenant-hosts/python-tenants.json (same data/
// secret dirs, so the python tenant is the rollback).
export default {
 "entry": new URL('./index.js', import.meta.url).pathname,
 "name": "digest",
 "isolation": "in-process",
 "cap_mb": 8,
 "strip_prefix": "/digest",
 "handler_style": "native",
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-python-host/data/digest/preview",
   "env_file": "/home/ubuntu/lazy-python-host/secrets/digest/preview/.env",
   "secret_dir": "/home/ubuntu/lazy-python-host/secrets/digest/preview",
   "vars": {
    "DEPLOY_TOKEN_FILE": "{secret_dir}/.deploy-token",
    "DIGEST_DB": "{data_dir}/digest.db"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/digest/data",
   "env_file": "/home/ubuntu/digest/.env",
   "secret_dir": "/home/ubuntu/digest",
   "vars": {
    "DEPLOY_TOKEN_FILE": "/home/ubuntu/digest/.deploy-token",
    "DIGEST_DB": "{data_dir}/digest.db"
   }
  }
 },
 "hosts": [
  "api.casuconsulto.click"
 ],
 "paths": [
  "/digest",
  "/digest/health",
  "/digest/manifest.json",
  "/digest/latest.json",
  "/digest/editions.json",
  "/digest/editions/<date>.json",
  "/digest/editions",
  "/digest/.deploy-token"
 ],
 "operations": [
  {
   "name": "digest.health",
   "description": "liveness + edition count/latest date",
   "cli": {
    "verb": [
     "digest",
     "health"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/digest/health"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "digest.latest",
   "description": "latest + previous edition + archive",
   "cli": {
    "verb": [
     "digest",
     "latest"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/digest/latest.json"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "digest.editions",
   "description": "archive list, newest first",
   "cli": {
    "verb": [
     "digest",
     "editions"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/digest/editions.json"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "digest.edition",
   "description": "one edition by date",
   "cli": {
    "verb": [
     "digest",
     "edition"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/digest/editions/<date>.json"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "digest.publish",
   "description": "ingest one edition, upsert by date (bearer)",
   "cli": {
    "verb": [
     "digest",
     "publish"
    ]
   },
   "api": {
    "method": "POST",
    "path": "/digest/editions"
   },
   "surfaces": [
    "api",
    "cli"
   ],
   "tier": "publish"
  }
 ],
 "env_needs": [
  {
   "name": "DIGEST_WRITE_TOKEN",
   "secret": true,
   "required": true,
   "source": "env_file"
  },
  {
   "name": "DIGEST_DB",
   "secret": false,
   "required": true,
   "source": "vars"
  },
  {
   "name": "DEPLOY_TOKEN_FILE",
   "secret": false,
   "required": true,
   "source": "vars"
  }
 ],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "native port of digest-api/app.py (slice 3); bun:sqlite, same db file/schema."
};
