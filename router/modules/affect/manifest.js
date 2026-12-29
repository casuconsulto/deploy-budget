// affect module manifest (slice 3): native bun tenant.
// envs mirror tenant-hosts/python-tenants.json (same data/
// secret dirs, so the python tenant is the rollback).
export default {
 "entry": new URL('./index.js', import.meta.url).pathname,
 "name": "affect",
 "isolation": "in-process",
 "cap_mb": 8,
 "strip_prefix": "/affect",
 "handler_style": "native",
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-python-host/data/affect/preview",
   "env_file": "/home/ubuntu/lazy-python-host/secrets/affect/preview/.env",
   "secret_dir": "/home/ubuntu/lazy-python-host/secrets/affect/preview",
   "vars": {
    "AFFECT_DATA": "{data_dir}/readout.json",
    "DEPLOY_TOKEN_FILE": "{secret_dir}/.deploy-token"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/affect/data",
   "env_file": "/home/ubuntu/affect/.env",
   "secret_dir": "/home/ubuntu/affect",
   "vars": {
    "AFFECT_DATA": "{data_dir}/readout.json",
    "DEPLOY_TOKEN_FILE": "/home/ubuntu/affect/.deploy-token"
   }
  }
 },
 "hosts": [
  "api.casuconsulto.click"
 ],
 "paths": [
  "/affect",
  "/affect/health",
  "/affect/manifest.json",
  "/affect/readout.json",
  "/affect/readout",
  "/affect/.deploy-token"
 ],
 "operations": [
  {
   "name": "affect.health",
   "description": "liveness + readout generated_at/shadow",
   "cli": {
    "verb": [
     "affect",
     "health"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/affect/health"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "affect.readout",
   "description": "latest published readout; 404 until first ingest",
   "cli": {
    "verb": [
     "affect",
     "readout"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/affect/readout.json"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "affect.publish",
   "description": "ingest one readout, replace-latest (bearer)",
   "cli": {
    "verb": [
     "affect",
     "publish"
    ]
   },
   "api": {
    "method": "POST",
    "path": "/affect/readout"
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
   "name": "AFFECT_WRITE_TOKEN",
   "secret": true,
   "required": true,
   "source": "env_file"
  },
  {
   "name": "AFFECT_DATA",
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
 "notes": "native port of affect-api/app.py (slice 3); public reads carry cors *."
};
