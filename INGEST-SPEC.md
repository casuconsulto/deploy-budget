# deployment as ingest — ssr, ci, cd spec

status: phase 2 built dec 11 2026 (oz: "both, budget first then
ingest") — bundle store/validation/activation/rollback/serving,
client, and ci runner in this repo; contract as implemented in
docs/ingest.md. deviations from the draft below: bundle transport
is tarball (open question 1, as proposed); template-kind gate is
the parity requirement (open question 3, as proposed); ci webhook
is a recording stub with shared-secret auth, not yet a
github-hmac executor (open question 2 unresolved — poll vs
webhook executor remains); canonical ssr/middleware cutover per
project is not done, active bundles serve from the api origin
until then. companion to [SPEC.md](SPEC.md) (deployment budget).
the budget governs the scarce channel; this spec shrinks how
much traffic needs it.

## the idea in one paragraph

a deployment stops meaning "upload a whole site to vercel" and
starts meaning "publish a standard-form bundle to our own
infrastructure, which renders it on demand." the channel is
ours — `api.casuconsulto.click/ingest/<project>` on the ec2 box —
so it has no quota but our own disk. vercel stays in front as
the permanent router (oz, dec 11 2026) and its deployments
become rare shell/router/code releases, governed by the
budget. content, data, and templates flow through ingest at
whatever pace the work actually moves.

evidence for the split, dec 11 2026 audit: 103 vercel
deployments in a day; dashboard 18 + player 15 + projects-hub
13 + themes 9 = 55 of them, and most of those were content
wearing a deployment costume — data syncs, card edits, theme
definitions. ingest is aimed at exactly that class. code-shaped
iteration (trackist's 29) is answered by preview-first on the
cloudzy box, not by ingest.

## three channels

| channel | carries | quota | governed by |
|---|---|---|---|
| vercel deploy | shell, router, middleware, new code | 100/rolling-24h | deployment budget (SPEC.md) |
| ingest | content, data, templates, fragments, static assets | ours | this spec |
| preview | work in progress, verification | ours | preview environment doc |

every shipment chooses a channel deliberately. the default
question flips from "deploy it" to "which channel does this
change belong in" — and the answer is ingest unless the change
is genuinely code.

## the standard form: bundle + manifest

a deployment is a bundle: a set of files plus a manifest that
describes them completely enough that the receiving side needs
no project-specific knowledge to validate, store, activate,
verify, or roll back.

```json
{
  "project": "projects-hub",
  "commit": "42c51c8",
  "built_at": "2026-12-11T21:42:00-06:00",
  "kind": "data",
  "files": [
    {"path": "registry.json", "sha256": "…", "bytes": 12345}
  ],
  "entrypoints": {"registry": "registry.json"},
  "verify": [
    {"url": "https://casuconsulto.click/", "expect_status": 200,
     "expect_contains": "projects"}
  ],
  "provenance": {
    "requester": "casuconsulto.click chat",
    "reason_what": "docs card added, counts recomputed",
    "reason_why_now": "hub stale since this morning's repos",
    "tests": {"suite": "hub parity", "passed": 47, "failed": 0,
              "report_sha256": "…"}
  }
}
```

rules of the form:

- **kinds**: `data` (records/json the ssr layer renders from),
  `template` (rendering code/templates the ssr service loads),
  `assets` (static files served as-is), `fragment` (a component
  other properties embed via the registry). a bundle may carry
  several kinds; the manifest says which.
- **content-addressed**: files stored by sha256. re-ingesting
  unchanged files costs nothing; identical bundles dedupe to
  the same activation.
- **self-describing**: verify urls and expectations travel with
  the bundle. the activator runs them; a bundle that fails its
  own verification does not stay active.
- **provenance is part of the form**: requester, reason fields
  (same three-field discipline as the budget ledger), and test
  results. an ingest with no provenance is rejected, same as a
  deployment request with no reason.
- **no secrets in bundles.** configuration and credentials live
  in the service environment, never in the artifact. the
  ingester scans for credential-shaped content and rejects.

## ingest api

`api.casuconsulto.click/ingest` — path namespace on the ec2 box
behind the existing caddy router, alongside gigglebitch (root),
bidipoqo (`/bidipoqo`), cads (`/cads`), and budget (`/budget`).
bearer-token auth on writes; reads of bundle metadata authed;
rendered output is the public site, as before.

- `POST /ingest/<project>` — submit manifest + files (multipart
  or tarball with manifest at root). validates form, hashes,
  secret scan. stores content-addressed. does not activate.
  returns bundle id.
- `POST /ingest/<project>/activate` — `{bundle_id}`. flips the
  project's active pointer atomically, runs the bundle's verify
  checks against the live urls, records the outcome. on verify
  failure, flips back and reports. previous bundle remains
  addressable.
- `POST /ingest/<project>/rollback` — flip to the previous
  bundle. one call, no rebuild.
- `GET /ingest/<project>` — active bundle, previous bundle,
  recent ingest history with provenance.
- `GET /ingest` — every project's active bundle and last ingest
  time. the "what is live, since when, shipped by whom" view.

activation is a pointer, not a copy: the ssr service reads the
active bundle per request (or caches with the bundle id as the
cache key, so activation is also cache invalidation).

## ssr rendering

the rendering core exists: ssr-kit (dec 11 2026) — catch-all
router, page shell, cache headers, the contract of full html on
arrival, data endpoints linked from source, `?format=json|txt`
twins, edge cache instead of repo cache, honest failure. the
cads api + daily/hub cad-pems pages already run on it. this
spec formalizes where rendering happens and what it reads:

- **origin**: the ssr service runs on the ec2 box, reading the
  registry and active bundles. vercel shell rewrites dynamic
  routes to the ssr origin; the canonical url never changes.
  amendment (oz, dec 12 2026 ~14:42 cst): the ssr layer is
  the router — no vercel middleware flag-reading, no global
  config, no dns flip. the shell is dumb rewrites (channel-1
  code, deployed rarely, budgeted); the prod/preview toggle
  switch lives server-side in the budget api, read per request
  by the ssr router (`/ssr/<slug>/*`), prod = active ingest
  bundle, preview = preview origin fetched server-side with
  badge injected and noindex stripped, `?env=` visitor
  override with cookie, `x-served-from` always, fail-open to
  prod. rng is the first project (dec 12 2026); contract in
  docs/toggle.md.
- **static assets** ship in bundles and serve from the origin
  with immutable cache headers (content-addressed names where
  practical); the edge caches them. asset changes are ingest,
  not deployment.
- **no-js family** (essays/journal/wiki/lyrics/plates/suno
  tracks/gigglebitch presets/queue snapshot/player pages):
  server-rendered per slug from ingested data, presenting as
  static endpoints. the presentation rule from dec 10 stands;
  ingest is how their content updates without redeployment.
- **registry** is the shared data layer (site-wide, oz dec 11):
  projects write their own records, read everyone's; fragments
  embed across properties as a backend structuring choice.
  registry writes are ingest-kind `data` with the same
  provenance discipline.
- **failure**: ssr origin down means vercel serves the last-good
  snapshot where one exists (per-consumer snapshots, per the
  registry design) and honest 502s where it doesn't. ingest
  being down never takes the site down; it only pauses shipping.

## ci

- tests live in repos with real coverage (standing rule,
  dec 11). ci is the mechanism that runs them before anything
  ships, on either channel.
- **runner on our own box** (ec2), triggered by push webhook or
  poll. github actions minutes are another band limit with a
  friendlier name; the point of this spec is leaving band
  limits, so ci runs where the quota is ours.
- a green run produces the bundle; the manifest's provenance
  carries suite name, pass/fail counts, and the report hash.
  a red run produces a report and nothing else — no bundle, no
  ingest, no deploy request.
- ci also runs the parity/diff checks where they exist (hub
  structural parity is the model): rendered output from the new
  bundle diffed against live before activation is allowed.

## cd

the pipeline, end to end, for an ingest shipment:

1. commit (granular, per standing rule).
2. ci: suites green, bundle built with manifest + provenance.
3. ingest: bundle submitted, validated, stored.
4. activate: pointer flip, verify checks against live urls.
5. record: the shipment lands in the deployment ledger (budget
   api) with channel `ingest`, charge `unbudgeted`, reason
   fields and provenance attached. one ledger for every
   channel; reporting shows deployments by channel over time,
   and the vercel line flattening is the measurable goal.
6. rollback is a pointer flip, available at every step after
   activation, exercised without ceremony when verify or
   eyeballs say so.

channel-1 shipments follow the same pipeline until step 3,
where the budget driver takes over (SPEC.md). the reason
fields, provenance, and ledger entry are identical; only the
gate differs.

## migration order

classified by deploy frequency × content volatility, from the
dec 11 audit. no flag day.

1. **hub** — registry seed extracted, preview renderer
   parity-clean. cutover (registry home in the shared backend,
   ssr origin behind middleware, card edits become ingest) is
   the proof of the whole model.
2. **dashboard data** — 18 deploys/day of mostly data/shell
   sync becomes ingest; the shell deploys when the shell
   changes.
3. **player data** — data.json and library updates ingest;
   player code stays channel 1, batched.
4. **themes** — theme definitions are data; the selector reads
   the registry. 9 deploys becomes ingest.
5. then by evidence: suno explorer, journal, lyrics, daily —
   the no-js family, per-slug ssr from ingested content.

each migration is done when that project's vercel deployments
drop to code-only cadence and its content updates show in the
ledger as ingest. the budget's per-project reporting is the
scoreboard.

## failure modes

- **bad bundle activates**: verify checks flip it back
  automatically; manual rollback is one call. blast radius is
  one project, one pointer.
- **ingest api down**: shipping pauses, site unaffected.
  channel-1 deploys remain available under budget for genuine
  emergencies.
- **ssr origin down**: last-good snapshots serve; honest 502
  where none exist. vercel shell and static assets unaffected.
- **bundle form drift**: manifest schema is versioned
  (`"form": 1`); the ingester rejects unknown versions rather
  than guessing. form changes are spec changes, recorded here.
- **ingest becomes the new unexamined habit**: provenance and
  reason fields are required precisely so shipping stays
  deliberate at ingest speed. the ledger review habit applies
  to all channels.

## tests

- manifest validation: hash mismatch, missing provenance,
  secret-shaped content, unknown form version — all rejected.
- activation atomicity: no request observes a half-flipped
  project; verify failure rolls back.
- rollback: previous bundle serves byte-identical output.
- ssr contract: full html no-js, endpoint twins, cache headers,
  honest failure (ssr-kit suite, extended per consumer).
- ledger: ingest shipments recorded with channel and charge;
  channel totals reconcile with ingest history.

## open questions for oz

1. bundle transport: tarball upload vs rsync-to-staging +
   manifest submit. (proposal: tarball to the api — one
   channel, works from any chat/vm, no ssh surface.)
2. ci trigger: github webhook to the ec2 runner vs polling.
   (proposal: webhook, with poll as reconciliation.)
3. whether template-kind bundles (rendering code) need a
   stronger gate than data — they are code, arriving by the
   unbudgeted channel. (proposal: template ingest requires the
   same reason fields plus green parity diff; still unbudgeted,
   but visibly code in reporting.)
4. snapshot policy: which consumers keep last-good snapshots,
   and how stale is acceptable before honest 502.

## amendment dec 11 2026 ~23:25 cst: deploy tokens

ingest shipments carry the same token contract as prod/preview
deploys (SPEC.md amendment): the client mints
`<project>-<128-bit base32>` per bundle, provenance carries
`deploy_token` + `token_minted_at`, the bundle includes a
`.deploy-token` file (service rejects a provenance token with
no serving token file), and activation records the token
verified in the ledger with verify url
`/ingest/<project>/active/.deploy-token`. public nonce, not a
credential.

## amendment dec 12 2026 ~15:25 cst: durability

cloud boxes aren't guaranteed permanent (oz), so ingest state
gets durable storage outside them: hourly backup of ledger
sqlite (consistent snapshot), content-addressed bundle objects
(incremental), activation pointers, switch state, and config
snapshots to object storage — dual destination, s3 +
cloudflare r2 ("can we have both", oz), same layout, either
sufficient to restore. per-run manifest with hashes; restore
is hash-verified and drilled, not assumed. backup status is
visible in GET /budget (stale > 2h flagged per destination)
and runs are ledger entries channel=backup. preview dists on
cloudzy are reproducible-by-design from repos + driver, not
backed up. hourly, not continuous: worst case < 1h of ledger
changes. implementation + runbook: docs/backup.md.

## non-goals

- replacing vercel as router/front door. decided against
  dec 11; the box is origin and staging, vercel is the
  permanent edge.
- budgeting ingest. the channel is ours; provenance and
  reporting provide the discipline, not a quota.
- a general-purpose paas. this serves casuconsulto properties,
  shaped by their actual deploy patterns.
