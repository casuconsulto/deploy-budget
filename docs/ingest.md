# ingest channel — bundles, activation, rollback

phase 2 of the deployment system, built dec 11 2026 on oz's
"both, budget first then ingest". contract:
[../INGEST-SPEC.md](../INGEST-SPEC.md); budget companion:
[../SPEC.md](../SPEC.md). the point: content, data, templates,
fragments, and static assets ship through our own channel at
whatever pace the work moves, and vercel deployments shrink to
rare shell/router/code releases governed by the budget.

the service is the same process as the budget api (port 8008 on
the ec2 box, caddy routes `/ingest*` there alongside `/budget*`).
bundle code: `service/ingest.py`; http routing + auth:
`service/app.py`. client: `driver/ingest.py`; ci runner:
`driver/ci.py` (both below).

## the standard form: bundle + manifest

a bundle is a tar.gz with `manifest.json` at its root plus the
files the manifest describes. nothing else: tar contents must
match the manifest exactly, no extra or missing files, no
absolute or `..` paths, no links/devices, bundle ≤ 50mb
compressed, file ≤ 20mb, decompressed total ≤ 64mb, manifest
≤ 4mb, ≤ 10000 files. ingest streams (wave 3): tar stream
mode, chunked sha256 + secret scan, files spool to staging on
disk and promote into the object store only after the whole
bundle validates — heap holds a chunk and the manifest,
regardless of bundle size; a rejected bundle leaves no
objects. active files serve by sendfile/stream with the
manifest sha as etag (304/HEAD read no body); request threads
are bounded (`BUDGET_MAX_THREADS`, default 16) and one ingest
runs at a time.

```json
{
  "form": 1,
  "project": "projects-hub",
  "commit": "42c51c8",
  "built_at": "2026-12-11T21:42:00-06:00",
  "kind": "data",
  "files": [
    {"path": "registry.json", "sha256": "…", "bytes": 12345}
  ],
  "entrypoints": {"registry": "registry.json"},
  "verify": [
    {"url": "https://casuconsulto.click/",
     "expect_status": 200, "expect_contains": "projects"}
  ],
  "provenance": {
    "requester": "casuconsulto.click chat",
    "reason_what": "docs card added, counts recomputed",
    "reason_why_now": "hub stale since this morning's repos",
    "tests": {"suite": "hub parity", "passed": 47, "failed": 0}
  }
}
```

rules the ingester enforces, all rejections naming the reason:

- `form` must be `1`; unknown versions are rejected, not guessed.
- `project` must match the path project.
- `kind` (or `kinds`, a list) names one or more of `data`,
  `template`, `assets`, `fragment`. a bundle may carry several.
- every file's sha256 + byte count must match the tarball.
- provenance is part of the form: `requester`, `reason_what`,
  `reason_why_now`, and `tests {suite, passed, failed}` are
  required. an ingest with no provenance is rejected, same as a
  deployment request with no reason.
- `template`-kind bundles are code arriving by the unbudgeted
  channel, so they additionally require a green parity diff:
  `provenance.parity.passed: true` or
  `provenance.tests.parity_passed: true`.
- no secrets in bundles. contents (manifest included) are scanned
  for credential shapes — github tokens, `sk-…` keys, aws key
  ids, private-key headers, bearer tokens, slack/gitlab tokens —
  and rejected naming the file, never the value. configuration
  lives in the service environment, never in the artifact.

bundle id = sha256 of the canonical manifest (json, sorted keys,
compact separators). files store content-addressed by sha256
under the store root (env `INGEST_ROOT`, default `data/ingest`
beside the budget db; on the box
`/home/ubuntu/deploy-budget/data/ingest`). resubmitting an
identical bundle dedupes to the same id (`deduped: true`, http
200 instead of 201) and stores nothing new. note `built_at` is
in the manifest, so rebuilding later is a new bundle id over the
same content-addressed files — cheap, and honest about when.

## api

base `https://api.casuconsulto.click/ingest`. bearer
`BUDGET_TOKEN` on everything except health and active-file
serving. metadata reads are authed (provenance carries internal
deliberation, same rule as the ledger); rendered output is the
public site.

### `GET /ingest/health` — public

liveness only: `{"ok": true, "service": "deploy-budget-ingest"}`.

### `POST /ingest/<project>` — authed, tar.gz body

`Content-Type: application/gzip`, body is the bundle. validates
the whole form, stores objects + the bundle record, does **not**
activate. returns `201 {bundle_id, project, kinds, commit,
file_count, total_bytes, deduped, activated: false, provenance}`
(200 when deduped). validation failure: `400 {error, missing}`
with the reason named; over-cap: 413.

### `POST /ingest/<project>/activate` — authed

`{bundle_id}`. flips the project's active pointer atomically
(temp file + `os.replace`; the previous bundle is retained),
then runs the bundle's verify checks against the live urls —
after the flip, because the checks must read what the new bundle
serves. each check: GET, `expect_status` (default 200),
`expect_contains` substring, 10s timeout; origin-relative urls
(`/ingest/<project>/active/<path>`) resolve against env
`INGEST_PUBLIC_ORIGIN` (default `https://api.casuconsulto.click`),
so a bundle can verify against its own freshly flipped files.

- verify green: `200 {ok, active, previous, verify, ledger_id}`.
  the shipment lands in the budget ledger with channel `ingest`,
  charge `unbudgeted`, status `deployed`, reason fields from
  provenance (`reason_verified` from the tests summary + verify
  count). one ledger for every channel.
- verify red: pointer flips back exactly, `409 {ok: false,
  rolled_back: true, active: <old>, verify: [...]}`. activation
  history records the failed attempt; no ledger entry — a bundle
  that did not stay active is not a deployment.
- unknown bundle for the project: 404. missing bundle_id: 400.

### `POST /ingest/<project>/rollback` — authed

flips to the previous bundle, verifies it the same way, reports
the same shape. the bundle rolled away from becomes `previous`,
so rolling forward again is the same one call. no previous
bundle: 409, nothing flips. a successful rollback also writes a
ledger entry (it is a shipment; reason_what is prefixed
`rollback to bundle <id>:`).

### `GET /ingest/<project>` — authed

`{project, active, previous, active_bundle_id,
previous_bundle_id, bundles, history}` — active/previous bundle
summaries with provenance, recent bundles, and activation
history (action, ok, rolled_back, verify results, ledger id).
404 when the project has never ingested.

### `GET /ingest` — authed

every project: active bundle + id, previous id, bundle count,
`last_ingest_at`, `last_activated_at`. the "what is live, since
when, shipped by whom" view (provenance inside `active`).

### `GET /ingest/<project>/active/<path>` — public

one file from the active bundle, content-type by extension,
tiered `Cache-Control` (html `no-cache`, hashed names
immutable, fonts/wasm a week, images a day, else 60s
must-revalidate; token `no-store`), `ETag` =
the file's sha256 (304 on revalidation), `X-Ingest-Bundle` names
the bundle that served. lookup is by exact manifest path, so
traversal spellings simply 404. this is the api-origin proof
surface today and the origin the ssr layer / vercel middleware
will read from at canonical cutover. HEAD works too.

### `POST /ingest/ci/webhook` — bearer or `X-CI-Secret`

stub, honestly: records the event (table `ingest_ci_events`),
returns `202 {queued: true, executed: false, event_id}`, and
executes nothing. auth is the bearer token, or the shared-secret
header when env `INGEST_CI_SECRET` is set. github webhooks sign
payloads with hmac rather than a shared-secret header, so this
is not yet a github-native endpoint — see ci below for what
actually runs tests today and what remains.

## client: driver/ingest.py

stdlib, executable, json on stdout, notes on stderr. api from
`$INGEST_API_URL` (default `https://api.casuconsulto.click/ingest`),
bearer token from `$BUDGET_TOKEN` or
`~/.config/deploy-budget/token`. exit codes match
`driver/deploy.py`: 0 ok, 4 api unreachable/auth, 5 shipment
failed (validation rejected; verify failed and rolled back),
6 usage.

```sh
# build only (writes <project>-bundle.tar.gz unless --out)
driver/ingest.py bundle --dir ~/workspace/projects-hub-data \
  --project projects-hub --kind data \
  --requester "casuconsulto.click chat" \
  --what "docs card added, counts recomputed" \
  --why-now "hub stale since this morning's repos" \
  --tests-suite "hub parity" --tests-passed 47 --tests-failed 0 \
  --verify-url https://casuconsulto.click/ \
  --verify-contains projects

driver/ingest.py submit projects-hub-bundle.tar.gz   # no activate
driver/ingest.py activate projects-hub <bundle_id>
driver/ingest.py status [projects-hub]               # all if omitted
driver/ingest.py rollback projects-hub
driver/ingest.py ship <same flags as bundle>         # all three steps
```

bundle building walks `--dir` recursively (skipping `.git`,
`__pycache__`, `.harness`; `--exclude GLOB` adds fnmatch
exclusions over relative paths), hashes every file into the
manifest, and packs deterministically (sorted members, zeroed
mtimes — `built_at` is the only clock). `--kind` repeats or
comma-separates; `--commit` defaults to the dir's git HEAD;
`--parity-passed` records the template-kind parity gate;
`--verify-url`/`--verify-contains`/`--verify-status` pair by
order; `--entrypoint name=path` repeats. a root `manifest.json`
in `--dir` is refused (the generated manifest owns that name)
and symlinks are refused rather than followed — bundles carry
bytes, not links.

## ci: driver/ci.py

tests live in repos; ci is the mechanism that runs them before
anything ships. the runner is ours, on our box/vm — github
actions minutes are another band limit with a friendlier name.

```sh
driver/ci.py --project projects-hub --dir ~/workspace/projects-hub \
  --test-cmd "python3 -m unittest discover -s tests" \
  --kind data --tests-suite "hub parity" \
  --tests-passed 47 --tests-failed 0 --ship
```

- runs `--test-cmd` in `--dir` (shell string; output to stderr,
  stdout stays one json object).
- green: builds the bundle with provenance (requester `ci`
  unless `--requester`; `--what`/`--why-now` default to the ci
  shipment wording, override with the concrete reason). `--out`
  writes the tarball; `--ship` submits + activates.
- red: exit 5, a report and nothing else — no bundle file even
  when `--out` was given, no ingest, no deploy request.
- test counts come from `--tests-passed`/`--tests-failed` when
  the caller measured them; otherwise the exit code is the whole
  result (passed 1, failed 0, suite = `--tests-suite` or the
  command). the runner does not parse suite output — invented
  counts would poison the provenance.

### trigger: webhook vs poll, honestly

nothing invokes ci automatically yet. `POST /ingest/ci/webhook`
records events into `ingest_ci_events` and returns 202 queued,
but executes nothing, and its auth (bearer, or `X-CI-Secret`
shared-secret header when `INGEST_CI_SECRET` is set) is not
github's hmac payload signing. so today ci runs where a
human/agent/cron invokes `driver/ci.py` directly. the two honest
routes to automatic:

- **webhook executor**: verify github's `X-Hub-Signature-256`
  hmac, map repo+ref to a project config (dir, test cmd, kind),
  check out/pull, run ci.py. needs the repo checked out on the
  box and a per-project ci registry.
- **poll**: a cron on the box/vm watches repos for new commits
  and runs ci.py when HEAD moves. dumber, no inbound surface,
  latency = poll interval; also the reconciliation backstop if
  webhooks are ever added (spec proposal: webhook, poll as
  reconciliation).

either way the executor is a later, separately-verified step;
the stub endpoint exists so the event shape and auth seam are
recorded now, not so anything can claim ci is wired.

## runbook

ship content (the normal path):

```sh
driver/ingest.py ship --dir <content-dir> --project <slug> \
  --kind data --requester "<chat>" --what "..." --why-now "..." \
  --tests-suite "<suite>" --tests-passed N --tests-failed 0 \
  --verify-url https://api.casuconsulto.click/ingest/<slug>/active/<file> \
  --verify-contains "<expected substring>"
```

- verify red on activate: the pointer already flipped back;
  read the `verify` array in the 409 report, fix the bundle or
  the check, ship again. nothing is half-live.
- bad bundle live (verify passed, eyeballs say no):
  `driver/ingest.py rollback <slug>` — one flip, verified, no
  rebuild. rolling forward again is the same call.
- what is live: `driver/ingest.py status [<slug>]`; ledger view:
  `GET /budget/ledger?channel=ingest` (authed).
- rejected submit: the 400 names the reason (form, hash,
  provenance field, secret-shaped file, template parity). fix
  the bundle; a rejected bundle stores nothing.
- ingest api down: shipping pauses, sites unaffected. channel-1
  vercel deploys remain available under budget for emergencies.
- store on the box: `INGEST_ROOT` (unit:
  `/home/ubuntu/deploy-budget/data/ingest`) — `objects/` by
  sha256, `pointers/<project>.json`; bundle/activation history
  in the budget sqlite db. redeploys never overwrite either.
  backup = db + that directory together.

## canonical cutover: remaining steps

what exists is the channel and the api-origin proof surface
(`/ingest/<project>/active/<path>`). what does not exist yet is
any canonical site reading from it. per project, in the spec's
migration order (hub, dashboard data, player data, themes, then
the no-js family by evidence):

1. extract the project's content into a bundle-shaped source
   (registry/data files) with a parity check against live.
2. ssr origin reads the active bundle (per request, or cached
   keyed by bundle id so activation is invalidation); last-good
   snapshot policy decided per consumer (open question 4).
3. vercel middleware rewrites the dynamic routes to the ssr
   origin — channel-1 code, deployed rarely, through the budget
   driver. canonical url never changes.
4. verify checks in the manifest point at the canonical urls,
   not just the api origin.
5. done when the project's vercel deployments drop to code-only
   cadence and its content updates show in the ledger as ingest.

also remaining, channel-level: ci trigger executor (webhook hmac
+ repo checkouts on the box, or poll — above), and the
preview/prod toggle reading the same pointer machinery.
