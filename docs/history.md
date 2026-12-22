# deploy-budget — history / design notes

the previous readme, relocated verbatim in the newcomer readme pass.
it is the detailed record: the legacy vercel budget math, shadow mode,
the full api reference as originally documented, the ingest channel,
the prod/preview toggle, and durable backup, with the dates and
rulings that produced them. the readme now summarizes the current
shape; where the two disagree, the code and the readme win.

---

# deploy-budget (previous readme)

**unlimited since dec 16 2026 (oz):** vercel is exiting, so
there is no deploy budget. the driver stays — consistent deploy
shape + accounting — with the budget effectively unlimited:
`BUDGET_UNLIMITED` defaults on, every channel approves with
charge `unbudgeted`, no allotment/borrow/reserve/hard gate.
ledger, manifests, deploy tokens, reconciliation unchanged.
`BUDGET_UNLIMITED=0` restores the legacy vercel-budget math
described below, kept for history/reversibility.

vercel's free tier allows 100 deployments per rolling 24h, total,
across everything, and we were spending them like a raccoon with a
stolen credit card. this is the adult in the room: a deployment
budget over that limit — per-project allotments, borrowing with
oz's written justification, every deployment a tracked request
with a reason from tacitus, all deployments routed through one
driver script, reconciliation against vercel's deployment list to
catch bypasses. yes, a whole service, because apparently "just
deploy less" was not a control surface.

api served at `api.casuconsulto.click/budget`; dashboard module
and driver script are clients.

status: phase 1 budget api live dec 11 2026, shadow mode;
phase 2 ingest channel built dec 11 2026 (same service/process,
`/ingest` beside `/budget`) — see [docs/ingest.md](docs/ingest.md).
contract: [SPEC.md](SPEC.md); companion ingest channel:
[INGEST-SPEC.md](INGEST-SPEC.md). defaults oz accepted dec 11
2026 (21:52 cst, "both, budget first then ingest"): denominator
= distinct projects deployed in trailing 30 days, allocatable
90 / reserve 10+, shadow mode first.

## shadow mode

phase 1 records and reports; it never blocks. it is a bouncer
with a clipboard and no arms. every request lands in the ledger
with the gate decision it *would* get
(`approved` / `needs_borrow` / `needs_justification` /
`hard_gated`), and an outcome reported for a gated or
still-requested entry (deployed anyway) is accepted and charged
allotment -> reserve (defect) -> overdraft, so the ledger stays
true while enforcement is off. the ledger does not lie to spare
your feelings; that is the whole point of a ledger. exit
criterion per spec: ledger matches vercel's count for three
consecutive days, then the driver starts blocking.
`BUDGET_SHADOW=0` flips the reported flag when that day comes;
the api itself never deploys. it judges. deploying is someone
else's job, and that someone has to ask first.

## budget math

the arithmetic of scarcity, performed in public so nobody has to
trust anybody's vibes:

- period: rolling 24h, mirroring vercel. no calendar reset. the
  window slides; midnight saves no one.
- denominator: distinct projects deployed in the trailing 30
  days, set by each full vercel reconciliation sweep; until the
  first sweep, the seed list in `service/projects.json` (the 28
  known vercel projects, dec 11 2026). manual imports are
  partial by nature and never move the denominator. state
  labels which source produced the number, because a number
  without provenance is just a rumor with decimals.
- allotment: `floor(90 / denominator)` per project per window
  (3 at 28). reserve: `100 - allotment * denominator` (16 at 28).
  three deploys a day per project. choose wisely; the fourth one
  is a negotiation.
- charge order: own unused allotment -> borrowed slot (donor
  with unused allotment, oz's confirmation + justification) ->
  reserve (defect fixes / emergencies, justification, no donor
  hunt) -> overdraft (bypasses and shadow deployments only;
  reported, never silent). overdraft is not a feature, it is a
  confession with a timestamp.
- hard gate: rolling vercel count at 100 gates everything,
  budget-legal or not; the api reports `next_slot_free_at`
  (oldest deployment in window + 24h). physics does not accept
  justifications.
- channels: `vercel` is budgeted; `ingest`, `preview`, and
  `service` (systemd services, incl. this one) entries share
  the ledger with charge `unbudgeted` and consume no vercel
  slots. they still get written down. everything gets written
  down. that is the deal.
- manifest-only (oz, dec 11 2026 ~23:54 cst): no per-project
  deployment scripts, just deployment manifests in
  `registry.json` (`manifest_version: 1`). the driver refuses
  `*_script` keys, shell-string build commands, and unknown
  channel/mode exit 6. this service's `deploy.sh` is retired
  to `archive/`; it deploys via the driver service channel
  from its own manifest. the budget service budgets itself.
  schema: [docs/driver.md](docs/driver.md).
- deploy tokens (oz, dec 11 2026 ~23:25 cst): the driver mints
  `<label>-<128-bit base32>` per deployment, records it at
  request time, injects `/.deploy-token` into the artifact, and
  the deployment is successful only when that token is fetched
  back live (canonical host / preview vhost / ingest active
  surface). mismatch = status `unverified`, driver exit 7.
  "the command exited zero" is not evidence; the token on the
  live surface is evidence. public nonce, not a credential;
  bypasses have no token, which is how you can tell.

## api reference

base: `https://api.casuconsulto.click/budget` (service binds
127.0.0.1:8008 on the ec2 box, caddy in front). bearer token
(`BUDGET_TOKEN`) on everything except health and the deploy
token. the ledger is
never public: reasons and justifications are internal
deliberation. the shame is ours alone.

### `GET /budget/health` — public

liveness only, no data: `{"ok": true, "service": "deploy-budget"}`.
it is alive. that is all it will say, and honestly that is all
anyone needs from a health check.

### `GET /budget/.deploy-token` — public

the driver-minted token of the deployment currently running
(`token=<label>-<base32>` plus project/channel/commit lines),
served from `DEPLOY_TOKEN_FILE` or `.deploy-token` beside the
service dir (`/home/ubuntu/deploy-budget/.deploy-token` on the
box, written by the driver service channel). public nonce, not
a credential. `404` when no token file exists. no token, no
claim that anything deployed; the absence is also information.

### `GET /budget` — authed

current state: `rolling_count` vs `limit`, `hard_gated`,
`next_slot_free_at`, `denominator` + `denominator_source`
(`seed` | `deployments`), `allotment`, `reserve_total` /
`reserve_used` / `reserve_remaining`, `overdraft_count`,
`shadow`, per-project `used` / `borrowed` / `lent` / `reserve` /
`overdraft` / `allotment` / `headroom` / `total`, and
`reconciliation` (`last_at`, `source`, `stale`, `error`,
`vercel_rate_limit`). lazily reconciles first when stale (>15m)
and a vercel token is configured; stale data is labeled, never
silently trusted. `vercel_rate_limit` is the last sweep's actual
response-header observation (`observed_at`, `endpoint`, `status`,
`headers`, per-page `pages`): vercel exposes no endpoint to query
rate-limit state (dec 11 2026 check — numbers appear only inside
a `rate_limited` error body, per endpoint), so each reconciliation
fetch captures the allowlisted `x-ratelimit-*` / `ratelimit-*` /
`retry-after` headers if vercel sends them. `headers: {}` is a
real observation (vercel sent none on that sweep), `null` means
no sweep has captured yet. nothing else from the response is
stored. we keep the headers and throw away the rest, like a
raccoon keeping only the shiny part, except the shiny part here
is rate-limit telemetry.

### `POST /budget/requests` — authed

create a request. required: `project`, `requester`,
`reason_what` (what ships, concretely), `reason_why_prod` (why
production now; why not batch/preview), `reason_verified` (what
was actually checked). missing fields -> `400` with `missing`
listing them. "trust me" is not a field. optional: `vercel_project` (defaults to project),
`environment` (`production` | `preview`), `channel`
(`vercel` | `ingest` | `preview` | `service`), `defect`,
`emergency`, `justification`,
`confirmed_by`.

optional `deploy_token` + `token_minted_at` (driver-minted;
shape-validated). returns `201 {decision, shadow, request, ...}` where decision
is `approved` (charge on the entry: `allotment` / `reserve` /
`unbudgeted`), `needs_borrow` (with `proposed_donor`, largest
unused allotment, and the justification prompt),
`needs_justification` (defect reserve draw awaiting oz's
words), or `hard_gated` (with `next_slot_free_at`). every
request is retained, gated included. the ledger remembers the
asks you were denied, too. especially those.

### `POST /budget/requests/:id/borrow` — authed

attach `donor`, `justification` (oz's words, verbatim), and
confirmation (`confirmed_by`, or `confirmed: true` = oz).
re-runs the gate: donor must hold unused allotment right now
(else `needs_borrow` again with a fresh proposal), hard gate
still applies. a defect/emergency entry may omit `donor` to
draw reserve. approval sets charge `borrowed:<donor>` (or
`reserve`). borrowing is fine. borrowing silently is how we got
a budget service.

### `POST /budget/requests/:id/outcome` — authed

record `deployment_id`, `deployment_url`, `outcome`
(`ready` | `error`), `verified_live`, and token evidence
(`token_verified`, `token_observed`, `token_verify_url`,
`verification_note`). status becomes `deployed`, `failed`, or
`unverified` (token not observed live / observed mismatch) —
the attempt consumed the slot either way. vercel charges for
the swing, not the hit.

### `GET /budget/ledger` — authed

entries newest first, reasons + justifications inline.
filters: `project`, `requester`, `status`, `channel`,
`window` (hours, `24h`, `7d`), `since` (iso), `limit`
(default 200, cap 1000). statuses: `requested` / `gated` /
`approved` / `deployed` / `failed` / `bypass` / `unverified`.
entries carry deploy-token fields; `GET /budget` reports
`deploy_tokens` window counts (verified / unverified /
bypass_without_token). charges:
`allotment` / `borrowed:<donor>` / `reserve` / `overdraft` /
`unbudgeted`. this is the book. the book does not forget, and
the book does not editorialize; the reasons are right there in
your own words.

### `GET /budget/requests/:id` — authed

one entry. sometimes you only need the one receipt.

### `POST /budget/reconcile` — authed

with `{"deployments": [...]}`: manual import (vercel api shape
`uid`/`name`/`created` epoch-ms, or `id`/`project`/`created_at`
iso). without a body list: fetch vercel's deployment list
(trailing 30d, `GET api.vercel.com/v6/deployments?limit=100`,
paginated, cap 10 pages; `VERCEL_TEAM_ID` adds `teamId`).
unmatched deployments become `bypass` entries (requester
`unaccounted`, charged allotment -> reserve -> overdraft in
window order); matching is by deployment id and idempotent.
no `VERCEL_TOKEN` or a vercel failure returns `ok: false`,
`stale: true`, and the named `error` — never a silent pass.
also runs on a 15-minute timer when a token is configured.
a vercel sweep's result carries `vercel_rate_limit` (above),
including on http failure, so a 429's headers survive the error.
`GET /budget/reconcile` reports reconciliation status.
reconciliation is where bypasses go to become entries with
their names spelled correctly.

## runbook

env (box `.env`, mode 600, never in git): `BUDGET_TOKEN`
(bearer; unset fails closed), `VERCEL_TOKEN` (reconciliation
reads only — this service never deploys), optional
`VERCEL_TEAM_ID`, `BUDGET_PORT` (8008), `BUDGET_DB`,
`BUDGET_SHADOW` (default on), `INGEST_ROOT` (bundle store;
unit sets `/home/ubuntu/deploy-budget/data/ingest`), optional
`INGEST_CI_SECRET` (ci webhook stub shared secret),
`INGEST_PUBLIC_ORIGIN` (relative verify urls).

run locally: `python3 service/app.py` (stdlib only). tests:
`python3 -m unittest discover -s tests -v`. stdlib only, because
the thing that guards the deploy budget should not itself need a
dependency tree and a prayer.

deploy (manifest-only, dec 11 2026 — `deploy.sh` retired to
`archive/`, do not run; it is in the archive because it is
history, and history is not a deploy path):

    driver/deploy.py deploy-budget --channel service \
      --what "what ships, concretely" \
      --why-prod "why production now" \
      --verified "what was actually checked"

the `deploy-budget` manifest in `registry.json` carries every
step the old script did: rsync `service/` (delete, no
`__pycache__`) + `budget.service`/`README.md` to
`/home/ubuntu/deploy-budget` on the ec2 box, assemble `.env`
mode 600 on the box from `~/.config/deploy-budget/` files
(token required + generated if absent, vercel-token /
vercel-team-id / ingest-ci-secret optional; values never
printed), install/enable/restart `budget.service`, insert
caddy `/budget*` + `/ingest*` handles ahead of the fallback
(backup + validate + reload), smoke health + unauthed 401 +
authed state, write the deploy token to
`/home/ubuntu/deploy-budget/.deploy-token` and verify it live
at `https://api.casuconsulto.click/budget/.deploy-token` —
success only when observed. the box db is the store once
live; `data/` is never in a sync set, so redeploys never
overwrite it. first service-channel deploy bootstraps: the
old live api rejects `channel=service`, so the driver logs
pending, deploys, retries ledger creation once, and labels
it bootstrap (docs/driver.md). yes, the budget service had to
bootstrap its own first entry in the ledger. the bouncer had to
check its own id at the door.

if the api is down, preview work on the box is unaffected —
only vercel deploys gate (driver fails closed, emergency path
logs locally and syncs after). if reconciliation goes stale,
check `GET /budget` -> `reconciliation.error` first: usually
the vercel token. it is usually the token. it is always,
somehow, the token.

driver (`driver/deploy.py`) + project registry (`registry.json`):
see [docs/driver.md](docs/driver.md).

## ingest channel (phase 2)

content/data/templates/fragments/assets ship as standard-form
bundles (tar.gz, `manifest.json` at root, provenance required,
secret scan, content-addressed storage) to
`api.casuconsulto.click/ingest/<project>` instead of burning
vercel deployments. activation is an atomic pointer flip plus
the bundle's own verify checks (failure flips back); rollback is
one call; every shipment lands in the same ledger with channel
`ingest`, charge `unbudgeted`. active-bundle files serve public
at `/ingest/<project>/active/<path>` — the api-origin proof
surface until canonical ssr/middleware cutover per project.
client `driver/ingest.py` (bundle/submit/activate/rollback/
status/ship), ci runner `driver/ci.py` (green bundles, red
exits 5 with nothing; webhook endpoint records events but
executes nothing yet). full contract, cli, ci honesty, and
runbook: [docs/ingest.md](docs/ingest.md). the insight, if you
can call it that: most "deploys" were just content wearing a
trench coat, and content does not need to spend a deployment to
move.

## prod/preview toggle (dec 12 2026)

the ssr layer is the router (oz dec 12 ~14:42 cst — no vercel
middleware flag-reading, no global config, no dns flip).
canonical shell rewrites land at
`api.casuconsulto.click/ssr/<slug>/<path>` in this same
service; a per-project switch (`GET/POST /budget/switch/<slug>`,
bearer auth, flips ledger-recorded channel=switch) decides
prod (active ingest bundle) vs preview (fetched from
`<label>.preview.casuconsulto.click`, badge injected, noindex
stripped) per request. `?env=preview|prod` visitor override
with cookie stickiness, `?env=clear` drops it;
`x-served-from: prod|preview|prod-fallback` always; preview
outage fails open to prod. cli: `driver/switch.py`. first
project rng; contract + onboarding: [docs/toggle.md](docs/toggle.md).
one switch, per project, recorded in the ledger, because a
toggle nobody can audit is just a rumor with a ui.

## durable backup (dec 12 2026)

boxes aren't permanent (oz): ledger, bundle store, pointers,
and switches back up hourly to object storage outside them —
s3 live, cloudflare r2 code-complete awaiting oz's token,
same layout, either sufficient to restore. `POST /budget/backup`
runs it, `GET /budget` flags per-destination staleness > 2h,
runs are ledger entries channel=backup. cli + restore drill:
`driver/backup.py run|status|drill --dest s3`. runbook,
restore-for-real sequence, preview rebuild, gaps:
[docs/backup.md](docs/backup.md). a ledger that dies with its
box is just a diary. this one gets copied off the premises
hourly, like it matters, because it does.
