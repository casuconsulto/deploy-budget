# deployment budget — spec

status: draft for oz's review, dec 11 2026. nothing built yet.
origin: oz, dec 11 2026 evening, after the 103-deployment day.

## the problem

vercel's free tier allows 100 deployments per rolling 24 hours
across every project. on dec 11 2026 we made 103 production
deployments (renoise-tracker 29, dashboard 18, player 15,
projects-hub 13, themes 9, wordspace 6, the rest single digits)
and the evening trackist deploy bounced off the limit. the
scarcity is real, shared, and currently invisible until it
bites. preview-first on the cloudzy box and batched production
releases (standing rules, dec 11) reduce demand; this system
governs the demand that remains.

## principles

1. **the budget is policy, the limit is physics.** both are
   checked on every deployment. a budget-legal deploy that
   vercel would reject is still gated.
2. **every deployment is a tracked request with a reason.**
   the reason comes from tacitus, the requesting agent: why
   this deploy is warranted at all.
3. **overspend is argued, not taken.** borrowing another
   project's allotment requires oz's confirmation and oz's
   written justification: why overspending is warranted.
   reason and justification are distinct fields, distinct
   authors, both preserved verbatim in reporting.
4. **all deployments route through the driver.** it is the
   only sanctioned deploy path — chats, scripts, and crons
   alike. reconciliation against vercel's deployment list
   verifies the routing held; a deployment with no ledger
   request is a bypass, charged and flagged as such.
5. **legibility is the enforcement.** v1 is convention plus
   detection, not a credential hard gate. if bypasses
   actually happen, that evidence justifies the hard gate
   (token held only by the api, deploys executed server-side)
   as a later phase.
6. **the ledger is not public.** reasons and justifications
   are internal deliberation. reads are authed; the
   dashboard's public view never carries them.

## definitions

- **deployed project**: a vercel project under the ozmos
  scope with at least one deployment in the trailing 30 days.
  recomputed daily by the api from vercel's project/deployment
  data. as of dec 11 2026 there are 28 vercel projects total;
  the denominator will land near that.
- **period**: rolling 24 hours, mirroring vercel's window.
  no calendar reset, no rollover of unused allotment.
- **deployment**: any vercel deployment creation, production
  or preview, ready or error. the attempt consumes the slot,
  so the attempt is what counts. preview deploys to the
  cloudzy box are not vercel deployments and never count.

## budget math

- allocatable pool: **90** of the 100. the held-back 10 are
  physics headroom plus the defect-fix reserve (below).
- per-project allotment: `floor(90 / deployed_projects)`,
  recomputed when the denominator changes. at 28 projects:
  3 per project per rolling 24h.
- reserve pool: `100 - allotment * deployed_projects`
  (16 at 28 projects: 6 remainder + 10 held back).
- a deployment charges, in order: the project's own unused
  allotment, then a borrowed slot, then reserve (defect
  fixes and emergencies only), then overdraft.
- **borrowing**: only from a project with unused allotment in
  the current window — the donor actually gives something up.
  requires oz's explicit confirmation naming the donor, and
  oz's written justification. the driver proposes the donor
  with the largest unused allotment; oz confirms or picks
  another. borrowed slots do not create debt beyond the
  window; the ledger remembers, the math does not.
- **defect fixes** draw from reserve with a justification but
  no donor hunt, per the standing rule that shipped-work
  fixes go immediately.
- **overdraft**: possible only via bypass or reconciliation
  discovering unaccounted deployments. overdraft is a
  reported state, not a silent one: the project shows
  negative headroom and its next deploys require borrowing
  until the window clears.
- **hard gate**: if the rolling vercel count is at 100, no
  deployment proceeds regardless of budget state. the api
  reports when the next slot frees (oldest deployment in
  window + 24h).

## the request ledger

every deployment request is a ledger entry, including gated
and denied ones. how often the gate bites is a stat.

| field | notes |
|---|---|
| id | uuid |
| requested_at | timestamp |
| requester | chat/agent/cron name that asked |
| project | registry slug + vercel project name |
| environment | production / preview |
| reason_what | what ships, concretely (feature/commit) |
| reason_why_prod | why production now; why not batch/preview |
| reason_verified | what was actually checked before asking |
| status | requested / gated / approved / deployed / failed / bypass |
| charge | allotment / borrowed:<donor> / reserve / overdraft |
| justification | oz's words, verbatim; borrows and reserve only |
| confirmed_by | oz, on borrows; null otherwise |
| deployment_id, deployment_url | from vercel, once created |
| outcome | ready / error, verified-live or not |

the reason is three structured fields, not free text, because
free text decays into boilerplate. a request that cannot fill
all three is a deploy that should not happen, and the empty
field says so. automated requesters (crons) use pre-registered
reason templates with the specifics filled in (what ships: the
shell diff; why prod: scheduled sync; verified: the script's
own curl checks).

## api

separate service, own repo, served at
`api.casuconsulto.click/budget` — a path namespace on the ec2
box behind the existing caddy router, alongside gigglebitch at
root and bidipoqo under `/bidipoqo`. sqlite ledger on the box.
predominantly implemented here; dashboard and driver are
clients.

auth: bearer token for all reads and writes. dashboard fetches
server-side with its token; driver and agents carry theirs in
env. no public endpoints in v1.

- `GET /budget` — current state: rolling vercel count, next
  slot free at, denominator, allotment, reserve remaining,
  per-project used/allotment/borrowed/lent/headroom.
- `POST /budget/requests` — create a request with reason
  fields. returns the gate decision: `approved` (with charge
  source), `needs_borrow` (with proposed donor and the
  justification prompt), or `hard_gated` (with next-slot-free).
- `POST /budget/requests/:id/borrow` — attach donor,
  justification, confirmation. re-runs the gate.
- `POST /budget/requests/:id/outcome` — record deployment id,
  url, ready/error, verified-live.
- `GET /budget/ledger` — request entries, filterable by
  project, requester, status, window. reasons and
  justifications inline.
- `POST /budget/reconcile` — ingest vercel's deployment list,
  match against ledger, charge and flag the unaccounted.
  also runs on a timer (every 15 minutes) and lazily on
  `GET /budget` if stale.

the api holds a vercel token for reconciliation reads
(deployment list). it does not deploy in v1.

## driver

one script, the only sanctioned deploy path:

    deploy <project> \
      --what "..." --why-prod "..." --verified "..." \
      [--requester <chat-or-cron-name>] \
      [--borrow-from <project> --justification "..." --confirmed] \
      [--dry-run]

behavior:

1. reads the project's deploy config from the registry
   (source dir, deploy set or existing deploy script, vercel
   project, verify urls). existing scripts like deploy-hub.sh
   become callees; the generic clean-copy cli deploy is the
   fallback for projects without one.
2. creates the request via the api. on `needs_borrow`, exits
   with a structured result (exit code 2, json on stdout)
   naming the proposed donor — the requesting agent brings
   the justification prompt to oz in chat and resubmits with
   `--borrow-from`, `--justification`, `--confirmed`. on
   `hard_gated`, exits 3 with next-slot-free. the driver
   never invents a justification and never self-confirms.
3. on approval, runs the deploy, records the outcome
   (deployment id/url, ready/error), runs the project's
   verify checks, records verified-live.
4. if the api is unreachable: fail closed (exit 4), except
   `--emergency` with a justification, which deploys, logs
   the request locally, and syncs it to the ledger when the
   api returns. emergencies are visible in reporting as
   emergencies.
5. `--dry-run` creates no request and deploys nothing;
   prints the gate decision that would apply.

exit codes: 0 deployed, 2 needs borrow, 3 hard gated,
4 api unreachable, 5 deploy failed (recorded), 6 usage error
(missing reason fields), 7 deployed but token unverified.

## amendment dec 11 2026 ~23:25 cst: deploy tokens, preview channel, new-project start

oz: "have it be the case that a unique per project / per
deploy token needs to be generated for a deployment to be
considered successful and have the driver mint them" — and the
driver handles preview and prod, with the written instruction
that all deployments go through the driver.

- **token contract**: driver mints `<label>-<128-bit base32>`
  per deployment (label = root subdomain), records it in the
  ledger at request time (full value: it is a public
  proof-of-deployment nonce, not a credential, grants no api
  access), injects `/.deploy-token` into the artifact (staged
  deploy set, script cwd + `$DEPLOY_TOKEN`, preview dist,
  ingest bundle). success = that exact token fetched live from
  the deployed surface (canonical host, preview vhost, ingest
  active files), cache-busted. mismatch/absence: ledger status
  `unverified`, driver exit 7. bypass entries have no token —
  the distinguishing mark of a non-driver deployment.
- **preview channel**: `--channel preview` stages, tokens, and
  rsyncs to `/srv/preview/<label>/dist/` on the cloudzy box
  (generic preview-host, wildcard `*.preview` dns), ledger
  channel `preview`, charge `unbudgeted`, reason fields still
  mandatory. shim projects (trackist/tunes/docs) run their own
  deploy-preview script or refuse; manual projects refuse.
  prod remains the default channel.
- **new-project start**: `driver/new-project.py <label>` —
  registry entry, preview dir, caddy vhost block
  (backup/validate/reload, neighbors verified), next steps.
  future projects start with the preview vhost ready and
  deploys through the driver from day one.
- the AGENTS.md standing rule is written now (all deployments
  through the driver; token-observed = successful) while
  enforcement stays shadow until the exit criterion; the rule
  says so plainly.

## reconciliation

the api polls vercel's deployment list for the rolling window
and matches by deployment id. unmatched deployments become
ledger entries with requester `unaccounted`, status `bypass`,
no reason, charged to their project (allotment, then reserve,
then overdraft). reporting shows bypasses distinctly. this is
what makes "all deployments route through the driver" a
verifiable claim instead of a hope.

## dashboard module

a deployment-stats section in the dashboard, consuming the
api like every other wired-in module:

- budget state: rolling count vs 100, next slot free,
  reserve remaining, per-project bars (used/allotment,
  borrowed/lent marked).
- request ledger: recent entries, filterable, reasons and
  justifications readable inline, bypasses flagged.
- authed view only. the public scrubbed view carries none of
  it in v1; aggregate counts may go public later by oz's call.

## rollout

1. **shadow mode**: api + ledger + reconciliation live;
   driver records requests and reports gate decisions but
   does not block. exit criterion: ledger matches vercel's
   count for three consecutive days.
2. **gate on**: driver blocks on needs-borrow and hard gate.
   AGENTS.md gains the standing rule: all vercel deployments
   route through the driver, with reason fields; no direct
   cli deploys.
3. **sweep the callers**: deploy-hub.sh, dashboard sync cron,
   per-project deploy scripts, dash refresh — each routed
   through the driver with its requester name and reason
   template. until swept, their deploys reconcile as
   unaccounted, which is the visible to-do list.
4. **dashboard module** ships once the api state is trusted.

## failure modes

- **api down**: driver fails closed; emergency path exists,
  logged and synced after. preview work on the box is
  unaffected — only vercel deploys gate.
- **vercel api down**: reconciliation goes stale; gate uses
  last known rolling count plus ledger charges since, and
  says so in its response. stale data is labeled, never
  silently trusted.
- **denominator swings**: a project crossing the 30-day
  activity line changes everyone's allotment by at most one.
  recomputed daily, announced in `GET /budget`, never
  retroactive within a window already charged.
- **justification fatigue**: if borrowing becomes daily
  routine, the allotment formula is wrong, not oz. reporting
  shows borrow frequency per project so the formula gets
  revisited on evidence.

## tests

- budget math: allotment/reserve at several denominators,
  borrow donor selection, overdraft, hard gate, window expiry.
- ledger: request lifecycle, gated requests retained,
  reconciliation matching and bypass charging.
- driver: exit codes per gate outcome, missing reason fields
  refused, dry-run purity, emergency log sync.
- api: auth on every endpoint, no public reads.

## open questions for oz

1. denominator window: trailing 30 days of deployment
   activity (proposed) vs all 28 vercel projects always.
2. reserve size: 10 held back (proposed) vs allocating the
   full 100 and accepting physics collisions.
3. shadow-mode exit: three clean days (proposed) vs a fixed
   date.
4. whether aggregate counts (no reasons) may appear in the
   dashboard's public view later.

## non-goals for v1

- hard credential gating (api executes deploys server-side).
- budgeting anything but vercel deployments — box previews,
  ec2 services, and dns changes are unbudgeted.
- per-person budgets. there is one person; the projects are
  the spenders, tacitus is the requester, oz is the approver
  of overspend.

## amendment — manifest-only deployment (dec 11, 2026 ~23:54 cst)

oz: "deploy.sh should be retired, archive it somewhere and
enforce the new deployment modality" and "no per project
deployment scripts, just deployment manifests." this supersedes
the amendment above wherever it describes per-project scripts as
driver callees (including shim `tools/deploy-preview.sh` runs
and prod `deploy_script` delegation):

- registry entries are declarative deployment manifests
  (`manifest_version: 1`; schema in docs/driver.md). build steps
  are argv lists, never shell strings.
- the driver refuses `*_script` manifest keys, shell-string
  build commands, unknown channels/modes/schema keys (exit 6
  naming the field). no script execution path remains.
- preview shim mode is renamed preview service mode, executed
  from a `preview_service` manifest spec; legacy `"shim"` is
  accepted only when the spec is present.
- a service channel (`--channel service`, unbudgeted,
  environment production) deploys systemd services from a
  `service` manifest spec — sync sets, env files assembled on
  the box mode 600 without printing secrets, unit
  install/enable/restart, caddy handles, health checks, token
  written to `remote_dir/.deploy-token` and verified live at
  `token_verify_base + /.deploy-token`.
- the budget service itself is a service-channel manifest
  (`deploy-budget`, label `budget`, token verified at
  `api.casuconsulto.click/budget/.deploy-token`, served publicly
  like health). its `deploy.sh` is archived at
  `archive/deploy.sh.retired-2026-12-11`, not executable.
- bootstrap: the first service deploy hits the old api
  rejecting `channel=service`; the driver logs pending,
  deploys, retries ledger creation once after deploy, and
  labels the result bootstrap. honesty over tidiness.
