// registry module manifest (slice 3): native bun tenant.
// envs mirror tenant-hosts/python-tenants.json (same data/
// secret dirs, so the python tenant is the rollback).
export default {
 "entry": new URL('./index.js', import.meta.url).pathname,
 "name": "registry",
 "isolation": "in-process",
 "cap_mb": 8,
 "strip_prefix": "/registry",
 "handler_style": "native",
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/registry-preview/data",
   "env_file": "/home/ubuntu/registry-preview/.env",
   "secret_dir": "/home/ubuntu/registry-preview",
   "vars": {
    "REGISTRY_DB": "/home/ubuntu/registry-preview/data/registry.db",
    "REGISTRY_DEPLOY_TOKEN_FILE": "/home/ubuntu/registry-preview/.deploy-token",
    "REGISTRY_SEED": "/home/ubuntu/registry-preview/seed.json"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/registry/data",
   "env_file": "/home/ubuntu/registry/.env",
   "secret_dir": "/home/ubuntu/registry",
   "vars": {
    "REGISTRY_DB": "/home/ubuntu/registry/data/registry.db",
    "REGISTRY_DEPLOY_TOKEN_FILE": "/home/ubuntu/registry/.deploy-token",
    "REGISTRY_SEED": "/home/ubuntu/registry/seed.json"
   }
  }
 },
 "hosts": [
  "api.casuconsulto.click"
 ],
 "paths": [
  "/registry",
  "/registry/health",
  "/registry/manifest.json",
  "/registry/projects.json",
  "/registry/projects.txt",
  "/registry/projects/<id>.json",
  "/registry/projects/<id>.txt",
  "/registry/github.json",
  "/registry/github.txt",
  "/registry/hub.json",
  "/registry/categories.json",
  "/registry/categories.txt",
  "/registry/now.json",
  "/registry/now.txt",
  "/registry/fragments/hub-cards.html",
  "/registry/v1/fragments/hub-cards.html",
  "/registry/projects/<id>",
  "/registry/github-overrides/<repo>",
  "/registry/.deploy-token"
 ],
 "operations": [
  {
   "name": "registry.health",
   "description": "liveness + visible project count",
   "cli": {
    "verb": [
     "registry",
     "health"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/registry/health"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "registry.manifest",
   "description": "service manifest with counts",
   "cli": {
    "verb": [
     "registry",
     "manifest"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/registry/manifest.json"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "registry.projects",
   "description": "visible projects + category counts",
   "cli": {
    "verb": [
     "registry",
     "projects"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/registry/projects.json"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "registry.project",
   "description": "one project record by id",
   "cli": {
    "verb": [
     "registry",
     "project"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/registry/projects/<id>.json"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "registry.github",
   "description": "computed github rows",
   "cli": {
    "verb": [
     "registry",
     "github"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/registry/github.json"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "registry.hub",
   "description": "seed-shaped hub bundle",
   "cli": {
    "verb": [
     "registry",
     "hub"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/registry/hub.json"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "registry.categories",
   "description": "category list",
   "cli": {
    "verb": [
     "registry",
     "categories"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/registry/categories.json"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "registry.now",
   "description": "now rows",
   "cli": {
    "verb": [
     "registry",
     "now"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/registry/now.json"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "registry.upsert-project",
   "description": "upsert one project record (bearer)",
   "cli": {
    "verb": [
     "registry",
     "upsert-project"
    ]
   },
   "api": {
    "method": "PUT",
    "path": "/registry/projects/<id>"
   },
   "surfaces": [
    "api",
    "cli"
   ],
   "tier": "publish"
  },
  {
   "name": "registry.hide-project",
   "description": "soft-hide one project record (bearer)",
   "cli": {
    "verb": [
     "registry",
     "hide-project"
    ]
   },
   "api": {
    "method": "DELETE",
    "path": "/registry/projects/<id>"
   },
   "surfaces": [
    "api",
    "cli"
   ],
   "tier": "destructive"
  },
  {
   "name": "registry.github-override",
   "description": "description/language override (bearer)",
   "cli": {
    "verb": [
     "registry",
     "github-override"
    ]
   },
   "api": {
    "method": "PUT",
    "path": "/registry/github-overrides/<repo>"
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
   "name": "REGISTRY_WRITE_TOKEN",
   "secret": true,
   "required": false,
   "source": "env_file"
  },
  {
   "name": "REGISTRY_DB",
   "secret": false,
   "required": true,
   "source": "vars"
  },
  {
   "name": "REGISTRY_SEED",
   "secret": false,
   "required": true,
   "source": "vars"
  },
  {
   "name": "REGISTRY_DEPLOY_TOKEN_FILE",
   "secret": false,
   "required": true,
   "source": "vars"
  },
  {
   "name": "REGISTRY_BASE",
   "secret": false,
   "required": false,
   "source": "vars"
  },
  {
   "name": "REGISTRY_GITHUB_TTL",
   "secret": false,
   "required": false,
   "source": "env_file"
  }
 ],
 "pinned_envs": [],
 "streaming_paths": [],
 "notes": "native port of registry-api/app.py (slice 3); bun:sqlite, same db file/schema/seed. preview env sets no REGISTRY_BASE, so preview links name the prod base, same as the python tenant today."
};
