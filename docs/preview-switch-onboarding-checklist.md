# preview-switch onboarding checklist

from wordspace phase 1 (oz approved dec 12 2026 ~20:47 cst;
decisions to oz as single questions, reversible work done and
reported, canonical-changing steps wait for his yes).
recipe source: docs/toggle.md onboarding + rng registry entry
(first project). audit: docs/preview-switch-audit-2026-12-12.md.

## per project (generic-preview static class)

1. baseline hashes: canonical `/`, preview `/`, source
   `index.html` sha256. canonical should equal source; if not,
   stop — bundle must ship what prod actually serves.
   - wordspace: canonical == source (600c95ba...), ok.
   - SURPRISE: preview origin was a placeholder page
     ("wordspace preview — nothing deployed yet"), 200 but not
     the app. audit's "preview origins are real" was wrong for
     wordspace; check title/hash, not just status, every time.
2. ship prod bundle:
   `driver/ingest.py ship --dir <source> --project <slug>
   --kind assets --exclude '.vercel/*' --requester ...
   --what ... --why-now ... --tests-suite ... --tests-passed N
   --tests-failed 0 --verify-url
   https://api.casuconsulto.click/ingest/<slug>/active/index.html
   --verify-contains "<title substring>"`
   token_verified must be true.
3. add slug to `service/ssr-projects.json`
   (canonical_host, preview_origin, prod_bundle=<slug>), deploy
   service: `driver/deploy.py deploy-budget --channel service
   --what ... --why-prod ... --verified ...` (all three reason
   fields required even for preview/service channels).
4. if preview origin is placeholder/stale: real preview deploy
   `driver/deploy.py <slug> --channel preview ...`, token
   verified at preview host.
5. verify router both modes WITHOUT flipping:
   `api.casuconsulto.click/ssr/<slug>/` -> x-served-from prod,
   hash == canonical baseline;
   `.../?env=preview` -> x-served-from preview, badge injected
   (hash differs from preview origin by badge), noindex
   stripped; `switch.py status <slug>` = prod/default.
6. prepare shell (reversible, no deploy): `vercel.json` in
   source with rewrites `/` and `/:path(.*)` ->
   `https://api.casuconsulto.click/ssr/<slug>/...`
   (api-backed projects: exclude api/function routes, rng
   pattern `/:path((?!api/|s/).*)`). no google fonts in shell.
7. STOP — decision point for oz: prod shell deploy.
   registry change at deploy time: deploy_set becomes shell
   only (`["vercel.json"]` for pure static; rng keeps
   README/api/scripts), preview_set = old deploy_set +
   vercel.json, notes field records toggle-shell status.
   do not edit registry before oz's yes (it changes what any
   prod deploy ships).
8. after oz yes: registry edit + `driver/deploy.py <slug>
   --channel prod ...` (budgeted), token verify, canonical
   hash == baseline, x-served-from prod.
9. proof flip: `switch.py flip <slug> preview --reason ...`,
   canonical x-served-from preview + badge, flip back prod,
   verify. rollback options: flip prod (content), or redeploy
   pre-shell registry/vercel.json from git history (shell).

## wordspace state dec 12 ~20:55 cst

steps 1-6 done and verified; canonical untouched (hash
unchanged, no x-served-from). awaiting oz yes on step 7-9.
uncommitted: this checklist, audit doc, ssr-projects.json
wordspace entry (already deployed to service), wordspace
vercel.json in vercel-apps (not a git repo? check before
assuming). commit after oz decision per repo conventions.
