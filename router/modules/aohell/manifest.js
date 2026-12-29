// aohell module manifest (one-process bun estate slice 5):
// js port in the aohell repo (aohell/handler.js + eras/urls/
// store/seed/generate/rng .js), same sqlite canon schema as
// python. isolation worker, justified: generation is long
// streaming (240s tenant timeout, baud throttle, groq retries,
// incomplete-generation retry) with per-env state (inflight
// dedupe, caps, gen semaphore 2, sqlite canon) — a worker
// thread keeps that off the router loop, gives the tenant its
// own heap (groq key in ctx.vars, never process env), and a
// crash/OOM restarts the worker without taking the estate
// down; canon survives in sqlite wal. process isolation would
// pay a second bun base against a 15mb cap (worker thread
// measured +~13mb rss resident, inside cap accounting) and
// defeat the one-process gain for no boundary the tenant
// needs (not vault-adjacent; only secret is the groq key).
// python tenant stays proxied rollback until flip proves;
// entry paths are the existing tenant tree (rename at slice 6).
export default {
  "name": "aohell",
  "isolation": "worker",
  "cap_mb": 15,
  "strip_prefix": "/aohell",
  "handler_style": "native",
  "entry": {
    "preview": "/home/ubuntu/lazy-python-host/tenants/aohell/preview/aohell/handler.js",
    "prod": "/home/ubuntu/lazy-python-host/tenants/aohell/prod/aohell/handler.js"
  },
  "envs": {
    "preview": {
      "data_dir": "/home/ubuntu/lazy-python-host/data/aohell/preview",
      "secret_dir": "/home/ubuntu/lazy-python-host/secrets/aohell/preview",
      "env_file": "/home/ubuntu/lazy-python-host/secrets/aohell/preview/.env",
      "vars": {
        "AOHELL_DB": "{data_dir}/aohell.db",
        "AOHELL_ENV": "preview",
        "AOHELL_TOKEN_FILE": "{secret_dir}/.deploy-token"
      }
    },
    "prod": {
      "data_dir": "/home/ubuntu/lazy-python-host/data/aohell/prod",
      "secret_dir": "/home/ubuntu/lazy-python-host/secrets/aohell/prod",
      "env_file": "/home/ubuntu/lazy-python-host/secrets/aohell/prod/.env",
      "vars": {
        "AOHELL_DB": "{data_dir}/aohell.db",
        "AOHELL_ENV": "prod",
        "AOHELL_TOKEN_FILE": "{secret_dir}/.deploy-token"
      }
    }
  },
  "hosts": [
    "aohell.casuconsulto.click",
    "aohell.preview.casuconsulto.click",
    "aohell-prod.preview.casuconsulto.click"
  ],
  "paths": ["/aohell", "/aohell/health", "/aohell/_aohell/connect",
    "/aohell/_aohell/eras", "/aohell/f/"],
  "operations": [
    { "name": "aohell.health", "description": "liveness + env name",
      "api": { "method": "GET", "path": "/aohell/health" },
      "surfaces": ["api"], "tier": "read" },
    { "name": "aohell.connect",
      "description": "seed fetch / keyword fork creation",
      "api": { "method": "POST", "path": "/aohell/_aohell/connect" },
      "surfaces": ["api"], "tier": "publish" },
    { "name": "aohell.artifact",
      "description": "canon hit or streamed generation, era-leak aware",
      "api": { "method": "GET", "path": "/aohell/f/{fork}/{era}/" },
      "surfaces": ["api"], "tier": "publish" }
  ],
  "env_needs": [
    { "name": "GROQ_API_KEY", "secret": true, "required": false,
      "source": "env_file" },
    { "name": "AOHELL_DB", "secret": false, "required": true,
      "source": "vars" },
    { "name": "AOHELL_ENV", "secret": false, "required": true,
      "source": "vars" },
    { "name": "AOHELL_TOKEN_FILE", "secret": false, "required": true,
      "source": "vars" }
  ],
  "pinned_envs": [],
  "streaming_paths": ["/f/"],
  "timeouts": { "header_s": 240, "body_s": 240, "preview_header_s": 30 },
  "notes": "worker: long generation streams + baud + per-env state off router loop, own heap, crash restarts worker only; process base would blow cap 15. timeouts parity: 240s tenant inactivity, 30s canonical-preview header budget before prod fallback. streaming catch-all under /f/ (prefix declaration). python tenant = rollback until flip."
};
