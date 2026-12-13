# preview-switch phase 2 prep — tunes (player) + docs

**superseded dec 13 2026 ~02:17 cst:** oz corrected the
record — middleware was never banned; ssr was built partly
to enable it. phase 2 mechanism is vercel middleware (prod
pass-through, preview detours to ssr router), not
prod_origin. prep state: public mode endpoint + fallback
redirect in budget service (tests green), tunes/docs in
ssr-projects.json, middleware.js written in player +
docs-site source (not in deploy sets; shipping = oz yes),
logic verified under node mocks. the prod_origin design
below is retained as the rejected alternative.

oz approved prep dec 13 2026 02:08 cst, same arrangement as
wordspace phase 1: reversible work done + reported, canonical-
changing steps wait for his yes. finding: **neither project
fits the wordspace recipe.** both render pages through vercel
functions, so there is no static prod surface to ship as an
ingest bundle, and the router's prod mode only serves bundles
(`service/app.py _serve_prod_bundle`; no `prod_origin`).

## verified state dec 13 ~02:10 cst

- tunes canonical `/` 200, title la.playa, 597,725 bytes,
  sha256 0465d64a...; `tunes.preview.casuconsulto.click/`
  byte-identical (real preview origin, shim service
  preview-player, /srv/preview/player). registry slug
  `player`, preview_mode service, deploy_set = whole app
  (api, assets, data jsons, sw.js, vercel.json...).
  pages render via `api/player/router?route=ssr` rewrites
  (index/files/artists/albums/data.json/artist/album/track/
  listen); api routes under /api/player/*.
- docs canonical `/` 200, title "docs.casuconsulto.click —
  the operators manual"; `docs.preview.casuconsulto.click/`
  404 (10 bytes) but `/docs/` 200 same title, and
  `/docs/projects/deployment-budget/` 200 — preview origin
  carries a `/docs` path prefix (shim preview-docs, port
  8011, --prefix /docs). registry slug `docs`,
  preview_mode service. pages render via `api/router.js`
  with content/** included; assets/ static.
- router preview fetch joins preview_origin + path, so
  `preview_origin: https://docs.preview.casuconsulto.click/docs`
  works without code change for docs.

## why bundle-prod breaks these two

prod mode serving a static bundle would freeze tunes'
data.json/track pages and docs' rendered content at bundle-
ship time, and lose function behavior (og injection, auth-
aware now-playing, content rendering). trackist could bundle
because its shell is static html; these are not.

## proposed design: prod_origin mode

1. router: ssr-projects entry gains optional `prod_origin`;
   when present, prod mode (and preview fail-open) fetches
   prod_origin + path like preview mode does, badge only in
   preview. tests in deploy-budget suite.
2. loop avoidance: shell rewrites must fire only on the
   canonical host. vercel rewrites support `has: [{type:
   host, value: tunes.casuconsulto.click}]`. prod_origin is
   a second domain on the same vercel project
   (e.g. tunes-prod.casuconsulto.click, docs-prod...) where
   the shell rewrite does not fire and the app serves
   normally. needs: porkbun A/CNAME records (tacitus's job)
   + domain added to each vercel project.
3. shell vercel.json per project: keep every existing api
   rewrite/header; add host-conditioned catch-all page
   rewrite to api.casuconsulto.click/ssr/<slug>/... AFTER
   api rewrites, excluding api/assets/sw.js/data paths that
   must stay same-origin vercel. exact exclusion list is
   per-project work at build time, verified route by route.
   do NOT edit live vercel.json during prep: it is in both
   deploy_sets, and player's morning tunes-add-rebuild cron
   redeploys prod daily — an unapproved shell edit would
   ship itself at 07:27.
4. registry at shell-deploy time: deploy_set stays the full
   app (functions + static still deploy to vercel; only
   canonical page traffic detours), notes record toggle
   status. preview_set = deploy_set. morning cron keeps
   working unchanged.
5. verify like wordspace: baseline hashes, router both
   modes via ?env before shell, shell deploy (oz yes),
   canonical hash/title unchanged, proof-flip + back.
   tunes extra checks: data.json fresh, track page og,
   now-playing auth, sw.js no-cache header, /remote/.
   docs extra: a content page, ?format=txt, assets css.

## decision for oz

approve building prod_origin router mode + the two prod
domains, then prep both to the shell-deploy decision point?
alternatives: docs-only first (smaller surface), or park
phase 2 and do static batch (phase 3) first.
