// agenda module manifest (slice 3): native bun tenant.
// envs mirror tenant-hosts/python-tenants.json (same data/
// secret dirs, so the python tenant is the rollback).
export default {
 "entry": new URL('./index.js', import.meta.url).pathname,
 "name": "agenda",
 "isolation": "in-process",
 "cap_mb": 8,
 "strip_prefix": "/agenda",
 "handler_style": "native",
 "envs": {
  "preview": {
   "data_dir": "/home/ubuntu/lazy-python-host/data/agenda/preview",
   "env_file": "/home/ubuntu/lazy-python-host/secrets/agenda/preview/.env",
   "secret_dir": "/home/ubuntu/lazy-python-host/secrets/agenda/preview",
   "vars": {
    "AGENDA_STATE_FILE": "{data_dir}/oauth-state",
    "AGENDA_TOKEN_FILE": "{data_dir}/google-refresh-token",
    "DEPLOY_TOKEN_FILE": "{secret_dir}/.deploy-token"
   }
  },
  "prod": {
   "data_dir": "/home/ubuntu/agenda/data",
   "env_file": "/home/ubuntu/agenda/.env",
   "secret_dir": "/home/ubuntu/agenda",
   "vars": {
    "AGENDA_STATE_FILE": "{data_dir}/oauth-state",
    "AGENDA_TOKEN_FILE": "{data_dir}/google-refresh-token",
    "DEPLOY_TOKEN_FILE": "/home/ubuntu/agenda/.deploy-token"
   }
  }
 },
 "hosts": [
  "api.casuconsulto.click"
 ],
 "paths": [
  "/agenda",
  "/agenda/health",
  "/agenda/events.json",
  "/agenda/extras.json",
  "/agenda/oauth/callback",
  "/agenda/.deploy-token"
 ],
 "operations": [
  {
   "name": "agenda.health",
   "description": "liveness + provisioning state, no data",
   "cli": {
    "verb": [
     "agenda",
     "health"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/agenda/health"
   },
   "surfaces": [
    "api",
    "cli",
    "mcp"
   ],
   "tier": "read"
  },
  {
   "name": "agenda.events",
   "description": "all calendar events, 21-day window (bearer)",
   "cli": {
    "verb": [
     "agenda",
     "events"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/agenda/events.json"
   },
   "surfaces": [
    "api",
    "cli"
   ],
   "tier": "oz-session-only"
  },
  {
   "name": "agenda.extras",
   "description": "calendar extras, 8-day window (bearer)",
   "cli": {
    "verb": [
     "agenda",
     "extras"
    ]
   },
   "api": {
    "method": "GET",
    "path": "/agenda/extras.json"
   },
   "surfaces": [
    "api",
    "cli"
   ],
   "tier": "oz-session-only"
  }
 ],
 "env_needs": [
  {
   "name": "AGENDA_READ_TOKEN",
   "secret": true,
   "required": true,
   "source": "env_file"
  },
  {
   "name": "GOOGLE_CLIENT_ID",
   "secret": true,
   "required": false,
   "source": "env_file"
  },
  {
   "name": "GOOGLE_CLIENT_SECRET",
   "secret": true,
   "required": false,
   "source": "env_file"
  },
  {
   "name": "GOOGLE_REFRESH_TOKEN",
   "secret": true,
   "required": false,
   "source": "env_file"
  },
  {
   "name": "AGENDA_TOKEN_FILE",
   "secret": false,
   "required": true,
   "source": "vars"
  },
  {
   "name": "AGENDA_STATE_FILE",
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
 "notes": "native port of agenda-api/app.py (slice 3). cache keyed by env; oauth callback is not an operation (one-shot browser landing)."
};
