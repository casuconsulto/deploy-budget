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

- tasks — onboarded as the first ASGI tenant (lane C below),
  not flipped; canonical + preview units still serving.
- infra / markus-mirror / elicit — static+api split unwired
  (frontend S, api L). infra carries harness/elicit/vault
  tokens; elicit passkey rp is host-derived, login proof owed
  per property before any flip.
- vault — partition proof gate: shared python host vs own
  unit on ec2, oz call. VAULT_SECRET, VAULT_AGENT_TOKEN.
- ransom / blog / aohell / player / casu / deploy-budget —
  onboarded wave 3 (sections below); backup s3/r2 keys stay in
  the canonical budget unit.
- trackist-projects — api tenant under trackist host once
  router dispatch by property host exists.

## wave 3 casu tenant (2026-12-25)

- casu onboarded cap 30: module from the casu-preview tree
  (`/home/ubuntu/casu-preview/app.py`), prod/preview instances
  partitioned by env vars only — data dir, deploy-token file,
  audit store, registry-doctor file per env; base `/casu` is the
  tenant segment in both envs. config is read at request time
  from the instance environ, so env-collapse needed no second
  module copy. canonical `casu` + `casu-preview` units untouched
  and still serving `/casu` + `/casu-preview`; they are the
  rollback, no canonical flip.
- cap work in the tenant: compact json behind a byte-capped ttl
  payload cache (`CASU_CACHE_MAX_BYTES`, default 1MiB, lru,
  oversize served uncached), audit history tail-read with a byte
  budget (never whole-file), registry-doctor byte-capped chunked
  read, storage-audit bounded top-15 heap, `malloc_trim` after
  heavy collectors/cache eviction; preview unit carries
  `MALLOC_ARENA_MAX=2` + `MemoryMax=30M` as the cgroup proof.
- audit scheduler runs only in the own unit (`__main__`); the
  lazy tenant serves cached reads + on-demand collector runs and
  appends to the same per-env audit store. scheduler ownership
  moves with the eventual flip, not before.

## wave 3 switch-writer tenant (2026-12-25)

- deploy-budget onboarded writer-only, cap 25:
  `service/switch_writer.py` (+ `toggle.py` sibling) in the
  lazy python host. routes `/lazy-py/switch-writer/health`,
  `.../switch/<slug>/mode` (public), `.../switch[/<slug>]`
  (bearer; POST flips + ledgers channel=switch, same shape as
  `app.flip_switch`). prod instance writes the canonical
  ledger db and reads only the `BUDGET_TOKEN` line of the
  canonical `.env` — backup keys never enter the tenant
  environ; preview instance has its own db + secret dir under
  the host root (token absent = fail closed). canonical
  `/budget/switch*` + budget unit untouched, still serving;
  they are the rollback, no canonical flip.
- cap work in the canonical unit (same change): streaming
  ingest (tar stream, 64mb total decompressed cap, incremental
  secret scan, staging spool), sendfile/stream active-file +
  prod-bundle serving, bounded threads + one ingest at a time,
  streamed backup snapshot/objects, `MALLOC_ARENA_MAX=2`,
  malloc_trim after ingest, `MemoryHigh=40M`/`MemoryMax=64M`
  on `budget.service` (the unit also carries ssr/backup; the
  cap-25 wall is the tenant's).

## wave 3 ransom tenant (2026-12-25)

- ransom onboarded preview-only, cap 40: api is stdlib-only
  (`web/tenant.py` strips the `/ransom` prefix, `web/server.py`
  sibling with per-env environ; env from router assertion, no
  switch/shell fetch). say spawns `web/render_worker.py` — the K
  subprocess (flock-serialized box-wide, `MALLOC_ARENA_MAX=2`,
  numpy only on render cache miss, exit returns the arena);
  chunked dsp (true-peak/rms/wav-write blockwise, in-place
  gains, malloc_trim) in the ransom repo.
- ec2 preview instance is secretless and corpusless: health /
  shell / me answer, auth 503, say 401. prod env is not declared
  (403 refusal) — corpus (db+blobs), passcode/service secrets,
  and numpy for the worker are the migration blockers, oz
  authority; canonical + preview units on cloudzy untouched,
  rollback, no flip. worst-case proof on cloudzy preview:
  api pss after a 60-word render (worker peak measured local
  58mb maxrss at 52 words/16.7s, api pss 12mb, numpy never in
  the api process).

## wave 3 player/blog/aohell (2026-12-25)

- player node tenant, cap 35: `wrappers/player-wrapper.js`
  mounts the canonical `service/player-api.js` route under
  `/player`; per-env tenant dirs, partitioned fresh store +
  library cache, no secrets copied. cap work in the player
  repo: corpus held once (`_corpus.js`; `_meta.js` is a
  generated shim whose entries are the `_tracks` rows, lazy
  load), no rebuild row copies, no raw+added duplicate (disk
  cache entries derived from transformed rows), `/data.json`
  + `/library` streamed per-track (byte-identical), search
  over precomputed haystacks, station size cache LRU-capped,
  `--max-old-space-size=64` on the own units (host already
  48). named limits: `radio.mp3` refused 501 in the tenant
  (long-lived stream vs buffered serialized host; canonical
  stream untouched), no `LIBRARY_SUBSCRIBE` (held SSE would
  pin the corpus past eviction; delta-sync on hit instead —
  pinned-tenant vs hot-cap is the flip decision), store/
  passkey/secrets move is oz authority at flip. canonical
  player-api + preview + tunes-prod untouched, rollback.
- blog python tenant, cap 25: canonical `app.py` + `redact.py`
  sibling imported in place; prod/preview db + env file +
  deploy-token partitioned per env (existing canonical/preview
  dirs), `BASE=/blog` is the tenant segment in both envs.
  frontend: shell is the router S tenant (wave 1) + static
  export fallback; blog-web ssr origins untouched rollback.
- aohell python tenant, cap 15: first package tenant —
  host gained namespaced package loading (relative imports,
  per-submodule os shim), `strip_prefix`, `app_factory`
  (`aohell.service.make_app`), chunked-response dechunking,
  x-forwarded-for client ip for per-ip caps. per-env package
  dirs + fresh partitioned db, generation off (canonical db +
  groq secret stay on cloudzy, no copy — generation in the
  tenant is the flip blocker, plus buffered-host streaming:
  baud/streamed generation arrives whole, router 30s lazy
  timeout bounds it). shell static files serve from the
  tenant; canonical/preview cloudzy units untouched rollback.
- no canonical flips in this lane; proof is the lazy handles
  (`/lazy-node/player/...`, `/lazy-py/blog/...`,
  `/lazy-py/aohell/...`, `?env=preview`) + accounting.

## wave 3b slice 1 canonical flips (2026-12-25)

- flipped canonical routing to the lazy python host via
  host-router for agenda, digest, affect, registry (+preview),
  discourse (+preview), cads (+cads.preview host), casu
  (+preview), and deploy-budget switch paths only
  (`/budget/switch[/<slug>[/mode]]`, regexp matcher so
  `/budget/switchfoo` and `.../mode/extra` stay on the budget
  unit). caddy rewrites the canonical path to
  `/lazy-py/<tenant>/...`, proxies to host-router :8145, and
  forces env (`uri query -env` prod, `uri query env preview`
  preview) so a client `?env=` can never cross envs on a
  canonical path; `/lazy-py/...?env=` remains the explicit
  lazy handle. registry manifests now carry these blocks as
  caddy snippets (driver `apply_caddy` idempotent against the
  live file, verified), so a future service deploy does not
  revert a flip.
- proof per property: baseline canonical health/token/body
  hashes matched post-flip (agenda extras 401, digest latest,
  affect readout, registry/discourse/cads health+token both
  envs, cads lifelog + preview root manifest, switch mode +
  unauthed 401s, budget/ingest health + token untouched).
  named diffs: registry/discourse preview manifest endpoint
  links name the prod base (`BASE` is a top-level env read,
  tenant preview instance serves under `/registry` /
  `/discourse`; data partition verified by counts), casu prod
  now serves the env-collapse code shape (`mode: read-only`,
  `env` field, compact json; was `read-only v1` pretty) and
  casu-preview manifest base is `/casu`.
- old units stopped+disabled after proof: agenda, digest,
  affect, registry, registry-preview, discourse,
  discourse-preview, cads, cads-preview. held: casu +
  casu-preview stay active+enabled as audit-scheduler owners
  (scheduler only runs under `__main__`; stopping waits
  scheduler extraction to its own unit/timer), budget stays
  (ssr/ingest/backup + rest of `/budget`).
- rollback per property: restore the named caddy backup
  (`/etc/caddy/Caddyfile.bak-wave3b-<property>-<ts>` on ec2),
  reload caddy, `systemctl enable --now` the old unit(s).
  backups: agenda 20261225224157, digest 20261225224214,
  affect 20261225224228, registry 20261225224241, discourse
  20261225224303, cads 20261225224323, casu 20261225224341,
  switch-writer 20261225224358 (utc).
- deploy caveat: tenant code is the canonical `app.py` in each
  project dir; a service deploy syncs code + restarts the old
  unit (resurrecting it) while caddy keeps serving the tenant,
  and a resident tenant keeps old code until idle eviction
  (12m) or lazy-host restart. token verify reads the token
  file per request, so it can pass on stale resident code.
  deploy path for flipped tenants needs a tenant-aware shape
  (sync + evict/restart lazy host, no unit restart) — named
  debt, not built in this slice.

## wave 3b slice 3 (2026-12-25): blog flipped, player/aohell/ransom held

- blog api FLIPPED: canonical `api.casuconsulto.click/blog*` +
  `/blog-preview*` now route caddy → host-router lazy dispatch
  (`uri replace /blog /lazy-py/blog`, env forced in caddy:
  prod strips `?env=`, preview sets `env=preview` — cross-env
  query proven inert both ways). tenant shares canonical
  prod/preview db + env file + deploy token, so parity was
  byte-identical pre/post (health, posts 859372B, feed,
  preview health/posts, both deploy-token hashes; unauth
  write 401; canonical blog shell homepage/post/feed 200).
  `blog.service` + `blog-preview.service` stopped+disabled
  after proof (8021/8022 closed). rollback: restore ec2
  `/etc/caddy/Caddyfile.bak-wave3b-blog-20261225224355`
  (pre-flip; `-router-20261225224503` is the direct-assertion
  intermediate) + `systemctl enable --now blog blog-preview`.
  no dns change (api host already ec2). canonical
  `blog.casuconsulto.click` shell + blog-web ssr origins stay
  cloudzy: frontend static-S parity is held (static export
  lacks draft-key links + comment freshness; router shell
  upstreams 8087/8088 don't exist on ec2, shell token not
  copied). residual: driver deploy of blog-api syncs tenant
  code into `~/blog`, resident tenant instance picks it up
  on idle-evict (12m) or lazy-python-host restart.
- player HELD (no flip, canonical untouched): tenant
  health/library (4399409B)/radio.pls byte-identical, but
  `radio.mp3` is 501 in tenant vs canonical 200 audio/mpeg
  stream, no `LIBRARY_SUBSCRIBE` in tenant (canonical
  player-api ec2 + player-prod cloudzy both subscribe=1),
  tenant secretless with fresh store vs canonical
  store.json 9.0MB + `.env` mode 600 (passcode hash, pond,
  bidipoqo, command keys). secrets/store move is authorized
  but not done while held — it would fork state. flip needs
  an oz decision: accept radio/subscribe loss, split-route
  radio+subscribe to the own unit (keeps its ~122MB pss
  resident, negating the cap-35 saving), or streaming/
  pinned-tenant host work. tunes shell + player-prod +
  preview-player stay cloudzy (switch=preview).
- aohell HELD: tenant shell byte-identical + health ok, but
  generation off, fresh db, empty secret dirs on ec2 vs
  canonical groq `.env` mode 600 + canon db on cloudzy
  (prod wal 152K, preview wal 1.83M). buffered lazy host +
  router 30s timeout regresses streamed generation and
  `POST /_aohell/connect` vs the canonical streaming shell
  proxy; ec2 router shell upstreams 8078/8079 are dead and
  the shell token isn't on ec2. secret/db move authorized,
  not done while streaming is the blocker (copy would
  fork/stale). unblock = streaming-capable dispatch (or
  accept buffered generation with a raised timeout, oz
  call), then secret+db copy mode 600, generation parity
  test on the lazy handle, shell token + caddy/dns flip.
- ransom HELD: tenant preview-only, secretless/corpusless
  (prod assertion 403 proven); canonical corpus on cloudzy
  is db 339MB mode 600 + blobs 5.7G + renders 46M +
  flags.db + `.env` mode 600. ec2 disk free 40G fits the
  corpus; numpy is absent on ec2 (render worker needs it;
  worker peak ~58MB maxrss vs cap-40 tenant accounting);
  passcode/guest auth parity can't be proven without oz's
  passcode. corpus/secrets move authorized. unblock
  sequence: snapshot-consistent db copy + blob delta sync
  (preview shares corpus via symlinks today), numpy install
  for the worker, prod env declaration in tenant config,
  secrets mode 600, auth/say parity proof, then api handle
  + dns flip with cloudzy units as rollback.

## wave 3b slice2 canonical flip (2026-12-25)

- rng/dashboard/hub(apex+www+iop)/themes/music/daily canonical
  dns flipped cloudzy -> ec2 (casu dns edit, ttl 600). ec2 caddy
  vhosts reverse_proxy host-router :8145; router `host_tenants`
  dispatch (generated in router/generate-config.mjs) replicates
  the cloudzy vhost route shapes: fn paths -> lazy-node tenant
  with env=prod forced and `?env=` stripped (shim parity: api was
  always prod, switch governs the shell bundle), statics from
  canonical-statics roots, shell from budget :8008 `/ssr/<slug>`
  (themes/daily: static shell roots `/srv/preview/themes/dist`,
  `/srv/daily-prod/www`).
- moves cloudzy -> ec2, mode 600, values never printed:
  dashboard `.env` -> `secrets/dashboard/prod/.env`,
  dashboard `data/store.json` -> `data/dashboard/prod/store.json`,
  music `/tmp/music-explorer-kv.json` ->
  `data/music/prod/music-kv.json`; per-tenant `.deploy-token`
  into each tenant dir; statics trees canonical-statics
  dashboard+hub, daily-prod/www, preview/themes/dist re-synced.
  hub iop kv remains unconfigured exactly as on the shim.
- registry service channels for the six now sync ec2 tenant dirs
  + restart lazy-node-host (rng driver deploy token-verified
  post-flip). dashboard env_files left the manifest: driver
  assembles `root/.env`, which dashboard's top-level `../../.env`
  load would leak into the shared process.env — secret rotation
  is a tenant env_file edit + host restart.
- vercel-shim on cloudzy stopped + disabled after all six
  flipped and canonicals re-verified 200. rollback: dns back to
  cloud.casuconsulto.click (apex A 172.86.85.253) +
  `systemctl enable --now vercel-shim` on cloudzy; cloudzy
  vhosts untouched. dashboard store / music kv writes after the
  flip live only on ec2 — copy back before any rollback.
- preview hosts (`*.preview`) unchanged on cloudzy.

## wave 3b player flip (2026-12-25): pinned-streaming tenant

- player prod FLIPPED: canonical `api.casuconsulto.click/player*`
  now routes caddy → host-router lazy dispatch
  (`uri replace /player /lazy-node/player`, `?env=` stripped,
  env=prod forced) to the pinned player tenant. pinned shape:
  preload at host start + `warm()` starts the library
  subscribe (`LIBRARY_SUBSCRIBE=1`, outbound pond SSE held),
  never idle/hot-cap evicted, env applied permanently (stream
  + subscribe timers read `process.env` outside handler
  calls); foreign tenant calls scrub player env_file secret
  keys for the call duration. `radio.mp3` is a real
  long-lived stream: host streaming passthrough (real req/res,
  no host queue, refcount held) + router `streaming_paths`
  chunked proxy, no post-header timeout. hot cap 40→47
  (pinned 35 + one shim 12), unit `MemoryMax=100M` /
  heap 64 (peak 94.7M cgroup incl 48M file cache, anon 41M;
  pinned OOM must not take the six shim canonicals).
- store/secrets migrated mode 600: `~/player-api/.env` →
  `secrets/player/prod/.env`, store → `data/player/prod/
  store.json`, deploy token → tenant dir. cap work found by
  parity: canonical store 9.48MB was 9.27MB expired entries
  (351/485 keys); parsing it under the 48MB heap cap
  OOM-aborted the host. player `_store` now sweeps expired
  on init + before save (66d0eba), migrated store pre-swept
  to 213KB / 134 live keys.
- parity pre/post flip vs canonical baseline: health,
  `.deploy-token`, library (4399409B), radio.pls byte-hash
  identical; now track-eq paused; auth-wrong 401 both;
  radio.mp3 200 audio/mpeg 94KB/6s tenant + canonical;
  subscribe outbound conn ESTAB from host pid. named diff:
  `radio.json` phase `off-air` (tenant station state fresh)
  vs canonical `paused`, same current track; next heartbeat
  re-observes. driver deploys token-verified: host-router,
  lazy-node-host, player-api (service channel now syncs
  `tenants/player/prod` + restarts lazy-node-host; secret
  rotation = edit `secrets/player/prod/.env` + host restart).
- `player-api.service` stopped + disabled after proof
  (:8019 closed). footprint: host PSS ~59MB + swap 6MB with
  player resident (was player-api alone PSS 132MB + host
  ~40MB); ec2 available 208→232MB.
- preview HELD: `player-api-preview` unit + `/player-preview`
  + `player.preview` handles unchanged, still subscribe=1.
  preview tenant is non-pinned/secretless; cap 35+35 > hot 47
  means it cannot co-reside with pinned prod (admission 503,
  named) — preview radio/subscribe stay on the unit
  (PSS ~7MB, mostly swap).
- rollback: restore ec2
  `/etc/caddy/Caddyfile.bak-wave3b-player-20261226032622`,
  reload caddy, copy tenant store back to
  `~/player-api/data/store.json` (writes after flip live
  only in tenant store; sweep keeps it live-sized, old unit
  reads it fine), `systemctl enable --now player-api`.
  no dns change (api host already ec2). tunes shell +
  player-prod stay cloudzy, switch=preview.

## wave 3b aohell flip (2026-12-25): streaming tenant

- streaming dispatch: python host `_TenantWriter` forwards tenant
  chunks as written (dechunking incrementally, split frames ok);
  router `proxy_lazy`/`proxy_raw`/shell proxy stream chunked with
  header/body inactivity timeouts. aohell route timeout 240s
  (groq retries + incomplete-generation retry + baud throttle);
  canonical preview header budget 30s before prod fallback
  (was 10s in canonical shell). client disconnect raises
  BrokenPipe into the tenant, so aohell drain-to-canonize holds.
- migrated mode 600, values never printed: groq `.env` + canon
  sqlite + deploy tokens cloudzy → ec2 tenant secret/data dirs;
  final snapshot preview 62 artifacts/29 forks, prod 3/3, no
  delta after stop. generation on (config var removed).
- canonical/preview/prod-origin are router `lazy_shell` hosts;
  dns aohell CNAME → ec2, explicit A for preview/prod-origin
  (wildcard was cloudzy); certs obtained; switch stays preview.
- proof: shell/canon byte-identical ec2 vs cloudzy; badge
  cookie, noindex partition, reflectionbot 403; generation
  progressive chunks (ec2 preview guestbook 682 chunks/60.6s,
  first 45.2s under groq backoff; canonical first chunk 3.78s).
  groq length-truncation/IncompleteRead frequent that night —
  aohell retry/not-canonize behavior, not dispatch. driver
  token-verified: aohell-shell, aohell preview, aohell prod.
- cloudzy `aohell`/`aohell-preview`/`canonical-shell-aohell`
  stopped + disabled, ports closed, caddy untouched.
- rollback: dns aohell CNAME back to `cloud.casuconsulto.click`,
  delete explicit preview/prod-origin A records (wildcard
  cloudzy resumes), cloudzy `systemctl enable --now aohell
  aohell-preview canonical-shell-aohell`; copy ec2 canon db
  back first (post-flip writes live only on ec2). ec2 caddy
  backup `/etc/caddy/Caddyfile.bak-wave3b-aohell-20261226032305`.

## wave 3b blog shell flip (2026-12-25)

- blog-web ssr tenant, cap 8: per-env code trees
  (`tenants/blog-web/{prod,preview}/web`, env `module`/`siblings`
  override in the python host), `strip_prefix /blog-web`,
  secretless (no write token in the web tier; draft-key links
  only), both envs read the prod api. env/api-base are
  request-time reads in `web/app.py`. this is the parity answer
  to the held static-S frontend: the ssr handler fetches the api
  per request, so draft-key links render (banner + noindex,
  wrong key 404) and approved comments are fresh at request
  time; no static export in the serving path. `api_fetch`
  retries transient 502/503 twice (sibling-tenant admission).
- canonical + preview + prod-origin hosts are router
  `lazy_shell` entries (slug `blog`: switch + `casu-env-blog`
  cookie + `blog-env-mode` expiry preserved,
  `x-canonical-preview` router-set, canonical no-store +
  robots-strip, origin hosts force env, preview origin keeps
  noindex). dns: blog CNAME → ec2, explicit A
  `blog.preview`/`blog-prod.preview` → 54.204.96.124 ttl 600
  (ids 614265150/614265340); certs obtained. driver
  token-verified: blog preview, blog service (prod origin),
  blog-shell canonical, lazy-python-host, host-router.
- proof vs cloudzy baseline: preview body byte-identical
  (21141B, same sha256); canonical/prod body differs only by
  the preview-proven embed identity lines (theme-color +
  favicon + manifest, +168B — cloudzy prod code was dec 16,
  preview dec 20); post/oz/tacitus +168B same diff, feeds +
  og asset + css byte-identical, og tags canonical. draft
  fixture (created, key-link 200 banner/noindex/no comments
  on cloudzy + ec2 prod/preview, wrong key 404, row deleted,
  404 after) and held-comment fixture (intake 201 held, not
  public, deleted) — no approved comments existed to compare.
- cap correction same night: blog api cap 25→10, blog-web
  15→8, plus bounded 3s hot-cap admission wait in the python
  host. declared caps caused 503 admission refusals →
  canonical 502s under concurrent flips while host pss was
  ~28mb and est module bytes <100kb per tenant.
- cloudzy `canonical-shell-blog` + `blog-web` +
  `blog-web-preview` left active+enabled as rollback (not
  stopped: no state to fork, web tier is stateless).
  rollback: blog CNAME back to `cloud.casuconsulto.click`,
  delete the two explicit preview A records (wildcard cloudzy
  resumes). ec2 caddy backup
  `/etc/caddy/Caddyfile.bak-wave3b-blogshell-20261226031713`
  (pre-flip; driver snippet deploys made their own backups).

## wave 3b ransom flip (2026-12-25)

- ransom canonical + preview + api flipped cloudzy -> ec2 lazy
  tenant (cap 20/env, wave3 cap40 ceiling): canonical/preview
  hosts are router `lazy_shell` entries (query>cookie>switch on
  canonical, preview host forces preview, preview GET/HEAD
  fail-open to prod); api `/ransom` + `/ransom-preview` caddy
  handles force prod/preview env (cross-env `?env=` inert).
  dns: `ransom` A 172.86.85.253 -> 54.204.96.124 (id
  610810703), explicit `ransom.preview` A 54.204.96.124 ttl
  600 (id 614267939, overrides `*.preview` wildcard); certs
  obtained. cloudzy caddy vhosts bridge stale dns to ec2
  (backup `Caddyfile.bak-wave3b-ransom-20261226034416` there;
  ec2 backup `Caddyfile.bak-wave3b-ransom-20261226033922`).
- corpus/secrets migration: snapshot-consistent db (backup
  api, final delta with cloudzy units stopped: 339,300,352B,
  integrity ok, artist 41/blob 603/edl 43/song 309/word
  483035) + flags.db (verdict 2) + blobs 603 files
  6,065,491,288B (filename=sha256, all content hashes
  verified on ec2, name-manifest identical cloudzy) +
  renders prod 114/preview 38 (hash manifest identical) to
  `data/ransom/prod`; preview symlinks db+blobs to prod
  (cloudzy shape), own renders. direct cloudzy->ec2 rsync
  via temporary from-restricted key, removed after. secrets
  `.env` byte-identical to cloudzy (454B, hash compared,
  values never printed) mode 600 in `secrets/ransom/{prod,
  preview}` (dirs 700), driver env assembly from
  `~/.config/ransom/*` thereafter. numpy 1.26.4 apt
  installed ec2 (cloudzy parity; ffmpeg rubberband filter
  already present).
- auth parity without passcode exposure: passcode/guest/
  guest2/service-token hash-of-value equality local vs
  cloudzy vs ec2 env; wrong passcode 401 (not 503) both
  envs; service-token me/corpus/coverage/say; session cookie
  minted from the shared secret accepted both envs (existing
  cookies survive), flag unknown-word 400 session vs 401
  anon. correct-passcode acceptance follows from hash
  identity, never tested with the value.
- parity vs canonical: health/shell (mode-string only)/og/
  corpus (10231B)/coverage (4285B) hashes identical all four
  surfaces; say seed 343 same render id/duration/words, wav
  byte-identical. coverage was 44s tenant (row-scan heap,
  router 30s timeout, hot-cap 503s): sql-aggregated +
  db-stat cache in ransom repo, 5.1s cold/0.75s cached,
  exact hash. router timeout ransom 120s (say render).
  cap 40->20/env admission: host pss ~21mb total with both
  ransom envs + aohell resident, est module 62kb; worker K
  peak 49mb maxrss (14-word render, 9.5s). driver
  token-verified: ransom preview, ransom service,
  lazy-python-host, host-router.
- cloudzy `ransom` + `ransom-preview` stopped + disabled
  after proof. rollback: dns `ransom` A back to
  172.86.85.253, delete explicit `ransom.preview` A
  (wildcard cloudzy resumes), restore cloudzy caddy backup
  above, `systemctl enable --now ransom ransom-preview`
  there; copy ec2 db/flags/renders back first (post-flip
  writes live only on ec2). named debt: single code tree
  both envs (preview deploy syncs prod code; resident prod
  instance keeps old code until evict/restart — per-env
  code trees are the follow-up), hot-cap admission can 503
  under concurrent in-flight tenants.

## wave 4 add-on: ransom blob alignment to la.playa (2026-12-25)

- premise checked, mostly false: ransom corpus (603 blobs,
  6,065,491,288b, ec2 `lazy-python-host/data/ransom/prod/blobs`)
  audited against la.playa media (ec2 `~/music-audio`,
  14,071,559,159b, 2,768 mp3s, audio.casuconsulto.click root;
  player-api prod already ec2 tenant wave3b). only 12 blobs
  (43,671,900b, all mix stems) exist byte-identical in
  `music-audio/youtube/`. 112 songs are in la.playa with
  different mix bytes (1,141,444,752b mixes), 185 absent
  (3,675,761,668b mixes, mostly spoken vocal=mix), demucs
  vocal/instrumental stems are 294 blobs / 1,204,612,968b of
  derived corpus la.playa never carried.
- aligned subset done: 12 `blobs/<sha256>.mp3` symlinked to
  the la.playa files, duplicate copies deleted (preview shares
  prod blobs, both envs at once). rollback snapshot kept until
  proof, then deleted; manifest + before/after proof in ec2
  `~/backups/ransom-wave4-align-rollback/`, manifest committed
  in ransom repo `docs/blob-alignment-manifest.json` (1d3162f,
  tool `tools/blob_alignment.py` audit/apply/check/rollback).
- proof: seeded say seed 343 ("we never love the money",
  edl fd096ad57d5a8f5b), 12 host-bed renders over each aligned
  mix, and coverage payload (23,526 unique / 479,855 instances)
  hashed byte-identical before/after (proof json sha256
  dca190d2... both runs). canonical + preview health 200
  after; no code deploy, no tenant restart (data-plane only),
  host MemoryCurrent 19.5mb post-proof.
- footprint/disk: blobs du 6,065,491,288 -> 6,021,820,237b
  (-43,671,051b); ec2 disk 54% used, 35.8gb avail after.
- blocker for dropping the rest, named not staged: remaining
  corpus is not duplication. dropping it means ingesting 185
  ransom-only songs into the la.playa library (stems still
  apart) or re-deriving stems/transcripts/offsets against
  la.playa bytes for 112 differing songs (renders change) —
  oz call either way. "everything on ec2" also not literal
  yet: tunes shell / player-prod / player preview still
  cloudzy, switch=preview; aligned subset does not depend on
  them. coupling: renaming a `music-audio/youtube/` file
  breaks that song's mix stem (host renders only);
  `blob_alignment.py check` names drift, rollback from vm
  corpus copy + manifest.

## wave 4 heavy/misc (2026-12-25)

- gigglebitch-api thinning (gigglebitch repo aad0480): lazy
  httpx/webauthn imports, malloc_trim after init, arena cap.
  fresh import rss 93mb -> cgroup current ~37-44mb, footprint
  190 -> 50 (pss 44-45 fresh, swap reclaim under MemoryHigh
  pushes footprint back up over time; resident pss is the
  cap48 measure). unit drop-ins ec2: api MemoryHigh=48M
  MemoryMax=96M, renderer sidecar MemoryHigh=48M
  MemoryMax=64M (was 512M). K socket-idle not taken for the
  api: loopback /health poll 2867/day defeats idle-exit.
  rollback: restore `*.bak-wave4-20261225` in
  /home/ubuntu/gigglebitch-api, remove the two drop-ins,
  restart both units.
- vault ec2 own unit cap12: tenant partition proof failed
  as-is (CFG set only in main(), load_env mutates process
  environ, identity global; import-as-tenant db() KeyError),
  so plan fallback own unit, not shared python host.
  db+identity snapshot hash-verified mode 600, counts
  15 requests / 63 audit both boxes, identity pubkey
  identical, dns vault A 172.86.85.253 -> 54.204.96.124
  (id 613778770), cloudzy caddy stale-dns bridge
  (backup Caddyfile.bak-wave4-vault-20261226035737),
  cloudzy vault stopped+disabled, driver token verified.
  brief canonical 502 (~1m) while ec2 cert issued.
  footprint 12-13, pss 10, MemoryHigh12/Max24.
  rollback: dns back, restore cloudzy caddy backup,
  copy ec2 db back, `systemctl enable --now vault` cloudzy.
- 343-harness ec2 cap22: binary + kernel state snapshot
  (events 1655) + harness.env + providers.toml migrated
  hash-verified mode 600 to /home/ubuntu/343-harness +
  /home/ubuntu/harness-home; unit harness.service
  MemoryHigh22/Max56 loopback 18085 direct (ec2
  harness-tunnel stopped+disabled; 18085 consumers
  unchanged). footprint 16, pss 16, cgroup peak 21mb.
  no driver service spec: binary not in git and building
  on the 1gb box is not viable — deploy debt named.
  harness-gate is the wave4 slice-A socket-activated K
  tenant (cap8, idle 10m) upstream 18085 = local harness;
  dns harness A -> ec2 (id 612988780), cloudzy
  harness+gate stopped+disabled, cloudzy caddy bridge
  (backup Caddyfile.bak-wave4-harness-20261226040048),
  driver token verified, enrolled 4. cloudzy infra
  harness leg: harness-ec2-tunnel.service there
  (8085 -> ec2:18085, from-restricted key) until infra
  moves. rollback: dns back, restore cloudzy caddy
  backup, copy kernel db back, enable --now harness
  harness-gate cloudzy, re-enable ec2 harness-tunnel.
- journald cap20 ec2: journald.conf.d SystemMaxUse=64M
  SystemMaxFileSize=8M RuntimeMaxUse=16M + unit drop-in
  MemoryHigh=20M MemoryMax=32M (hard 20 risks journald
  OOM/log loss; bucket is pss20). measured after:
  pss 15-20, footprint 16-20, MemoryCurrent ~20mb,
  logger probe landed. rollback: remove both drop-ins,
  daemon-reload, restart systemd-journald.
- system bucket ec2 measured 2026-12-25 night: caddy
  pss 57-74 (vhost count growing with flips, over its
  60 line), journald 15-20, tailscaled 0 (inactive ec2;
  still cloudzy — delegate move will add ~15-19),
  systemd/init 5, polkit/dbus/logind/rsyslog ~5,
  getty/cron/chrony/ssh-listener ~0, unattended pss0
  foot9. bucket total pss ~85-98 vs budget 122.
  ec2 total pss ~505, mem_available ~235mb, swap used
  ~923mb at measure (parallel wave4 slices in flight).

## lane C python tenant feasibility (2026-12-28)

- tasks onboarded, not flipped: python host gained ASGI
  tenants (`asgi_app` attr, per-instance event-loop thread,
  lifespan startup at import / shutdown at eviction, streamed
  response bodies, disconnect as BrokenPipe + http.disconnect;
  `sys_path` per-env for dependency dirs). tasks tenant cap 12:
  per-env code trees + data + env file from the canonical
  `~/tasks` / `~/tasks-preview` dirs (preview tree has no
  seed.json, its store stays the preview store — 1 task live,
  nominally empty), `passkey.py` sibling per env, shared
  `PASSKEY_STATE` + shared read/bridge/passcode secrets exactly
  as the two units run today, deps via each tree's venv
  site-packages (system python3 has no fastapi; the versioned
  venv path in config is the named debt — a host venv is the
  durable shape). router lazy list gained `tasks`, so the proof
  handle is `/lazy-py/tasks/...` (+ `?env=preview`) once host +
  router deploy; canonical `/tasks*` + `tasks.preview` host +
  both units untouched, they are the rollback. proof so far is
  local only: fake-asgi tests (lifespan, partition, streaming,
  disconnect, startup-refusal, eviction) + real tasks app under
  its venv python, both envs health/401/token/cross-env-token
  401, prod import 310ms first-fastapi vs preview 24ms shared
  graph. flip = caddy `/tasks*` + preview host to router lazy
  dispatch with env forced, parity proof, stop both units;
  export cron (`export_tasks.py` 02:00) reads the db file and
  does not care. found en route, pre-existing: tasks
  `seed_if_empty` insert has 19 columns / 15 bindings — an
  empty prod store with seed.json present crashes startup;
  live prod store is non-empty so it never fires, fresh-store
  bootstrap is broken upstream of the tenant work.
- budget full tenant: not straightforward, three named
  blockers. (1) routes span three prefixes (`/budget`,
  `/ingest`, `/ssr`) vs the one-segment tenant assertion —
  needs host alias prefixes (one instance, path unchanged),
  not three tenant entries (split ingest semaphore/caps).
  (2) request bodies buffer whole in host + router; ingest
  bundles cap at 50mb compressed, which undoes the streaming
  ingest cap work inside a 100mb host — needs request-body
  streaming, or a split where ingest POST stays on the unit.
  (3) authority: the canonical `.env` carries s3/r2 backup
  keys + vercel token; switch-writer precedent keeps backup
  keys out of the shared host, so a full tenant either moves
  that authority in (oz call) or onboards with an env
  allowlist and backup/reconcile stay unit/timer-owned
  (`reconcile_timer` is `__main__`-only; lazy-on-read covers
  `GET /budget`). handler shape itself fits (stdlib handler,
  backup/ingest/toggle siblings, call-time env, sendfile
  guarded to wfile copy). ssr is a hot canonical-shell path,
  so residency saving over the unit (MemoryCurrent ~40mb)
  is marginal anyway.
- bidipoqo: ASGI-able now (single-loop instance preserves
  bridge sse subscriber queues; strip_prefix `/bidipoqo`
  maps public + lazy-handle paths onto its `/api/bidipoqo/*`
  routes; heartbeat 15s inside the 30s router body bound),
  but stays isolated: publisher private key + bridge token
  are signing/wake authority in a shared host, the held
  bridge sse pins it resident against the hot cap in
  practice, and source is box-only (`~/bidipoqo`, no repo).
  direct loopback consumers (`:8004/api/...`, tasks dispatch)
  would also need rerouting at any flip.
- up: not a tenant. import-time secret capture + raise
  (`UPLOAD_TOKEN_SECRET`, `INDEXER_TOKEN`, files dir mkdir,
  screenshots init), screenshot describe worker thread +
  queue started at import (eviction leaks the thread, drops
  queued jobs), multipart uploads to 100mb video vs buffered
  request bodies, pillow/heif deps, root-path urls. own unit
  (socket-activated if anything) is the shape; registry
  always-on cap15 stands.
- archive: not a tenant. stdlib handler, but config + token
  are import-time top-level reads (process env, unpartitioned)
  and the 5s log-tail indexer thread is `__main__`-only —
  an evicted tenant serves a stale index. own unit stands.
- host-router: front door, cannot tenant itself.
- preview env-collapse check: player preview env exists in
  node-tenants (secretless, no store, radio announce off, no
  subscribe) but has 0 hits and can never admit: pinned prod
  cap35 + hot cap47 leaves 12, preview cap35 needs 35 and
  pinned never evicts — admission 503 by arithmetic, live
  resident_cap 47/47. collapse needs hot-cap/bucket growth
  (corpus x2 in a 100mb unit), corpus sharing between envs,
  or accepting the preview unit (MemoryCurrent ~9mb, store
  4k) as the cheap shape. tasks preview collapse is the
  tasks flip above; partition there is data + code tree,
  secrets/passkeys shared by design today.

## go rewrite assessment (2026-12-28, oz asked; fractional gains noted)

13 python tenants (caps sum 172mb, hot cap 75, bucket ~100mb)
vs 7 node tenants. no structural blocker to rewriting tenants
in go, but the host model changes: go cannot import/evict
modules in-process, so go tenants are either compiled into one
binary (all resident, no idle eviction, redeploy = whole host)
or separate binaries spawned on demand (units again, fast cold
start). gains, mostly fractional at estate traffic: lower base
memory (no interpreter; python host base ~25mb), smaller
per-tenant residency, static-binary deploys, type safety,
concurrency headroom nobody currently needs. losses: rewrite
risk/behavior drift across 13 services, python ecosystem bits
(aohell generation, blog rendering), lazy-eviction model.
host-router (611 lines python, chosen over node for the 35mb
bucket) is the one piece with no structural tie to python and
the clearest go fit. casu (cap 30, largest tenant) is the
expensive end; agenda/digest/affect/registry (cap 8) the cheap
end. javascript/bun tenants could instead join the existing
node-host pattern without a new host model.

correction + bun option (2026-12-28): go does have dynamic
loading (plugin .so, cgo/dlopen) but no unload and strict
toolchain version lockstep — no .net AssemblyLoadContext
equivalent. a go tenant host is buildable subprocess+rpc shape
(spawn on hit, kill on idle, cgroup caps), losing in-process
call cheapness. moving python tenants to javascript/bun
instead: joins the existing node-host pattern (7 tenants),
one host model estate-wide, shared code with casu/casu-mcp,
bun:sqlite/fetch built in, faster execution than python.
costs: same 13 rewrites, bun base memory is not obviously
below python's (jsc vs cpython), module eviction is
drop-the-reference only (esm graph stays in loader cache, as
node host already documents), python ecosystem pieces lost.
gains consolidation-shaped, not performance-shaped.

all-javascript estate (2026-12-28, oz curiosity, caddy stays):
rewrite scope = 13 python tenants + host-router (611 lines);
go services (go/minifier) unaffected unless separately chosen.
javascript everywhere does not require one process — router,
tenant host(s) can stay separate bun processes keeping today's
blast-radius boundaries. gains: one language estate-wide,
shared code router/tenants/casu/casu-mcp, one host model,
bun:sqlite/fetch, faster than python (fractional at traffic).
costs: 13 rewrites + drift risk, bun base memory not below
python's, module eviction drop-reference only, single-thread
event loop (blocking tenant stalls its host), env/secret
partition convention-grade in-process, python ecosystem loss.
main gain cognitive/maintenance, not performance/memory.
