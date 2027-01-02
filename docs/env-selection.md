# environment selection — per-visitor, no switch

oz, 2027-01-01: no switch-flip notion. one property;
dev/preview/prod are channels of it, inherent from birth.
environment selection is per-visitor: `?env=dev|preview|prod`
drops the visitor into that environment, a cookie
(`casu-env-<label>`, 30d) stores it until `?env=clear`,
default prod. each environment is a lazy-loaded tenant
serving its channel's content (`/srv/<env>/<label>/dist`).
dev/preview html carries a pill fixed at viewport
bottom-right (oz 2027-01-01 21:06 cst: yellow, shiny, white
text, stood out, out of the way; ◆ shape + environment label,
never color alone) naming environment + build (deploy token
prefix + commit); the pill carries the exit — tap clears the
cookie back to prod. promotion is deploying the same property
channel=prod; when stays oz's call.

proof: corebump (2027-01-01). `service/env-router.js`
(node, no deps; tests `tests/env-router.test.js`) runs as
`env-router-corebump` on ec2 :8021 fronting
corebump.dev.casuconsulto.click. verified live: default =
prod channel honest empty ("nothing promoted yet"),
`?env=dev` serves bundle + pill `dev · corebump-2gpqmc
b4e1c75 · tap for prod`, cookie sticks across requests,
`?env=preview` serves preview channel + pill, `?env=clear`
and after = prod default. canonical
corebump.casuconsulto.click has no dns record — creating
it is the promotion call, not done here.

## switch layer audit (removal path, not ripped estate-wide)

existing apparatus (dec 13): query > cookie > switch in
`service/toggle.js` + budget api `env_switches` table,
`driver/switch.py` flip cli, dashboard switch module,
ssr router serving prod bundle vs preview origin by switch,
`?env=dev` aliased to preview, pill "(under development)"
preview-only. defects against the ruling:

- switch is global state deciding for every visitor;
  ruling makes selection per-visitor only.
- dev is not a real channel there — alias of preview.
- driver wrong-target guard refuses channel deploys that
  disagree with switch (observed live: corebump preview
  deploy refused, switch=prod, needed --force-target).
- preview-host 404s corebump preview despite staged dist
  (allowlist-shaped); env-router serves channel roots
  directly.

migration shape, per property, no estate-wide rip:
1. property gets env-router tenant (or ssr router taught
   real dev channel + query > cookie > prod-default,
   switch read removed).
2. canonical caddy points at tenant; channel hosts keep
   working as direct channel addresses.
3. switch row for the property retired; flip cli refuses
   migrated slugs; ledger history stays.
4. driver wrong-target guard drops switch input, keeps
   channel/host sanity.
5. dashboard switch module becomes env links
   (?env=dev|preview|prod|clear), no flip control.
until a property migrates, its switch keeps working —
two shapes coexist, named per property in registry notes.

## prod record at onboarding (oz 2027-01-01)

per-property prod record at onboarding, placeholder until
promotion — chosen over a top-level wildcard. onboarding
(`driver/new-project.py [--kind <kind>]`): web frontend
component (frontend/service/shell) gets prod subdomain dns
record immediately (casu dns ensure-host, conflict named and
aborts before registry write) + caddy canonical/dev/preview
blocks to the generic env-router tenant (`*` label, host
derived, :8036) + /srv/prod/<label>/dist placeholder tenant
serving honest not-promoted (x-placeholder: not-promoted).
dev/preview no records (wildcards). non-web (cli/library/
backend/worker/bot) no record. record creation is not
promotion: prod channel empty until oz calls channel=prod.
doctor: web missing prod host/record = onboarding debt.
corebump first instance: canonical record + tenant live
2027-01-01, default placeholder, ?env=dev pill+exit.

## arbitrary commit lazy serving (oz 2027-01-01 18:49 cst)

one dist per channel on disk; git history is the archive.
`?commit=<sha|branch>` reconstructs that commit on first
request and serves it from a tenant cache
(`/srv/commit-cache/<label>/<sha>/dist`); a cookie
(`casu-commit-<label>`) keeps the visitor on the ref,
branches re-resolve (60s memo) so they track new commits.
the pill names the commit (`commit <sha7>` or
`branch@<sha7>`) and its tap (`?commit=clear&env=clear`)
exits to the default channel. no commit param/cookie =
channel serving exactly as before, prod default unchanged.

only properties allowlisted in
`/srv/env-router/commit-serving.json` (operator-written:
repo, build argv, output file or dist dir, cache caps) can
be commit-served — corebump first. refs are validated
(sha or tight branch charset) and reach git only as argv
behind `refs/heads/`/`^{commit}`; build runs execFile argv
from config only, scrubbed env, prlimit cpu/file-size caps,
hard timeout, extracted-tree cwd. cache LRU-evicted by
entry count (20) and bytes (512mb) per property; concurrent
builds of one sha dedupe, max two builds at once.
