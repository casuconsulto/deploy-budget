# deploy-budget

the deployment system for the casuconsulto.click projects: one driver
script that deploys every project, a registry of declarative deploy
manifests, and a small service that keeps the ledger of what deployed,
when, why, and whether it was actually verified live.

the name is historical. it started as a budget over a hosting free
tier's deployment limit (100 deployments per rolling 24h across
everything, spent like a raccoon with a stolen credit card); that
host (vercel) is retired, so the budget is effectively unlimited
and what remains is the part that turned out to matter: a
consistent deploy shape, reasons on record, and proof. the legacy
budget math is still in the code behind `BUDGET_UNLIMITED=0`, and
the full story is in [docs/history.md](docs/history.md).

## how a deploy works

1. every project declares how it deploys as a manifest in
   `registry.json` (`manifest_version: 1`): source, channel, build
   steps as argv lists, target. there are no per-project deploy
   scripts — the driver refuses script keys and shell-string commands.
2. `driver/deploy.py <project>` validates the manifest, opens a ledger
   request with the budget api (what ships, why production now, what
   was verified — all required), and executes the manifest.
3. channels: `preview` (the staging build, at
   `<label>.preview.casuconsulto.click`), `service` (systemd services
   on a server), `dev` (the dev environment at
   `<label>.dev.casuconsulto.click`, explicit `--channel dev` only),
   and `ingest` (content bundles, below). deploys are preview-first;
   a bare deploy defaults to preview — service when the manifest is
   service-only — never straight to production. `--channel prod`
   is the retired vercel channel and hard-refuses, naming the box
   channel to use instead. canonical surfaces ship through
   preview/service plus ingest bundles, with the prod/preview
   switch deciding what the canonical hostname serves.
   acting identity is enforced too: `--as agent:<name>` needs a
   live preview-deploy grant for the project, and service deploys
   refuse non-operators.
4. every deployment mints a unique token, injects it into the artifact
   as `/.deploy-token`, and counts as successful only when that exact
   token is fetched back from the live site. "the command exited zero"
   is not evidence; the token on the live surface is. a mismatch or
   absence marks the deployment `unverified`. the token is a public
   proof-of-deployment nonce, not a credential.

## the pieces

- `registry.json` — the project registry: one manifest per project,
  including each service's laziness classification (`lazy.mode`:
  static / lazy-module / socket-activated / always-on, with a
  `cap_mb` memory cap) so the box loads nothing it doesn't need.
- `driver/` — the command-line tools:
  - `deploy.py` — the deployment driver, the only sanctioned deploy path
  - `ingest.py` — client for the ingest channel (bundle / submit /
    activate / rollback / status / ship)
  - `switch.py` — flip a project's canonical hostname (its main public address) between its
    production and preview builds
  - `backup.py` — run/status/drill for the off-box backup
  - `ci.py` — ci runner that ships green builds as ingest bundles
  - `new-project.py` — scaffold a new registry entry (born on
    preview, box-shaped)
  - `api_transport.py` — the driver's client for the budget api
- `service/` — the budget api service (python standard library only):
  the ledger, the ingest bundle store, the prod/preview switch, and
  backup, in one process. binds 127.0.0.1:8008 behind a reverse proxy;
  the public base is `https://api.casuconsulto.click/budget`.
- `router/` — the host-router: one python-stdlib process folding
  the canonical-shell switch proxies, the preview-host static
  trees, and the ssr proxy path, with a generated routing table
  (`router.json`, from the registry). see `router/README.md`.
- `shell/` — the canonical-shell router the host-router folds in;
  the old units stay installed as the rollback path.
- `docs/` — contracts and runbooks: [driver.md](docs/driver.md)
  (manifest schema), [ingest.md](docs/ingest.md),
  [toggle.md](docs/toggle.md) (prod/preview switch),
  [backup.md](docs/backup.md), and [history.md](docs/history.md).
- `SPEC.md`, `INGEST-SPEC.md` — the original contracts.
- `tests/` — the test suite. `archive/` — retired deploy scripts,
  kept as history, not a deploy path.

## channels beyond preview/service

- **ingest**: content, data, templates, and assets ship as
  standard-form bundles (tar.gz with a `manifest.json` at the root,
  provenance required, secret-scanned, content-addressed) instead of
  full deployments. activation is an atomic pointer flip plus the
  bundle's own verify checks — failure flips back — and rollback is
  one call. most "deploys" were just content wearing a trench coat.
- **prod/preview switch**: a per-project switch decides whether the
  canonical hostname serves the production build or the preview build,
  per request, with flips recorded in the ledger. visitors can
  override with `?env=preview|prod`; preview outages fail open to
  production.
- **backup**: the ledger, bundle store, pointers, and switches back
  up hourly to object storage off the server, so the record survives
  the box. a ledger that dies with its box is just a diary.

## api summary

base `https://api.casuconsulto.click/budget`; bearer token
(`BUDGET_TOKEN`) on everything except health and the deploy token.
the ledger is never public: reasons and justifications are internal
deliberation.

| endpoint | what |
|---|---|
| `GET /budget/health` | public liveness |
| `GET /budget/.deploy-token` | public; token of the running deployment |
| `GET /budget` | current state: counts, per-project usage, reconciliation status |
| `POST /budget/requests` | create a deploy request (project, requester, reasons) |
| `POST /budget/requests/:id/borrow` | attach a donor/justification to a gated request |
| `POST /budget/requests/:id/outcome` | record deployment result + token evidence |
| `GET /budget/ledger` | entries newest first, filterable |
| `GET /budget/requests/:id` | one entry |
| `POST /budget/reconcile` | import/compare the host's deployment list; unmatched become `bypass` entries |
| `GET /budget/switch` | every project's switch state |
| `GET/POST /budget/switch/<slug>` | read/flip a project's prod/preview switch |
| `GET /budget/switch/<slug>/mode` | just the mode (what the routers poll) |
| `POST /budget/backup` | run the off-box backup |

the full original api reference, including the legacy budget math and
shadow mode, is in [docs/history.md](docs/history.md).

## run it

prerequisites: python 3, standard library only — the thing that guards
deployments should not itself need a dependency tree and a prayer.

```sh
python3 service/app.py                          # api on 127.0.0.1:8008
python3 -m unittest discover -s tests -v        # tests
driver/deploy.py <project> --channel preview \
  --what "what ships, concretely" \
  --why-prod "why production now" \
  --verified "what was actually checked" --dry-run
```

configuration is by environment: `BUDGET_TOKEN` (bearer; unset fails
closed), `BUDGET_PORT` (8008), `BUDGET_DB`, `BUDGET_UNLIMITED`
(default on; `0` restores the legacy budget math), `BUDGET_SHADOW`,
plus ingest and backup settings documented in `docs/`. secrets live
in the server's `.env` (mode 600), never in git.

this service deploys itself through its own driver, from its own
manifest in `registry.json`. the budget service budgets itself.

## glossary

| term | meaning |
|---|---|
| casuconsulto | the org that owns these projects (and its domain) |
| canonical | the public production hostname/address |
| prod | production, the live public deployment |
