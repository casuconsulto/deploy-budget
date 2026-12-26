# deployment driver

`driver/deploy.py` is the only sanctioned deploy path —
preview and service (oz, dec 11 2026 ~23:25 cst): chats,
crons, and agents alike route through it, every deployment
is a ledger request with a reason and a driver-minted
deploy token. the vercel prod channel is retired (oz,
dec 18 2026, "we aren't using vercel anymore"): the driver
contains no vercel deploy path, `--channel prod`
hard-refuses (exit 6) naming the box channel, and a bare
deploy defaults to preview — service when the manifest is
service-only — never to vercel. canonical surfaces ship
through preview/service plus `driver/ingest.py` bundles.
stdlib python, no dependencies.

## manifest-only: no per-project deployment scripts

oz, dec 11 2026 ~23:54 cst: "no per project deployment
scripts, just deployment manifests" and "deploy.sh should be
retired, archive it somewhere and enforce the new deployment
modality."

- registry entries are declarative deployment manifests
  (`manifest_version: 1` in `registry.json` `_meta`). they say
  what to stage/sync, where it goes, which unit and caddy
  handles it needs, and how to verify it. they never say how
  to execute; the driver is the only executor.
- enforcement is in the driver, not in convention:
  `validate_manifest()` refuses, with exit 6 naming the field,
  any `*_script` key with a non-null value at any depth, any
  shell-string build command, unknown channels, unknown
  preview modes, unknown schema keys, and a legacy
  `preview_mode: "shim"` without a `preview_service` spec.
  there is no script execution path left in the driver.
- build steps are argv lists: `"build": [["python3",
  "build.py"]]`. a build command may be a project's own build
  tool; it is named as argv in the manifest, never a shell
  string and never a deployment script.
- the budget service's own `deploy.sh` is retired to
  `archive/deploy.sh.retired-2026-12-11` (not executable, do
  not run). it deploys through the driver service channel
  from its registry manifest like everything else.
- scripts still sitting in other project repos
  (`deploy-hub.sh`, `deploy-daily.sh`, `tools/deploy-preview.sh`)
  are no longer callees. their facts were extracted into
  manifests dec 11 2026; archiving the files themselves is
  those repos' chats' work, flagged by the parent.

## manifest schema (manifest_version 1)

top-level entry fields; anything else is refused:

| field | meaning |
|---|---|
| `manifest_version` | optional per entry; must be 1 when present |
| `label` | token label (root subdomain; `budget` for deploy-budget) |
| `channels` | non-empty subset of `dev`, `preview`, `service` (legacy `prod` still validates so residue entries load, but executing it hard-refuses); a channel outside it is refused; absent = legacy, bare deploy resolves preview/service from source/spec |
| `vercel_project`, `source_dir`, `vercel_link_dir` | legacy identity/source/linkage (never staged or deployed to) |
| `build` | argv-list build steps run in `source_dir` |
| `deploy_set` | items staged for generic preview |
| `preview_set` | full surface for preview when `deploy_set` is a legacy toggle shell |
| `root_directory` | legacy vercel rootDirectory; validated, no longer staged under |
| `forbidden_items` | items whose presence in source aborts before deploy (daily `index.html`) |
| `verify_urls`, `verify_checks` | service verification (below) |
| `canonical_host` | canonical host (dns-gate evidence, switch identity) |
| `preview_label`, `preview_host`, `preview_mode` | preview identity; mode `generic`, `service`, `manual`, or legacy `shim` (spec required) |
| `preview_verify_urls`, `preview_verify_checks` | preview verification |
| `preview_service` | preview service spec (below) |
| `dev_host`, `dev_mode`, `dev_verify_urls`, `dev_verify_checks`, `dev_service` | dev environment mirrors of the preview fields (casu stage1 dec 19 2026); host default `<label>.dev.casuconsulto.click`, remote default `/srv/dev/<label>` |
| `service` | service channel spec (below) |
| `notes` | human notes; never executed |

`preview_service` spec: `ssh_host`, `ssh_key`, `ssh_options`
(argv fragments), `remote_dir`, `dist_subdir` (default
`dist`), `build`, `stage_mode` (`items`, `source`, or
`deploy_set`), `stage_items`, `stage_excludes` (basename
patterns, rsync-style), `server_file`, `server_dst`, `unit`,
`caddy`, `verify_urls`, `verify_checks`, `env_files`,
`env_header` (casu stage5 dec 19 2026: preview/dev services
that need secrets — panel auth — get the same env assembly
as the service channel: pending files scp'd beside
`<remote_dir>/.env`, payload reads/overwrites/removes them,
mode 600, values never printed; unit `environment_file`
points at it. dev mirrors preview fields).

`service` spec: `ssh_host`, `ssh_key`, `ssh_options`,
`remote_dir` (absolute), `mkdirs`, `build`, `sync_sets`
(`{src, dst, delete, excludes, sudo}`; `src` is a path or list of
paths relative to `source_dir`, trailing slash = contents;
`dst` relative = under `remote_dir`, absolute = a canonical
surface outside it — canonical-statics dirs, shim templates;
`sudo: true` rsyncs/mkdirs via sudo for caddy-owned dirs.
dec 18 2026: those routes were hand-copied around the driver
(dashboard pet.js, hub `_hub-shell.html`); manifest sync sets
are now the only path, and every vercel-shim tenant
(dashboard/themes/hub/daily/music/rng) + both canonical-statics
trees (dashboard, hub) has a service route),
`env_files` (`{local, env_var, required,
generate_if_absent}`), `env_from_remote`
(`{remote_env_file, vars: {target: source}, required}` — vars
copied from another service's `.env` on the box during assembly;
values never leave the box or print; a missing required var
fails the deploy before `.env` is written), `env_header`,
`remote_steps` (argv lists run in `remote_dir` after sync,
before unit restart — venv create + pip install shape), `cron`
(`{marker, match, line}` — idempotent crontab replace by
marker; `match` also drops legacy unmarked lines), `unit` or
`unit_file`,
`caddy`, `health_urls`, `health_checks`, `verify_urls`,
`verify_checks`, `token_verify_base`, `token_path`.

`unit` spec: `name`, `description`, `user`,
`working_directory`, `exec_start` (argv list), `restart`,
`restart_sec`, `environment`, `environment_file`, `after`,
`wanted_by`, `install`, `enable`, `restart_service`, `sudo`,
`memory_max_mb` / `memory_high_mb` / `memory_swap_max_mb`
(positive ints, rendered as systemd
`MemoryMax=`/`MemoryHigh=`/`MemorySwapMax=` — the one-box
ledger caps; high must not exceed max. high is the steady
resident target, max the spike wall, swap-max bounds footprint
growth).
`install: false` is a restart-only unit (player preview).

`socket` spec (one-box K tenants, wave4): `name` (must match
the service unit name), `description`, `listen`
(`ListenStream` value), `wanted_by` (default `sockets.target`),
`install`, `enable`, `sudo`. rendered to
`/etc/systemd/system/<name>.socket`, enabled and restarted on
deploy; any running `<name>.service` instance is stopped first
(old code / manual start without passed fds), and the next
connection — health/token verify included — re-activates it.
the service unit for a socket tenant carries `enable: false`,
`restart_service: false`, and the process idle-exits itself.

`caddy` spec: `site` + `handles` (`{path, upstream,
comment}`, inserted directly under the site anchor, ahead of
any fallback) and/or `snippets` (`{marker, anchor, position,
text}`, marker-checked), `path` (default
`/etc/caddy/Caddyfile`), `validate`/`reload` argv
(`{caddy_path}` substitutes), `sudo`, `validate_sudo`,
`reload_sudo`. edits are backup-first; a failed validate
restores the backup and fails the deploy.

verify checks are `{url, expect_status, contains, auth}`:
status must match (redirects are not followed for 3xx
expectations), every `contains` substring must appear in the
body, `auth: true` sends the budget bearer token. plain
`verify_urls` are 200 checks.

## deploy tokens: success means observed live

every deployment mints a unique token, `<label>-<128-bit
base32>`, recorded in the ledger at request time and injected
as `/.deploy-token` (plain text: token, project, channel,
commit, minted_at). after deploying, the driver fetches the
token back cache-busted —
`https://<label>.preview.casuconsulto.click/.deploy-token`
(preview), or `<token_verify_base>/.deploy-token` (service;
for deploy-budget that is
`https://api.casuconsulto.click/budget/.deploy-token`, served
publicly by the service itself from
`<remote_dir>/.deploy-token`) — and compares. **a deployment
is successful only when its minted token is observed live.**
mismatch or absence: outcome `unverified`, exit 7, however
green the deploy looked. the token is a public
proof-of-deployment nonce, not a credential; it grants
nothing, so the ledger stores it in full. bypass entries have
no token; that absence is exactly how a non-driver deployment
stays distinguishable. ingest bundles carry the same contract
(docs/ingest.md).

## usage

    driver/deploy.py <project> [--channel preview|service] \
      --what "what ships, concretely (feature/commit)" \
      --why-prod "why production now; why not batch/preview" \
      --verified "what was actually checked before asking" \
      [--requester <chat-or-cron-name>] \
      [--dry-run] [--emergency --justification "oz's words"] \
      [--shadow | --gate] [--no-deploy]

the leading word `deploy` is accepted and ignored. stdout is
one json object; human notes and command output go to stderr.
the three reason fields are mandatory for every channel.
borrow flags are prod-only and all-or-nothing, because the
justification is oz's, verbatim, and the driver never invents
one or self-confirms.

## channels

**prod** (retired, dec 18 2026): was the budgeted vercel
cli deploy. the executor is deleted, not deprecated:
`--channel prod`, `--borrow-from`/`--confirmed`, `--hotfix`,
and `--environment production` (without `--channel
service`) all hard-refuse exit 6 naming the box channel,
before any request is created. a bare deploy resolves
preview first, service when service-only, and refuses
naming the missing manifest pieces when neither box path
exists (manual/no-source entries). registry disarm was
dns-gated per canonical host (dig @1.1.1.1 from the box,
dec 18 2026): 33 hosts cname/a to cloud.casuconsulto.click
(172.86.85.253), euthymia/sigsegv canonical reserved with
no dns record — all 35 got explicit preview (+service)
channels. baph and retention-pond-page remain legacy
prod-armed in the manifest only: canonical is
`*.vercel.app`, no source dir, no box path; the driver
refuses prod for them too, so the residue is inert until
someone fills in a source or drops the entries.

**preview** (unbudgeted): generic mode stages the deploy set
(source-copy fallback) + token and rsyncs `--delete` to
`/srv/preview/<label>/dist/` on cloudzy. service mode
(trackist/tunes/docs) executes the `preview_service` spec:
build argv, stage `stage_items` or whole source minus
`stage_excludes`, token injected into dist, rsync dist +
`server_file`, unit rendered/installed/enabled/restarted,
caddy snippets applied, verify urls/checks run. manual mode
refuses clearly. label = root subdomain (tunes, glitch,
barback, hub for the apex).

**dev** (unbudgeted, environment dev, casu stage1 dec 19
2026): explicit `--channel dev` only, never the bare default
(preview-first stands). mirrors preview generic/service
execution from `dev_mode`/`dev_service`, host
`<label>.dev.casuconsulto.click` (`dev_host` override),
token verified at the dev host like preview. dev is never
canonical-facing, so the switch target check is skipped
(switch modes are prod/preview only). ledger channel/env
`dev`, approved unbudgeted. casu deploy gates sit in front:
dev unlimited with nag flags, preview oz-approved promotion,
prod strict block (casu kb deploy/environments). dns:
`*.preview` wildcard exists, `*.dev` owed at porkbun — until
it lands, dev token/health proof is box-local and the driver
reports public token unverified (exit 7), never faked.

**service** (unbudgeted, environment production): executes
the `service` spec on its box — sync sets rsynced (box data
such as the ledger db is never in a sync set, so redeploys
cannot overwrite it), `.env` assembled on the box from
pending secret files (scp'd beside the target, read,
overwritten, removed; `.env` mode 600; values never printed;
`generate_if_absent` mints a local secret file mode 600 when
missing), unit installed/enabled/restarted (rendered from
the unit spec or copied from the synced `unit_file`), caddy
handles inserted idempotently, token written to
`remote_dir/.deploy-token`, health urls/checks run. the
remote half is one generic driver payload fed over ssh stdin
with a json config carrying no secrets — driver code, not a
per-project script.

deploying deploy-budget itself:

    driver/deploy.py deploy-budget --channel service \
      --what "..." --why-prod "..." --verified "..."

bootstrap honesty: the first such deploy hits the old live
api, which rejects `channel=service`. the driver labels it
`bootstrap` in the result and warnings, logs the request in
the pending log, deploys from the manifest, then retries
ledger request creation exactly once against the new api and
records the outcome, removing the pending entry. if the
retry still fails, the request stays pending for later sync
and the result says so. any other api rejection still exits
6. nothing about the bootstrap is silent or relabeled as a
normal approved request.

## modes: shadow first

shadow is the default (`DEPLOY_BUDGET_MODE=shadow`, or
`--shadow`): the driver creates the request, reports the gate
decision, and **does not block** — `needs_borrow` and
`hard_gated` deploy anyway with a loud warning, recorded in
the outcome note. api unreachable in shadow also deploys,
logging the request locally (below). gate mode
(`DEPLOY_BUDGET_MODE=gate` or `--gate`) blocks:

| exit | meaning |
|---|---|
| 0 | deployed (or `--dry-run` / `--no-deploy` completed) |
| 2 | `needs_borrow`: out of allotment; json names the proposed donor |
| 3 | `hard_gated`: rolling vercel count at 100; json carries next-slot-free |
| 4 | api unreachable (or no decision): fail closed, unless `--emergency` |
| 5 | deploy failed; failure recorded as the outcome |
| 6 | usage error: missing reasons, unknown project, invalid manifest (script key, shell-string build, unknown channel/mode), partial borrow flags |
| 7 | deployed but token not observed live: outcome `unverified`, not successful |

a deploy whose verify urls/checks don't all pass records
`verified_live: false` — liveness is a separate fact. the
token is the success criterion: not observed live means exit
7 and status `unverified`, full stop.

`--dry-run` creates no request and deploys nothing:
preview/service report approved/unbudgeted with the manifest
facts (bare dry-run shows the resolved default channel). `--no-deploy` records the request and a
`requested-only` outcome without executing anything.

## api unreachable, emergencies, pending sync

when the api can't be reached and the deploy proceeds anyway
— shadow mode, gate mode with `--emergency` +
justification, or the service bootstrap above — the request
is appended to `~/.local/state/deploy-budget/pending.jsonl`
before deploying and its outcome written back after. at the
start of every later non-dry-run invocation the driver syncs
pending entries as emergency requests (plus outcome) and
removes the synced ones. entries that still can't reach the
api stay put.

## new projects start here

    driver/new-project.py <label> [--canonical <host>] \
        [--slug <slug>] [--source-dir <dir>] [--dry-run]

manifest entry (manifest_version 1, channels ["preview"],
no vercel_project — born box-shaped),
`/srv/preview/<label>/dist/` on cloudzy, caddy vhost block
for `<label>.preview.casuconsulto.click`, printed next steps.
fill in `source_dir`/`deploy_set` in the manifest; there is
no deploy script to write, ever.

## configuration

| env | default | meaning |
|---|---|---|
| `DEPLOY_BUDGET_MODE` | `shadow` | `shadow` or `gate` |
| `BUDGET_API_URL` | `https://api.casuconsulto.click/budget` | api base |
| `BUDGET_TOKEN` | — | bearer token |
| `DEPLOY_BUDGET_TOKEN_FILE` | `~/.config/deploy-budget/token` | token file |
| `DEPLOY_BUDGET_REGISTRY` | repo-root `registry.json` | manifest registry |
| `DEPLOY_BUDGET_PENDING_FILE` | `~/.local/state/deploy-budget/pending.jsonl` | local emergency/bootstrap log |
| `DEPLOY_BUDGET_REQUESTER` | `tacitus` | default `--requester` |
| `BUDGET_API_TIMEOUT` | `10` | api timeout, seconds |
| `DEPLOY_BUDGET_PREVIEW_TARGET` | — | local mirror instead of ssh: generic = dist dir, service = remote_dir |
| `DEPLOY_BUDGET_SERVICE_TARGET` | — | local mirror of service remote_dir (tests) |

## registry

`registry.json` maps slug → manifest (59 entries at the
dec 18 2026 disarm). deploy sets exclude `.git`, `.vercel`
(never staged), `.env*`, `node_modules`, `__pycache__`,
`tests`, `*.log`, `.passcode-hash`. retention-pond-page
and baph have no source dir on disk and carry nulls rather
than inventions; preview manual, bare/prod deploys refuse
naming the missing box path. wiki/docs share the docs-site
repo; wiki's `site.json` mode flip is not in its manifest
yet — named here rather than smuggled into a script.

seeded deploy sets are a starting point, not gospel: before
gate mode, each project's set deserves one reviewed deploy
through the driver (that's what shadow mode is for), because
a set missing a directory deploys a site missing routes.

## shadow-mode operating notes

- run everything through the driver now, even though it
  doesn't block: the ledger matching vercel's count for three
  consecutive days is the exit criterion for gate mode.
  bypasses reconcile as unaccounted — the visible to-do list.
- `needs_borrow` / `hard_gated` warnings in shadow are the
  rehearsal for gate mode; report borrow frequency, revisit
  the allotment formula on evidence.
- flipping to gate is one env var plus the standing rule;
  do it on oz's word, after the shadow exit criterion.

## tests

    python3 -m unittest discover -s tests -v

fake api stub (serves `/.deploy-token` like a live surface,
can reject `channel=service` once for the bootstrap test),
driver run as a subprocess. manifest validation rejections,
forbidden_items, build argv, preview generic/service local
mirrors, service channel local mirror (env assembly, caddy
handles, token, health checks, secrets never printed),
bootstrap retry, exit codes, token mint/inject/verify,
dry-run purity, retired prod/borrow/hotfix hard-refusals,
bare default channel resolution, emergency log + sync,
real-registry manifest validation + disarm assertions.

## switch target autodetect (oz dec 13 2026)

before deploying, the driver checks the budget switch mode for the
project (preview sibling slugs like `ransom-preview` map to the
canonical slug `ransom`) and compares it with the environment the
deploy actually lands on (`--channel preview` or a `-preview`
service instance = preview; otherwise prod env). canonical switched
to preview + canonical-env deploy (or vice versa) is a wrong-target
deploy: interactive runs are offered the correct target and can
redirect; non-interactive/agent runs refuse with exit 6 naming the
correct target. canonical switched to prod env suggests the service
channel when the manifest has a service spec, else no driver
channel (ingest bundle ships canonical) — never the retired vercel
prod channel. `--force-target` overrides; `--emergency` and
`--dry-run` proceed with a loud warning. switch api unreachable =
fail-open with a warning, never a blocked deploy. result json
carries `switch_check`. ransom is the motivating case: preview-only
deploys, prod batched on oz's word, switch flipped to preview.
