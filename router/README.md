# host-router

one process folding canonical-shell ×3 (blog/aohell/tunes switch proxy),
preview-host static preview trees, and the ssr-host proxy path — one-box
wave 1 (specs/one-box-optimization-plan.md). target pss ≤35mb on ec2.

routing table `router.json` is generated from the registry shell units +
preview-host labels: `node router/generate-config.mjs`
(`ROUTER_UPSTREAM_HOST` overrides shell origin host; default 127.0.0.1,
the one-box end state).

run: `ROUTER_PORT=8145 python3 router/host_router.py` (loopback,
stdlib only — the node original, `host-router.mjs`, left no room
in the 35mb memory bucket). health: `/.router-health`. tests:
`node --test router/host-router.test.mjs`.

rollback: old shell/preview-host/ssr units stay installed; repoint caddy
back to them. no dns flip is part of wave-1 proof.

wave 2 lazy dispatch: `/lazy-py/<tenant>/...` and
`/lazy-node/<tenant>/...` proxy to the tenant hosts (:8146/:8147,
`tenant-hosts/`), env derived from `?env=` (prod default) and
asserted as `x-casu-tenant`/`x-casu-env`; client copies of those
headers are stripped on every proxy path. accounting stays
loopback-direct on the hosts. tests:
`python3 tenant-hosts/test_router_lazy.py`.

wave 3b slice2 canonical host dispatch: `host_tenants` in
router.json (generated) maps canonical hosts to lazy tenants —
fn paths proxy to the tenant host with env=prod forced and
`?env=` stripped, statics serve from canonical-statics roots,
shell proxies to budget `/ssr/<slug>` or a static shell root.
route shapes replicate the retired cloudzy vercel-shim vhosts.

wave 3b aohell: lazy/shell/raw proxies stream chunked, flush per
chunk, header/body inactivity timeouts split (per-tenant
`timeouts`, aohell 240s; preview header budget before prod
fallback, aohell 30s; `streaming_paths` no body timeout).
`lazy_shell` hosts carry badge cookie + canonical-preview +
no-store (aohell canonical/preview/prod-origin). `strip_env_query`
keeps router-consumed `?env=` out of tenant artifact keys.

bun edition (one-process bun estate slice 1, 2026-12-28):
`router/host-router-bun.mjs` is a behavior-identical bun port of
`host_router.py` — same router.json, dispatch, env assertion,
lazy/canonical/lazy_shell handling, streaming + timeout split,
preview fail-open. run: `ROUTER_PORT=8145 bun
router/host-router-bun.mjs`. tests: `bun test
router/host-router-bun.test.mjs` (ports both suites above).
idle rss measured on router.json: bun ~24mb, python ~21mb,
both inside the 35mb bucket. not deployed, caddy unchanged;
flip is a unit-command swap, rollback is swapping back —
python router stays until the flip proves.

## module host (one-process bun estate slice 2, 2026-12-28)

`router/modules.mjs` + `router/modules/<name>/manifest.js`:
node tenants as modules inside the bun router process.
manifest declares name, isolation (`in-process|worker|process`),
cap_mb, strip_prefix, handler_style (`native` (req,ctx)=>Response
| `vercel-shim` legacy (req,res)), entry per env, envs
(data/secret dirs, env_file, vars), hosts/paths/operations
(tri-surface declaration), pinned_envs, streaming_paths, notes.
enumeration at boot discovers the dispatch table; dynamic
import() on first hit per (name, env); idle evict 720s; hot cap
47mb admission evicting coldest idle; accounting loopback-only
at `/__modules/accounting` (per-tenant resident/hits/cold
starts/evictions/import_ms/idle, process rss).

enable: `ROUTER_MODULES=1 bun router/host-router-bun.mjs`
(or `modules_enabled` in router.json). default off — router
behavior unchanged until enabled. in-process dispatch applies
on lazy routes (and host_tenant fn paths riding them) when the
manifest isolation is in-process; response carries
`x-module-host: in-process`, served-from/env-source headers and
preview 5xx fallback parity with the proxy path.

env partition: native handlers get ctx.vars, secrets never in
process.env. vercel-shim handlers keep node-host parity —
instance vars applied to process.env around import+call,
foreign secret keys scrubbed, all shim calls serialized on one
mutex. named limit unchanged: shim code reading process.env
outside its handler (timers) is not partitionable.

isolation honored, never downgraded: player declares
`process` (pinned prod timers/subscribe + radio stream +
warm; stays proxied to node host), themes declares `worker`
(wrapper chdirs process-global cwd; stays proxied until
cwd-relative catalogue lookup is fixed or a worker runner
exists). daily/dashboard/hub/music/rng in-process.

tests: `bun test router/modules.test.mjs` (enumeration, real
manifests, native+shim dispatch, partition serialization,
isolation proxied, refusals, evict/hot cap, router integration).
idle rss modules enabled, real router.json, no tenant imported:
~27mb (slice 1 router alone ~24mb).

## cap-8 python tenants as native modules (slice 3, 2026-12-28)

agenda, digest, affect, registry ported from their python
`app.py` (agenda-api/digest-api/affect-api/registry-api) to
`router/modules/<name>/index.js`, native `(req, ctx)`
handlers, cap 8 each, in-process. manifests carry the
enumeration shape (hosts/paths/operations in tri-surface
declaration form, env_needs with secret flags, caps) and envs
mirroring `tenant-hosts/python-tenants.json` exactly — same
data/secret dirs and env files, so enabling modules serves
the same state the python tenant serves, and disabling (or
removing a manifest) returns the tenant to the python host
proxy unchanged. that is the rollback; no deploy or flip in
this slice, modules stay default-off.

shared helpers in `router/modules/_shared.mjs`: python-shaped
json (separators, ensure_ascii, float repr) so bodies and
stored json match the python tenants byte for byte on the
parity surface, html escaping, central-time iso stamps,
501-for-unimplemented-method parity. digest/registry use
bun:sqlite against the same db files/schemas; agenda cache
is keyed by env (prod/preview share the module graph
in-process; the python host had separate instances).

parity: `bun test router/slice3-parity.test.mjs` runs the
same fixture sequence against the python apps and the bun
modules (status, body bytes with volatile timestamps
normalized, content-type/cache/cors), plus stored-file/db
row parity, agenda shaping/oauth guards, registry github
stale path, manifest shape, router lazy-py dispatch. named
deviations: json syntax-error message text (status and
shape same), python float `42.0` prints as `42` (javascript
numbers carry no int/float split), malformed-type payloads
that crash the python handler (attribute errors) get
normalized or refused here, 501 page follows current
cpython wording, server/date headers are bun's. agenda
provisioned google fetch and registry github fetch are
covered by injected-fetcher tests, not live network parity.

hot cap note: module host default hot cap is still 47mb;
four cap-8 tenants plus resident shim tenants evict
coldest-idle under admission, same mechanism as slice 2.
raising the cap is a flip-time sizing call, not this slice.

## slice 5: worker runner, aohell + casu (2026-12-28)

`router/worker-entry.mjs` + worker support in `modules.mjs`:
`isolation: worker` + native handler serves in a bun Worker
thread per (name, env) — ctx.vars posted at init and re-posted
on rotation, response streamed chunk by chunk, client cancel
drains in the worker (generation canonizes), eviction
terminates the thread, crash refuses the hit and respawns on
next. worker+vercel-shim (themes) and process (player) still
proxy — never downgraded. manifest `timeouts`
{header_s, body_s, preview_header_s} plus router-passed
explicit tenant/preview budgets bound head wait (502, so
canonical-preview prod fallback fires) and body inactivity
(stream errors, truncation visible) — proxy parity. response
refcount holds until the body finishes/cancels, so streaming
generation cannot be evicted mid-flight. `x-module-host`
carries the isolation.

aohell declares worker (cap 15, timeouts 240/240/30): long
generation streams + baud + per-env state off the router
loop, own heap, crash restarts the worker only; process
isolation would pay a second bun base against the cap. js
port lives in the aohell repo (`aohell/handler.js`), same
sqlite canon as python. casu declares in-process (cap 30,
strip_prefix "" — handler base /casu kept): js core direct
module `src/server.js` in the casu repo, python `server/app.py`
shim deleted there after parity tests; rollback is reverting
that casu commit and proxying casu back to the python host.
aohell rollback is the python tenant, unchanged. neither is
deployed/flipped by this slice; modules stay default-off.

tests: `bun test router/slice5-modules.test.mjs` (worker
streaming/timeouts/cancel-drain/evict/rotation, real
aohell+casu dispatch and router integration with local entry
overrides, preview header-timeout fallback).

## slice 4: middle python tenants as native modules (2026-12-28)

cads, discourse, blog, blog-web, tasks, ransom, switch-writer
ported from their python tenants to
`router/modules/<name>/{manifest.js,index.js}`, native
`(req, ctx)` handlers, in-process, caps carried over from
`tenant-hosts/python-tenants.json` (10/10/10/8/12/20/25).
manifest envs mirror the tenant config exactly — same
data/secret dirs, env files, vars — with two declared
additions: blog-web `BLOG_WEB_ROOT` (assets + boot-snippet
stay in the per-env tenant code tree) and tasks
`TASKS_SEED_FILE` (seed.json lives in the tenant code tree;
preview tree has none). tenant code reads ctx.vars only,
never process.env. sqlite schemas/data dirs are the python
tenants', so disabling modules (default) or removing a
manifest returns each tenant to the python host proxy on
the same state. that is the rollback; no deploy or flip in
this slice.

shared helpers in `router/modules/_shared/` (http, redact,
tz): python-shaped json bodies, python json error wording
where tenants echo it, redaction identical to redact.py,
america/chicago stamps. slice 3's `_shared.mjs` overlaps in
purpose; merging the two helper sets is later work.

per tenant: cads battery/journal/lifelog with redacted
public reads (capture.py chat parsing is not http surface,
stays python-side). discourse private-invisible public
reads, commentary intake/sweep/draft approval. blog posts/
publications/comments/feeds with draft gate + etag reads;
blog-web ssr byte-identical against a stub api (static
export renderer not ported, ssr only). tasks passcode
session + full passkey verifier port (ES256/EdDSA/RS256,
attestation none + packed self, same registry file format
and mode 600, shared prod/preview) + dispatch to bidipoqo
loopback; seed bootstrap repaired (python seed insert
binds 15 values to 19 columns and crashes a fresh store
with seed.json). ransom tenant-mode shell/auth/coverage/
corpus/flag; say spawns the existing python
`web/render_worker.py` under `RANSOM_CODE_ROOT` (numpy
never enters this process, same as the python tenant),
coverage aggregation runs in a worker thread on cache
miss so cold coverage cannot stall the router loop.
switch-writer flips + ledger on the canonical db, token
line only from the canonical .env.

parity: `bun test router/slice4-*.test.mjs` drives the
same fixture sequence at each python tenant and its bun
module (status + body, volatile ids/timestamps normalized;
blog-web byte-identical; tasks includes a real ES256
enroll + login ceremony on both surfaces; ransom say
covers refusal paths through the real render worker, no
fixture blobs so no rendered-wav comparison). named
deviations: 501 body is plain text, not the python html
error page; malformed-type payloads that crash python
handlers get a 400 here; client-ip fallback is
x-forwarded-for or loopback/unknown (module ctx has no
direct client ip); discourse commentary rate-limit state
may survive module eviction (esm graph linger); python
float `42.0` prints as `42`; tasks cors preflight cannot
reach the module (router answers options itself) and
trailing-slash redirect on /tasks/ collapses in strip.

flip prerequisites (not this slice): registry sync_sets
must carry router/modules + bun router to the box, unit
command/env change, `ROUTER_MODULES=1`. hot cap default
47mb is tight against slice 4 caps (switch 25 + ransom
20 alone); raising `ROUTER_MODULES_HOT_CAP_MB` or
re-measuring caps is a flip-time sizing call.

## slice 6: doctor rules, enumeration, watchdog, paste (2026-12-28)

`router/estate.mjs`: one declaration, every surface. manifests
normalize into `router/modules-enumeration.json`
(`bun router/estate.mjs --write`, generated, never hand-edited;
secret names/flags only, never values) — the infra panel sidebar
section, `casu estate modules`, casu doctor, and casu-mcp
`casu_estate_modules` all read that enumeration. doctor rules
(`bun router/estate.mjs --doctor`, mirrored as casu doctor flag
kinds): `estate-process-env` (native tenant code never reads
process.env, ctx.vars is the partition), `estate-internals`
(tenant code imports own dir + `_shared` contracts only, never
another module's internals), `estate-manifest` (hosts, paths,
operations, env_needs, notes, cap, envs with data_dir, entry —
all declared). manifest gaps the rule caught (shim hosts/
operations, slice-4 env_needs) are filled from router.json /
box env_file key names.

host dispatch: a manifest with `host_dispatch: true` serves its
declared host directly (paste.casuconsulto.click, prod forced) —
no router.json host_tenant entry to hand-maintain. api-face
modules declare the api host for enumeration only and never
capture it.

hot-cap sizing decision: 122mb = python host 75 + node host 47,
the admission envelope the two hosts carried between them.
default 47 could not hold aohell 15 + casu 30, or switch-writer
25 + ransom 20, plus anything else resident — every pairing
evicted the rest of the estate. unit MemoryMax 192M (router 35 +
python 100 freed, worker heap + paste inside it; combined old
maxes were 279M). watchdog/recycle: rss >160mb or uptime >24h
recycles the process idle-only (nothing in flight), systemd
Restart=always supervises, caddy serves statics during restart;
bounds env-tunable, 0 disables.

python host retirement: done 2026-12-31 (oz port everything
python). every /lazy-py tenant is a bun module in this process
(preview/dev on-demand tenants, idle-evicted; prod resident on
hit), so lazy-python-host has no tenants left: unit
stopped+disabled on ec2, :8146 closed. its last surfaces,
`/lazy-py/__lazy/health` and `/lazy-py/.deploy-token`, are
answered by the router (`module_health` + `token_file` on the
lazy-py route in router.json). tree, data, secrets, unit file
all kept — `~/lazy-python-host/{data,secrets,tenants}` are live
module roots, do not delete. rollback: start lazy-python-host,
drop `module_health`/`token_file` from the route, restart
host-router (host_router.py stays in tree and synced).
node host stays: player (process) and themes (worker+shim) still
proxy there, never downgraded.

## pin/lease + player/themes in-process (2026-12-28, oz)

`ctx.pin(reason, {ttl_s})` lease: eviction (idle + hot-cap)
only when idle expired AND refcount 0 AND no active leases.
leases expire (default 900s) unless `renew()` heartbeat, so a
crashed handler cannot pin forever; active pins + expiry are
in `/__modules/accounting`; pinned counts as not-idle for
watchdog/recycle. optional `handler.dispose()` on evict.

player: native adapter over existing tenant tree
(`ctx.contentDir`), streaming res, radio listener holds
`pin('radio-stream')` (300s ttl, 60s heartbeat), released on
last disconnect; idle player evicts normally. env_bridge
declared: ctx.vars applied to process.env at load (tenant
tree reads it in subscribe/radio; node-host pinned parity).
subscribe loop has no stop hook in tenant tree — may outlive
eviction, named. rollback: manifest back to
process/vercel-shim/tenant-wrapper/pinned prod + restart.

themes: content injection — catalogue root via
`ctx.contentDir`, `route(pathname, root)` absolute paths, no
chdir. rollback: manifest back to worker/vercel-shim/wrapper
+ restart.

tests: `bun test router/pin-lease.test.mjs`.

## enricher modules + admin/store (2026-12-28)

manifest `enriches: [{point, precedence, targets}]` +
`injection_points: [{name, required}]`; core points catalogue,
sidebar, infra, og, help, static-overlay, headers, admin,
admin/store. host `enrich(point, fn, fallback)`: highest
precedence first, broken enricher logged + skipped, route
serves unenriched. doctor `estate-enricher` flags nonexistent
points, precedence conflicts, unfilled required points.
themes declares catalogue enricher, behavior unchanged.

admin (`modules/admin`) and store (`modules/store`) are
separate modules: /admin generic admin from vendored
per-property extensions (`admin.extension` in property
manifest, host-mediated load), /admin/store sqlite explorer
over schema discovered live from sqlite_master + pragma
table_info — phpmyadmin is the prior art (oz, 2026-12-30);
declared `store.tables` is only the writable opt-in overlay,
never the source of tables and never hides anything:
authenticated admin sees all tables, all columns, all rows
as stored — hashes/ciphertext as stored values, no decrypt
machinery (oz, 2026-12-30). read-only default. auth today is
oz-session; direction (oz, 2026-12-30, design discussion, not
built here): standard session token from a unified ec2 auth
system, login once everywhere, multi-user-ready
acl/permissions/scopes, oz = admin/everything.
mutations audited to data-dir admin-audit.jsonl, values never
logged. router intercepts /admin* before tenant dispatch;
property from ?property= or host declaration. mounts:
property-local (paste.casuconsulto.click/admin[/store]) and
aggregated api face (/host-router/admin?property=) for infra
sidebar iframes. paste first tenant. rollback: remove
admin/store manifests + redeploy host-router; properties
unaffected. tests: `bun test router/enricher.test.mjs`.
