// casu module manifest (one-process bun estate slice 5): js
// core direct module (casu repo src/server.js), replacing the
// 671-line python server/app.py shim, deleted in the same slice
// after parity tests; rollback is reverting that casu commit
// (restores app.py + python units) and proxying this tenant
// back to the python host. in-process: read-only inventory +
// audit collectors, no long streams, no secrets beyond the
// deploy-token path; storage-audit is the heavy collector
// (bounded walk, cooldown + single-flight in the module).
// entry from the preview tree for both envs, same shape as the
// python tenant (module copy, per-env data/token/audit paths).
// strip_prefix "" — handler base is /casu and expects it kept.
export default {
  "name": "casu",
  "isolation": "in-process",
  "cap_mb": 30,
  "strip_prefix": "",
  "handler_style": "native",
  "entry": {
    "preview": "/home/ubuntu/casu-preview/src/server.js",
    "prod": "/home/ubuntu/casu-preview/src/server.js"
  },
  "envs": {
    "preview": {
      "data_dir": "/home/ubuntu/casu-preview",
      "secret_dir": "/home/ubuntu/casu-preview",
      "env_file": "/home/ubuntu/casu-preview/.env",
      "vars": {
        "CASU_AUDIT_STORE": "/home/ubuntu/casu-preview/audit-history.jsonl",
        "CASU_BASE": "/casu",
        "CASU_DEPLOY_TOKEN_FILE": "/home/ubuntu/casu-preview/.deploy-token",
        "CASU_HOST_LABEL": "ec2",
        "CASU_REGISTRY_DOCTOR_FILE": "/home/ubuntu/casu-preview/registry-doctor.json",
        "CASU_SCAN_ROOT": "/home/ubuntu",
        "CASU_LOGS_STORE": "/home/ubuntu/casu-preview/snapshots/logs.db",
        "CASU_LOGS_TOKENS_FILE": "/home/ubuntu/casu-preview/logs-tokens.json",
        "CASU_EGRESS_STORE": "/home/ubuntu/casu-preview/egress.json",
        "CASU_PROGRESS_STORE": "/home/ubuntu/casu-preview/snapshots/progress.json",
        "CASU_AUTH_URL": "https://auth.casuconsulto.click"
      }
    },
    "prod": {
      "data_dir": "/home/ubuntu/casu",
      "secret_dir": "/home/ubuntu/casu",
      "env_file": "/home/ubuntu/casu/.env",
      "vars": {
        "CASU_AUDIT_STORE": "/home/ubuntu/casu/audit-history.jsonl",
        "CASU_BASE": "/casu",
        "CASU_DEPLOY_TOKEN_FILE": "/home/ubuntu/casu/.deploy-token",
        "CASU_HOST_LABEL": "ec2",
        "CASU_REGISTRY_DOCTOR_FILE": "/home/ubuntu/casu/registry-doctor.json",
        "CASU_SCAN_ROOT": "/home/ubuntu",
        "CASU_LOGS_STORE": "/home/ubuntu/casu/snapshots/logs.db",
        "CASU_LOGS_TOKENS_FILE": "/home/ubuntu/casu/logs-tokens.json",
        "CASU_EGRESS_STORE": "/home/ubuntu/casu/egress.json",
        "CASU_PROGRESS_STORE": "/home/ubuntu/casu/snapshots/progress.json",
        "CASU_AUTH_URL": "https://auth.casuconsulto.click"
      }
    }
  },
  "hosts": ["api.casuconsulto.click"],
  "paths": ["/casu", "/casu/health", "/casu/status.json",
    "/casu/structure.json", "/casu/processes.json",
    "/casu/stores.json", "/casu/logs.json", "/casu/units.json",
    "/casu/manifest.json", "/casu/audit.json",
    "/casu/audit/run.json", "/casu/audit/history.json",
    "/casu/registry-doctor.json", "/casu/logs/ingest",
    "/casu/logs/events.json", "/casu/logs/problems.json",
    "/casu/errors/report", "/casu/queue/add", "/casu/queue/event",
    "/casu/queue/state", "/casu/queue.json", "/casu/queue/aging.json",
    "/casu/egress/", "/casu/egress/health", "/casu/egress/fetch",
    "/casu/egress/check", "/casu/egress/request",
    "/casu/egress/status.json", "/casu/egress/pending.json",
    "/casu/progress/report", "/casu/progress.json",
    "/casu/tx.json", "/casu/tx/", "/casu/specs.json"],
  "operations": [
    { "name": "casu.status", "description": "host status summary",
      "cli": { "verb": ["casu", "status"] },
      "api": { "method": "GET", "path": "/casu/status.json" },
      "surfaces": ["api", "cli", "mcp"], "tier": "read" },
    { "name": "casu.audit",
      "description": "cached host audit collectors + trends",
      "cli": { "verb": ["casu", "audit"] },
      "api": { "method": "GET", "path": "/casu/audit.json" },
      "surfaces": ["api", "cli", "mcp"], "tier": "read" },
    { "name": "casu.audit-run",
      "description": "run collector subset, cooldown/single-flight",
      "cli": { "verb": ["casu", "audit"] },
      "api": { "method": "GET", "path": "/casu/audit/run.json" },
      "surfaces": ["api", "cli"], "tier": "publish" },
    { "name": "casu.egress", "description": "deny-default egress proxy queue/whitelist (oz web tap grants only)",
      "cli": { "verb": ["casu", "egress"] },
      "api": { "method": "GET", "path": "/casu/egress/health" },
      "surfaces": ["api", "cli"], "tier": "publish" },
    { "name": "casu.tx-read", "description": "typed tx records (list by state / show by id), scriptable:read pairing gate",
      "cli": { "verb": ["casu", "tx", "list"] },
      "api": { "method": "GET", "path": "/casu/tx.json" },
      "surfaces": ["api", "cli"], "tier": "read" },
    { "name": "casu.specs-read", "description": "typed modular specs records + dependency graph by project, scriptable:read pairing gate",
      "cli": { "verb": ["casu", "spec", "list"] },
      "api": { "method": "GET", "path": "/casu/specs.json" },
      "surfaces": ["api", "cli"], "tier": "read" },
    { "name": "casu.registry-doctor",
      "description": "published registry/doctor payload, stale labeled",
      "api": { "method": "GET", "path": "/casu/registry-doctor.json" },
      "surfaces": ["api", "mcp"], "tier": "read" }
  ],
  "env_needs": [
    { "name": "CASU_BASE", "secret": false, "required": true,
      "source": "vars" },
    { "name": "CASU_HOST_LABEL", "secret": false, "required": true,
      "source": "vars" },
    { "name": "CASU_SCAN_ROOT", "secret": false, "required": true,
      "source": "vars" },
    { "name": "CASU_AUDIT_STORE", "secret": false, "required": true,
      "source": "vars" },
    { "name": "CASU_REGISTRY_DOCTOR_FILE", "secret": false,
      "required": true, "source": "vars" },
    { "name": "CASU_DEPLOY_TOKEN_FILE", "secret": false,
      "required": true, "source": "vars" },
    { "name": "CASU_AUTH_URL", "secret": false,
      "required": false, "source": "vars" }
  ],
  "pinned_envs": [],
  "streaming_paths": [],
  "timeouts": { "header_s": 30, "body_s": 30, "preview_header_s": 30 },
  "notes": "js core direct (src/server.js); python app.py shim deleted slice 5, rollback = revert casu commit + proxy to python host. audit scheduler stays timer/main-owned, module never starts a second one."
};
