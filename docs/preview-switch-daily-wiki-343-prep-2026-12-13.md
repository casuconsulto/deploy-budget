# preview-switch: daily / wiki / ozmos-343 — audit + prep, dec 13 2026

oz dec 13 2026: "fix all of these things everywhere".
audited live ~16:13 cst. headline: **none of the three can
be fixed end-to-end safely today** — each has a different
hard blocker, and shipping the mechanism anyway would either
detour `?env=preview` to a placeholder/wrong app or reship
canonical content that no source tree matches. no deploys, no
switch flips, no registry/ssr-projects edits were made.
canonicals verified unchanged after prep (hashes below).
all three switches: default prod (no record), so nothing
false is claimed today; `?env=` is simply ignored on all
three canonicals (byte-identical body, no x-served-from /
x-env-source, no badge — verified).

reversible prep done: daily middleware.js prepared in source
(not in deploy_set), docs-site middleware made host-aware
(docs behavior identical, tests green; wiki deploy_set does
not include it yet).

## daily — mechanism: middleware. blocker: no real preview

- source `vercel-apps/daily`, function-rendered: vercel.json
  rewrites `/`, `/cad-pems(/)` to `api/router.js`; statics
  (assets/, toys/, data.json, lifelog.json,
  index-static.html) serve as files. canonical
  sha256[:12] `1d2b0b137774`, title "daily · cad / pems +
  lifelog · oz", no deploy token (manual deploy).
- canonical == source tree: site.css, data.json,
  lifelog.json, glyph-field.js, living-background.js,
  index-static.html all hash-identical canonical vs working
  tree. BUT the tree is uncommitted (api/, vercel.json,
  index-static.html, tests/ untracked; 5 modified; index.html
  deleted per the ssr-shadow guard; last daily commit
  fe2543ab dec 8-9). a driver prod deploy would ship this
  tree with a token naming HEAD, which does not represent
  what shipped. commit the daily tree first (whose call /
  which chat owns it is the question — it has sat dirty
  since dec 10-11 while canonical serves it).
- preview `daily.preview.casuconsulto.click` = placeholder
  ("nothing deployed yet", 1073b). generic preview is
  box-static rsync; daily's page is a function, so a generic
  preview deploy stages files with no index.html at `/`
  (index-static.html is the dec 10 fallback artifact, not
  the live rendered page). options, oz/tacitus call:
  a. preview-service shim (docs pattern): python port of the
     cad-pems renderer on the box, registry preview_service
     spec, real rendered preview. most faithful, new code to
     maintain.
  b. static-fallback preview: preview_set + a rename of
     index-static.html to index.html at stage time (driver
     has no rename support today; build step in source would
     leave a shadowing index.html behind — needs driver
     support or a stage transform). preview then shows the
     stale fallback, not the app — honest only if labeled.
  c. vercel preview deployment as origin: functions run, but
     origin url changes per deploy; no driver pattern.
- prepared: `daily/middleware.js` (slug daily, matcher only
  `/`, `/cad-pems`, `/cad-pems/`; statics stay prod both
  modes), node-harness verified (prod pass-through,
  ?env=preview/dev detour, cookie, switch read). NOT in
  deploy_set — shipping before a real preview exists would
  detour to the placeholder.
- to finish once preview exists: ssr-projects entry
  `{daily: canonical daily.casuconsulto.click,
  preview_origin <real>, prod_bundle null,
  prod_fallback_url https://daily.casuconsulto.click,
  mechanism middleware}` + service deploy; registry
  deploy_set += middleware.js, notes; commit daily tree;
  preview deploy token-verified; prod deploy via driver;
  verify canonical `?env=preview` = preview + badge,
  plain canonical hash unchanged. no proof-flip needed —
  `?env=` override verifies (oz dec 13: flips back to prod
  are his call; leave switch as set).

## wiki — mechanism: middleware (docs pattern). blockers: face flip + preview identity

- source `docs-site` (clean tree, master @ c83076f), same
  codebase as docs; canonical wiki sha256[:12]
  `68174a797eac`, "wiki.casuconsulto.click — the living
  wiki", function-rendered, no deploy token (manual deploy).
  docs canonical token commit=62fc404, one commit behind
  HEAD (c83076f = ?env aliases).
- face flip: wiki copy needs site.json mode=wiki; source
  site.json is mode=docs and the driver does not flip it
  (registry notes + docs-site README both warn). verified
  no SITE_MODE env var on the wiki vercel project
  (`vercel env ls`, ozmos/wiki: none), so a driver prod
  deploy of wiki today ships the docs face at
  wiki.casuconsulto.click. fixes, pick one: set
  SITE_MODE=wiki on the wiki project (env overrides
  site.json per README — then driver deploys are face-safe),
  or teach the driver a per-project file transform.
- preview identity: `wiki.preview.casuconsulto.click`
  serves living-wiki-explorer (sha256[:12] `b75357d051fc`
  == `vercel-apps/living-wiki-explorer/index.html`, token
  project=living-wiki-explorer minted dec 13 10:37Z) — a
  different app from canonical wiki, and both registry
  entries (`wiki`, `living-wiki-explorer`) claim the same
  canonical + preview hosts. a wiki preview deploy would
  clobber the explorer preview and vice versa. oz call:
  is the explorer the intended wiki preview, does it get
  its own label (e.g. explorer.preview), and does the wiki
  face get a real preview (docs preview-service shim with
  mode=wiki, second prefix/port) at wiki.preview?
- prepared: docs-site `middleware.js` now picks slug by
  host (wiki.* -> wiki, else docs), docs behavior
  byte-equivalent in logic; `tests/test-middleware.mjs`
  8/8 + handbook suite green. wiki deploy_set does not
  include middleware.js yet, so nothing ships to wiki
  until the blockers clear; next docs prod deploy carries
  it harmlessly.
- to finish: face-flip fix + preview identity call;
  ssr-projects wiki entry (middleware, prod_bundle null,
  fallback canonical, preview_origin = decided origin) +
  service deploy; registry wiki deploy_set += middleware.js
  and living-wiki-explorer entry de-conflicted; preview
  deploy token-verified; wiki prod deploy via driver
  (canonical hash before/after — rendered content may move
  with content commits since the manual deploy, check
  first); verify `?env=preview` badge + prod unchanged.

## ozmos-343 — mechanism undecided. blocker: source truth (oz's open call)

- canonical `343.casuconsulto.click` sha256[:12]
  `d8f6c9da4a3a`, title "343·Eternity Engine // 343·E²", no
  deploy token. preview `343.preview.casuconsulto.click` is
  real and token-verified (project=ozmos-343, dec 13
  10:04Z) and hash-identical to
  `vercel-apps/ozmos-343/index.html` (`9c8d50478b0f`,
  "Ozmos-343 // Infinity Datamosh Studio & Sequencer").
- canonical matches NO source tree: not vercel-apps
  (datamosh studio), not `~/workspace/343-engine` /
  `343-deploy-prod` (eternity + mobile MORE sheet,
  `dfb935eae547`; canonical has a reactivity select the
  engine tree lacks and lacks its mobile sheet).
  engine.js/style.css/embed.html canonical hashes match
  neither tree; manifest.json matches vercel-apps. the
  canonical build's source is not in the workspace as-is.
- consequence: every onboarding mechanism reships canonical
  content — shell+bundle needs a bundle of what prod serves
  (scrape-reconstructing it guesses at the asset tree),
  middleware prod deploy uploads the deploy_set and
  replaces eternity with datamosh (the journal/essays
  accident, but a whole different app). checklist rule:
  canonical != source -> stop.
- oz call, one of: (1) datamosh (vercel-apps) is truth —
  prod deploy replaces canonical, then shell or middleware
  onboarding is routine and preview already matches;
  (2) eternity is truth — point at / commit its real source
  (343-engine mobile-layout branch is close but not equal),
  registry source_dir moves there, preview redeploys from
  it; (3) canonical-as-is is truth — approve a
  scrape-bundle (index/engine/style/embed/assets as served)
  as prod bundle + shell, source reconciliation later.
- nothing prepared in source: any file placed now presumes
  which tree is truth.
