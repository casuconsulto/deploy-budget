# durable backup + restore runbook

oz, dec 12 2026: cloud boxes aren't guaranteed permanent, so
the deployment system's state lives outside them too. dual
destination — s3 and cloudflare r2, same layout, either one
sufficient to restore ("can we have both", oz same day).

## what backs up, where, how often

hourly (`budget-backup.timer` on ec2 → `POST /budget/backup`),
plus on demand (`driver/backup.py run`). each run writes to
every configured destination:

- **ledger sqlite** — consistent snapshot (sqlite backup api),
  `deploy-backup/v1/ledger/<ts>.db` + `latest.json` pointer.
  carries deployment history, deploy tokens, env switches,
  ingest bundle/activation records.
- **bundle objects** — content-addressed files, incremental:
  only objects the destination doesn't already have upload.
  `deploy-backup/v1/objects/<aa>/<sha256>`, never deleted.
- **activation pointers** — `pointers/<project>.json`, current.
- **config snapshots** — `config/ssr-projects.json`,
  `config/registry.json`, `config/switches.json` (export).
- **run manifest** — `manifests/<ts>.json` + `latest.json`:
  hashes, counts, pointers, switches, source host. uploads are
  head-verified against hash metadata before the run counts.

retention (s3 lifecycle): ledger snapshots + manifests expire
after 35 days; noncurrent versions after 35 days; bucket
versioning on, public access blocked, aes256 default
encryption. objects are the bundles — they stay.

destinations:

- **s3**: bucket `casuconsulto-deploy-backup-016650686221`,
  us-east-1, live dec 12 2026. cost at our size (single-digit
  mb, hourly small snapshots): pennies a month.
- **r2**: live dec 13 2026 ~04:23 cst. oz minted the token
  (bucket `casuconsulto-deploy-backup`, object read/write;
  s3 key pair used, cf api token not needed), four files in
  `~/.config/deploy-budget/` (`backup-r2-bucket`,
  `backup-r2-endpoint`, `backup-r2-access-key-id`,
  `backup-r2-secret-access-key`), service redeployed through
  the driver token-verified, first backup landed both
  destinations ok. free tier covers our size entirely.

credentials: env files only (`~/.config/deploy-budget/backup-*`
on the vm, assembled into the box `.env` mode 600 by the
driver). never git, never logs. the aws credential in use is
iam user `tacitus` — it cannot create iam users/policies
(verified: access denied), so a bucket-scoped credential could
not be minted from here; oz creating a scoped key in the aws
console and swapping the two `backup-s3-*` files is the
tightening step, no code change needed.

## visibility

- `GET /budget` carries `backup`: per-destination ok/bucket/
  last_success_at/stale. stale = no success in > 2h.
- `GET /budget/backup` same, alone. `driver/backup.py status`.
- every run is a ledger entry, channel `backup`, failures
  included. a destination failing never blocks the other and
  never hides.

## restore drill (run it, don't trust it)

```
driver/backup.py drill --dest s3
driver/backup.py drill --dest r2   # once r2 is lit
```

pulls latest from that destination only into a scratch dir,
verifies manifest/ledger/object hashes, boots the real service
against restored data on a scratch port, checks ledger counts
against the manifest, active bundles serve, switch state
correct. exit 0 only if all of it holds. drill after any
backup-format change and periodically otherwise — a backup
that hasn't restored is a rumor.

## restore for real (ec2 replaced)

1. new box: ubuntu, caddy, python3. dns: `api.casuconsulto.click`
   a/cname to the new box (porkbun is tacitus's job).
2. clone deploy-budget, restore data:
   `driver/backup.py drill --dest s3 --target ~/deploy-budget`
   (drill = restore + verify; target layout is
   `data/budget.db`, `data/ingest/`, `config/`).
   move `config/ssr-projects.json` to `service/`,
   `config/registry.json` to repo root if the clone is stale.
3. recreate `~/.config/deploy-budget/` credential files on the
   vm (budget token, backup keys) — these are
   the one thing backup deliberately does not contain.
4. deploy through the driver service channel
   (`driver/deploy.py deploy-budget --channel service ...`):
   syncs service, assembles `.env`, installs unit + caddy
   handles, token-verifies. enable the timer once:
   `sudo cp budget-backup.{service,timer} /etc/systemd/system/
   && sudo systemctl daemon-reload
   && sudo systemctl enable --now budget-backup.timer`
   (driver installs one unit; the timer pair rides the sync
   set and this enable step is manual until the driver learns
   extra units).
5. verify: `/budget/health`, `/ingest/health`, `/ssr/rng/`,
   `/ssr/trackist/`, canonical rng + trackist headers
   (`x-served-from`), `driver/backup.py run` succeeds and
   status goes fresh. canonicals are box-direct since the dec 16
   2026 vercel exit (casu kb vercel-exit); no vercel shell rewrites
   remain in the restore path.

## preview side (cloudzy): reproducible by design

preview dists are not backed up; they are rebuildable, which
is the durability strategy there. rebuild sequence:

1. new box, caddy installed. dns: `*.preview` + `preview` +
   `cloud` records to the new box (porkbun).
2. clone casuconsulto/preview-host: `deploy.sh` installs
   preview-host.service; `Caddyfile.cloudzy` in that repo is
   the live caddy config snapshot (checked: no secrets) —
   install to `/etc/caddy/Caddyfile`, validate, reload.
3. recreate `/srv/preview/<label>/dist/` dirs
   (`driver/new-project.py <label>` per project, or mkdirs —
   placeholder serves until first deploy).
4. redeploy previews that matter through the driver
   (`--channel preview`); shim projects (trackist/tunes/docs)
   via their own deploy-preview paths. canonical sites are
   unaffected throughout: prod bundles serve from ec2, and
   preview-mode flips fail open to prod while cloudzy is down.

## gaps, honestly

- hourly snapshots, not continuous replication: worst case
  loses < 1h of ledger/switch changes. bundles only exist
  after ingest, so a bundle shipped and activated inside the
  lost hour would need reshipping from its repo (provenance
  says from what). litestream-style replication is the upgrade
  if that hour ever matters.
- backup credentials are the general tacitus iam user until oz
  mints a bucket-scoped key (see above).
