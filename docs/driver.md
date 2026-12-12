# deployment driver

`driver/deploy.py` is the only sanctioned deploy path — prod
and preview alike (oz, dec 11 2026 ~23:25 cst): chats, scripts,
and crons alike route through it, every deployment is a ledger
request with a reason and a driver-minted deploy token, and
reconciliation against vercel's deployment list catches
anything that didn't. stdlib python, no dependencies.

## deploy tokens: success means observed live

every deployment mints a unique token, `<label>-<128-bit
base32>` (label = root subdomain), recorded in the ledger at
request time and injected into the artifact as `/.deploy-token`
(plain text: token, project, channel, commit, minted_at). after
deploying, the driver fetches `https://<canonical>/.deploy-token`
(prod) or `https://<label>.preview.casuconsulto.click/.deploy-token`
(preview), cache-busted with no-cache headers, and compares.
**a deployment is successful only when its minted token is
observed live.** mismatch or absence: outcome `unverified` in
the ledger, exit 7, however green the deploy command looked.
edge caches can serve a stale token briefly; the driver retries
for propagation, and a persistent mismatch is reported
unverified, never assumed. projects whose deploy script drops
`.deploy-token` will read unverified until the script ships it
(the driver puts the file in the script's cwd and the token in
`$DEPLOY_TOKEN`).

the token is a proof-of-deployment nonce, publicly fetchable by
design — not a credential, grants no api access — so the ledger
stores it in full, which makes verification and reporting
simple. bypass entries have no token; that absence is exactly
how a non-driver deployment stays distinguishable. ingest
bundles carry the same contract: provenance token +
`.deploy-token` file, verified at activation
(docs/ingest.md).

## usage

    driver/deploy.py <project> [--channel prod|preview] \
      --what "what ships, concretely (feature/commit)" \
      --why-prod "why production now; why not batch/preview" \
      --verified "what was actually checked before asking" \
      [--requester <chat-or-cron-name>] \
      [--borrow-from <project> --justification "oz's words" --confirmed] \
      [--dry-run] [--emergency --justification "oz's words"] \
      [--shadow | --gate] [--no-deploy]

the leading word `deploy` is accepted and ignored, so
`deploy.py deploy <project> ...` works too. stdout is one json
object (decision, request id, charge, proposed donor,
next-slot-free, deployment url/id, verify results, warnings,
exit code); human notes and the deploy command's own output go
to stderr.

the three reason fields are mandatory and non-empty — a request
that cannot fill all three is a deploy that should not happen,
and the driver refuses it (exit 6) before touching the api.
borrow flags are all-or-nothing: `--borrow-from` requires
`--justification` and `--confirmed`, because the justification
is oz's, verbatim, and the driver never invents one or
self-confirms. `--emergency` likewise requires a justification.

## modes: shadow first

shadow is the default (`DEPLOY_BUDGET_MODE=shadow`, or
`--shadow`): the driver creates the request, reports the gate
decision, and **does not block** — `needs_borrow` and
`hard_gated` deploy anyway with a loud warning, and the borrow
need / hard gate is recorded in the outcome note. api
unreachable in shadow also deploys, logging the request locally
(see below). this is rollout step 1: ledger + reconciliation
prove themselves against vercel's count before the gate bites.

gate mode (`DEPLOY_BUDGET_MODE=gate` or `--gate`) blocks:

| exit | meaning |
|---|---|
| 0 | deployed (or `--dry-run` / `--no-deploy` completed) |
| 2 | `needs_borrow`: out of allotment; json names the proposed donor. bring the justification prompt to oz, resubmit with `--borrow-from --justification --confirmed` |
| 3 | `hard_gated`: rolling vercel count at 100; json carries next-slot-free |
| 4 | api unreachable (or its response carried no decision): fail closed, unless `--emergency` with a justification |
| 5 | deploy command failed; failure recorded as the outcome |
| 6 | usage error: missing reason fields, unknown project, partial borrow flags, emergency without justification |
| 7 | deployed but token not observed live: outcome `unverified`, not a successful deployment |

a deploy whose verify urls don't all return 200 records
`verified_live: false` — liveness is a separate fact. but the
token is the success criterion: not observed live means exit 7
and status `unverified`, full stop.

## preview channel

`--channel preview` (prod is the default, for backward compat):
stage the deploy set (source-copy fallback for script projects),
inject the token, rsync `--delete` to
`tacitus@cloud.casuconsulto.click:/srv/preview/<label>/dist/`,
verify the preview vhost + token, record ledger
channel `preview`, charge `unbudgeted`. reason fields are still
mandatory; borrow flags are refused (nothing to borrow).
registry `preview_mode`: `generic` (driver rsync), `shim`
(trackist/tunes/docs own their preview service: driver runs
their `tools/deploy-preview.sh` with token in env/cwd, or
refuses clearly — it never clobbers a shim), `manual` (no
source yet: refuses). label = root subdomain (tunes, glitch,
barback, hub for the apex); wildcard dns + generic preview-host
(port 8013) mean the vhost is ready before the first deploy.

## new projects start here

    driver/new-project.py <label> [--canonical <host>] \
        [--slug <slug>] [--source-dir <dir>] [--dry-run]

registry entry + `/srv/preview/<label>/dist/` + caddy vhost
block (backup/validate/reload, neighbors verified) + printed
next steps. this is the standing start shape: preview vhost
ready before first deploy, deploys through the driver from day
one.

## what a run does

1. validates reasons/flags, loads `registry.json` (repo root;
   `$DEPLOY_BUDGET_REGISTRY` or `--registry` overrides), refuses
   unknown projects.
2. syncs any pending local requests (below) — skipped on
   `--dry-run`, which creates no requests at all.
3. `POST /budget/requests` with project, vercel project,
   environment, requester, and the three reason fields
   (`reason_what` / `reason_why_prod` / `reason_verified`). if
   the decision is `needs_borrow` and borrow flags were given,
   `POST /budget/requests/:id/borrow` attaches donor,
   justification, and oz's confirmation, and the gate re-runs.
4. applies the mode's gating (table above).
5. deploys: the registry entry's `deploy_script` if it has one
   (projects-hub's `deploy-hub.sh`, daily's `deploy-daily.sh` —
   existing scripts are callees, run with cwd = source dir),
   else a clean copy of `deploy_set` plus `.vercel` linkage
   staged in a temp dir named exactly the project under
   `~/workspace/deploy-tmp/` (not `/tmp` — tmpfs filled
   mid-deploy on dec 11), deployed with
   `~/workspace/vercel-cli/node_modules/.bin/vercel deploy
   --prod --yes --scope ozmos` (`$VERCEL_CLI` overrides). a
   missing deploy_set item aborts before the cli runs; the set
   is the contract. deployment url/id are parsed from output.
6. curl-checks the entry's `verify_urls` (GET, 200 = live, a
   few retries for propagation).
7. `POST /budget/requests/:id/outcome` with status
   (`deployed` / `failed` / `requested-only` for `--no-deploy`),
   deployment id/url, `verified_live`, and a note carrying any
   shadow-mode warnings.

`--dry-run` does none of that: it `GET`s `/budget`, computes
the would-be decision locally from the state (hard gate at the
rolling limit, approved with headroom, `needs_borrow` with the
largest-headroom donor proposed), prints it with the state, and
exits 0. if the state doesn't carry enough to decide — or the
api is down — the decision is `unknown` and the state (or the
error) is reported; still exit 0, still no request created.

`--no-deploy` records the request and a `requested-only`
outcome without executing anything: the shadow-mode round-trip
test, and the safe way to check token/api wiring.

## api unreachable, emergencies, pending sync

when the api can't be reached (transport failure, auth failure,
5xx) and the deploy proceeds anyway — shadow mode, or gate mode
with `--emergency` + justification — the request is appended to
`~/.local/state/deploy-budget/pending.jsonl`
(`$DEPLOY_BUDGET_PENDING_FILE` overrides) before deploying, and
its outcome is written back into the same entry after. at the
start of every later non-dry-run invocation the driver syncs
pending entries to the api as requests with `emergency: true`
(plus their outcome, once the ledger id exists) and removes the
synced ones. a decision response counts as synced even if it's
`needs_borrow`/`hard_gated` — the deploy already happened; the
point is the ledger entry exists. entries that still can't
reach the api stay put. emergencies are visible in reporting as
emergencies.

## configuration

| env | default | meaning |
|---|---|---|
| `DEPLOY_BUDGET_MODE` | `shadow` | `shadow` or `gate` |
| `BUDGET_API_URL` | `https://api.casuconsulto.click/budget` | api base; endpoints are `/requests`, `/requests/:id/borrow`, `/requests/:id/outcome` under it, state is the base itself |
| `BUDGET_TOKEN` | — | bearer token |
| `DEPLOY_BUDGET_TOKEN_FILE` | `~/.config/deploy-budget/token` | token file when the env var is unset |
| `DEPLOY_BUDGET_REGISTRY` | repo-root `registry.json` | registry path |
| `DEPLOY_BUDGET_PENDING_FILE` | `~/.local/state/deploy-budget/pending.jsonl` | local emergency log |
| `DEPLOY_BUDGET_REQUESTER` | `tacitus` | default `--requester` |
| `VERCEL_CLI` | `~/workspace/vercel-cli/node_modules/.bin/vercel` | cli for deploy_set deploys |
| `BUDGET_API_TIMEOUT` | `10` | api timeout, seconds |

## registry

`registry.json` maps slug → `{vercel_project, source_dir,
deploy_script, deploy_set, verify_urls}` (plus optional
`vercel_link_dir` / `notes`). seeded dec 11 2026 with all 28
vercel projects: source dirs and deploy sets read off
`~/workspace/vercel-apps` on disk, verify urls from each
project's own `og:url` (daily: its deploy script). deploy sets
exclude `.git`, `.vercel` (the driver adds linkage itself),
`.env*`, `node_modules`, `__pycache__`, `tests`, `*.log`, and
`.passcode-hash`. four projects had no source dir on disk —
retention-pond-page, wiki, docs, baph — and carry nulls rather
than inventions; fill them in before deploying those through
the driver (it refuses with exit 5 and records why).
renoise-tracker's source is the trackist build dir, which has
no `.vercel` linkage; `vercel_link_dir` points at
`~/workspace/vercel-apps/renoise-tracker` for the linkage copy.

seeded deploy sets are a starting point, not gospel: before
gate mode, each project's set deserves one reviewed deploy
through the driver (that's what shadow mode is for), because a
set that's missing a directory deploys a site missing routes.

## shadow-mode operating notes

- run everything through the driver now, even though it doesn't
  block: the ledger matching vercel's count for three
  consecutive days is the exit criterion for gate mode, and it
  can't match if deploys bypass the driver. bypasses reconcile
  as unaccounted — that's the visible to-do list, not a
  failure of shadow mode.
- `needs_borrow` / `hard_gated` warnings in shadow are the
  rehearsal for gate mode: if they'd bite constantly, the
  allotment formula is wrong, not oz (spec, failure modes).
  report borrow frequency; revisit the formula on evidence.
- sweep the existing callers (deploy-hub.sh invocations,
  dashboard sync cron, dash refresh) to call the driver with
  their requester name and a reason template, per rollout
  step 3. until swept, their deploys show as bypasses.
- `--no-deploy` is the smoke test after token or api changes:
  a real ledger entry, no deployment spent.
- flipping to gate is one env var (`DEPLOY_BUDGET_MODE=gate`)
  plus the AGENTS.md standing rule; nothing in the driver
  changes. do it on oz's word, after the shadow exit criterion.

## tests

    python3 -m unittest discover -s tests -v

fake api stub (serves `/.deploy-token` like a live surface) +
fake deploy script/vercel cli, driver run as a subprocess. exit
codes 0/2/3/4/5/6/7 in gate and shadow, token mint/inject/
verify + mismatch-unverified, preview channel staging/rsync
target, shim refusal, new-project bootstrap dry-run + local,
dry-run purity, missing reasons, borrow flow, emergency log +
sync, `--no-deploy`, clean-copy deploy_set staging.
