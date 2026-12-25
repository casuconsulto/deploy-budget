# lazy tenant hosts

one-box wave 2 (`specs/one-box-optimization-plan.md`): tenants are
modules inside one python host and one node host instead of one
systemd unit per tenant per env. imported on first hit,
idle-evicted after 12m (10–15m band), hot caps bound simultaneous
residency: python base 25 + hot 75 = bucket 100mb, node base 30 +
hot 40 = bucket 70mb. unit `MemoryMax` (driver manifest
`memory_max_mb`) is the cgroup wall at the bucket.

- `python_host.py` :8146 — stdlib `BaseHTTPRequestHandler` tenants
  driven over in-memory rfile/wfile. pilots: agenda, digest,
  affect (cap 8 each), importing the same `app.py` the canonical
  units run; canonical units untouched and still serving — they
  are the rollback.
- `node_host.mjs` :8147 — vercel-shim-shaped tenants
  (`module.exports = async (req, res)`). pilot: rng (cap 12),
  code synced from `taskitus/rng/api`.
- config: `python-tenants.json` / `node-tenants.json` — tenant →
  module, cap, per-env `data_dir` / `secret_dir` / `env_file` /
  `vars`. secrets are paths only in git; values load from the
  env's own env file at import.
- env partition: host-router derives env (`?env=` > prod default)
  and asserts `x-casu-tenant` / `x-casu-env`, stripping client
  copies. missing/mismatched assertion or undeclared env = 403
  refusal, never another env's data. python instances get their
  own environ dict via an `os` shim (process-global environ never
  holds tenant secrets; module top-level reads during import see
  the process env, which has none — a tenant that needs secrets
  at import time stays its own unit). node applies instance vars
  to `process.env` around the handler call, serialized per
  instance; a tenant reading `process.env` outside its handler
  (timers, top level) is not partitionable here.
- prod pilot instances read the canonical data dirs/secrets
  (parity proof); preview instances get fresh partitioned dirs
  under the host root (secret dirs mode 700) and no secrets.
- accounting: `GET /__lazy/accounting` loopback-only — per-tenant
  resident/cap/hits/cold-starts/evictions/idle/import-ms, host
  pss/rss/swap-pss. `GET /__lazy/health` is the public shape.
  reached publicly only through the router verification handles
  (`api.casuconsulto.click/lazy-py`, `/lazy-node`); no canonical
  host or path flips in wave 2a/2b.
- eviction proof config: `LAZY_IDLE_TTL_S=3 LAZY_PORT=8148
  python3 python_host.py` (same env names for node), hit a
  tenant, watch accounting flip resident → evicted.
- vault is not a pilot: partition proof gates shared-host vs own
  unit on ec2 (oz, 2026-12-25); everything lands on ec2 either
  way. tailscaled stays (delegate system).

tests: `python3 tenant-hosts/test_python_host.py`,
`python3 tenant-hosts/test_router_lazy.py`,
`node --test tenant-hosts/test_node_host.mjs`.

rollback: stop `lazy-python-host` / `lazy-node-host`, remove the
`/lazy-py*` + `/lazy-node*` caddy handles; canonical units never
stopped, nothing to restore.

## wave 2c (2026-12-25)

- python tenants now agenda/digest/affect/registry/discourse/
  cads (caps 8/8/8/8/10/10). registry/discourse/cads prod
  instances read the canonical dirs/data/secrets; preview
  instances read the existing `*-preview` dirs — the
  env-collapse parity proof. canonical + preview units
  untouched, still serving; they are the rollback. sibling
  modules (discourse/cads `redact.py`, cads `capture.py`) load
  namespaced per instance.
- node tenants now all six shim tenants: rng, dashboard, hub
  (projects-hub iop/cad-pems/hub-runtime via
  `wrappers/hub-wrapper.js`; bouncer is not shim-hosted),
  themes (ESM router via `wrappers/themes-wrapper.cjs`, chdir
  around the call; ESM graph stays in the loader cache after
  eviction), music, daily. cap 12 each, hot cap 40 bounds
  simultaneous residency — wake-all evicts coldest, it does
  not hold all six. per-env tenant dirs give prod/preview
  separate require-cache entries and module state.
- partition fixes from the 2c audit: instance env is applied
  around import as well as the handler call (dashboard
  `_travel-live` reads env at top level), and tenant calls
  serialize host-wide — per-instance queues let two tenants
  observe each other's `process.env` concurrently.
- no secrets copied for node tenants: secrets moves are oz
  authority, so prod node instances run secretless until a
  flip. dashboard health reports `kv:false`, music uses its
  per-env file store (`MUSIC_KV_FILE` in its data dir, passkey
  registry partitioned there), hub iop state 503s without kv
  env exactly as the shim does today. dashboard's top-level
  `../../.env` load finds no file in the tenant layout and
  cannot leak another tenant's env into `process.env`.

## env/secret audit — remaining lazy tenants

not onboarded, blocker named (secrets column = env names only):

- tasks — FastAPI; needs an ASGI adapter in the python host.
  TASKS_READ_TOKEN, TASKS_BRIDGE_TOKEN.
- infra / markus-mirror / elicit — static+api split unwired
  (frontend S, api L). infra carries harness/elicit/vault
  tokens; elicit passkey rp is host-derived, login proof owed
  per property before any flip.
- vault — partition proof gate: shared python host vs own
  unit on ec2, oz call. VAULT_SECRET, VAULT_AGENT_TOKEN.
- ransom / blog-api / aohell / player-api / deploy-budget /
  casu-api — wave 3 cap work first (heap inspection verdicts
  in the plan); deploy-budget also holds backup s3/r2 keys,
  writer-only tenant.
- trackist-projects — api tenant under trackist host once
  router dispatch by property host exists.
