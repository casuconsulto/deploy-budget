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
absolute or `..` paths, no links/devices, bundle ≤ 50mb, file
≤ 20mb.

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
`Cache-Control: public, max-age=60, must-revalidate`, `ETag` =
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
