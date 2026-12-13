# preview-switch phase 3/4 prep — dec 13 2026

oz, dec 13 2026 ~03:11 cst: "yes then let's finish up the
Middleware". reversible prep only: no prod deploys, no switch
flips, no registry deploy_set edits. canonical hosts verified
byte-identical to baseline after all work. deploy-budget tests
132/132 green before and unchanged by this prep (config + docs
only in that repo; service deploy token-verified).

headline surprises, both wordspace-lesson repeats:

1. **every preview origin was a placeholder** ("<label> preview
   — nothing deployed yet", 200, ~1.1kb) for all 16 projects
   checked. audit's "preview exists" was wrong across the
   board. all 15 prepped projects got a real preview deploy
   through the driver, token-verified at the preview host.
2. **canonical != source for 3 of 16**: ozmos-343 (canonical
   "343·Eternity Engine" vs source "Ozmos-343 // Infinity
   Datamosh Studio" — different app version, stopped per
   checklist), journal-reader and essays-reader (source index
   ahead: lowercase titles unshipped). journal/essays were
   prepped as middleware instead of shell+bundle, so no
   content change rides the infra change.

ssr slug = canonical label (glitch, barback, ...) following
tunes/docs precedent; registry slug differs for some
(gigglebitch -> glitch). switch flips use the ssr slug.

## phase 3 static batch (9 of 10 prepped)

all: baseline canonical == source index hash, prod bundle
shipped + token-verified, ssr-projects entry live (one batched
service deploy, token-verified), real preview deploy
token-verified, router prod hash == canonical baseline,
router `?env=preview` = preview + badge, canonical untouched.

| registry slug | ssr slug | baseline sha256[:12] | bundle | shell prepared |
|---|---|---|---|---|
| gigglebitch | glitch | e282907d3eeb | 18.8mb, 107 files | source vercel.json |
| rhymecrafter | barback | 35ad7b236783 | 0.7mb (lexicons excluded) | source vercel.json |
| suno-explorer | suno | 6894528e7033 | 0.1mb (assets+tracks excluded) | source vercel.json |
| art-plates | plates | c714d5493666 | 7.0mb | source vercel.json |
| lyrics-database | lyrics | 629aed9d2015 | 14.3mb (audio included) | source vercel.json |
| recomp-launcher | recomp | 606f2a10049c | 1.0mb | docs/preview-switch-prep/recomp.vercel.json |
| ipa-playground | ipa | 560fc50d67fc | 10.0mb | source vercel.json |
| orchestration | orchestration | 7d92fd048404 | 0.7mb | source vercel.json |
| cybergnosis | cybergnosis | 4e992edc71c6 | 1.8mb | docs/preview-switch-prep/cybergnosis.vercel.json |
| ozmos-343 | — | canon d8f6c9da4a3a != src 6ede4be814df | **stopped** | — |

notes:
- recomp/cybergnosis: vercel.json is already in deploy_set, so
  the prepared shell (existing headers merged + rewrites) lives
  in deploy-budget docs, NOT source — an unrelated prod deploy
  cannot ship it early. same for music/kinesys below. the
  other shells are in source but not in any deploy_set.
- barback lexicons (lexicon-de 89mb + g2p-model 26mb +
  analogy-index 23mb + lexicon 8.5mb) and suno assets (131mb)
  + tracks (30mb) excluded from bundles, trackist-fonts
  pattern: they stay shell-static at prod shell time and do
  not toggle. consequence: those two prod shell deploys still
  upload ~146mb / ~161mb deploy sets. alternatives if oz
  wants: bundle them anyway (router serves, 60s asset cache),
  or move trees to the audio/blob host first.
- gigglebitch build scripts + test file excluded from bundle
  (not page surface); they remain in current prod deploy_set
  until shell time.

## phase 4 api batch (6 classified + prepped)

| registry slug | ssr slug | class | evidence | prep |
|---|---|---|---|---|
| themes | themes | middleware, matcher `/` + `/index.html` only | api/router.js function-serves selector.js/css, catalogue, boot-snippet, /v1/* — shared resource other properties consume; only homepage should detour | middleware.js in source (not in deploy_set), ssr entry mechanism=middleware, preview deploy token-verified, router preview+badge verified, router prod 302 fallback as designed |
| music | music | shell+bundle, api excluded | static index + track/ pages, api/music notes/counts/auth only | bundle 2.9mb token-verified (api/build scripts excluded), shell in docs/preview-switch-prep/music.vercel.json (existing api rewrites preserved, shell rewrite excludes api/), router both modes verified |
| markus-mirror | markus | shell+bundle, api excluded | static index, api/respond.py only | bundle 1.3mb token-verified, source vercel.json (rewrite excludes api/), router both modes verified |
| kinesys | kinesys | shell+bundle, api excluded | static index + playground/, api/actions.js only | bundle 4.1mb token-verified, shell in docs/preview-switch-prep/kinesys.vercel.json (headers preserved), router both modes verified |
| journal-reader | journal | middleware, matcher all-but-api | canonical index 8b9709a205da != source 9fedd8b41819 (source ahead); bundle-prod would smuggle unshipped content; api/search.js only | middleware.js in source, ssr entry mechanism=middleware, preview deploy token-verified (preview serves source-ahead build — correct for preview), router preview+badge verified |
| essays-reader | essays | middleware, matcher all-but-api | canonical 91d68264a8b2 != source 80de4163de36 (source ahead); api/search.js only | same as journal |

middleware.js files are the tunes/docs pattern verbatim (mode
endpoint, query > cookie > switch, fail-open prod), slug +
matcher adjusted, node import-checked. journal/essays matcher
`/((?!api/).*)` is the one unproven piece — negative-lookahead
matcher syntax needs the prod deploy to prove; if vercel
rejects it, fall back to an explicit route list. flagged, not
hidden.

api routes do not toggle in any of these (preview function
runtime still not built). preview pages calling /api/* hit
prod api — same as rng/dashboard today.

## excluded, per scope

projects-hub (apex, biggest), daily (server-rendered special),
wiki + living-wiki-explorer (host ambiguity + manual site.json),
game (canonical not answering), ransom / deploy-budget /
digest-api / agenda / retention-pond-page / baph (no-real-
preview class, phase 5/6 decisions oz hasn't made), ozmos-343
(canonical != source, above).

## commits

- deploy-budget bded46e: ssr entries x15 + prepared shells x4
  (+ this report, following commit).
- taskitus (vercel-apps) demo-remote-control 24ab812 shells
  x8, 35e2469 middleware x3, pushed. note: vercel-apps tree
  was on demo-remote-control with other chats' dirty daily
  files; only prep paths were committed. split-* branches
  exist per project — if a project has moved to its own repo,
  its shell/middleware file needs to land there too before
  its prod deploy.

## the batch decision oz needs

approve (or trim) one prod batch, 15 budgeted vercel deploys:

1. registry edits at deploy time per project: deploy_set ->
   shell only (vercel.json; + api/ for music/markus/kinesys;
   + lexicon jsons for barback; + assets/tracks for suno),
   preview_set = old deploy_set + vercel.json (or +
   middleware.js for themes/journal/essays, deploy_set +=
   middleware.js), notes record toggle status.
2. copy prepared shells into source for recomp, cybergnosis,
   music, kinesys (from docs/preview-switch-prep/).
3. driver prod deploy each, token-verify, canonical hash ==
   baseline above, x-served-from prod (shell) / pass-through
   (middleware).
4. proof-flip each preview then back prod (unbudgeted).

cost estimate: 15 prod deploys against the vercel free-tier
100/day rolling cap; 13 are small shell uploads, barback
(~146mb) and suno (~161mb) are the heavy two and the
api-upload-free risk — driver archive mode if the wall hits.
no other budget charge: bundles, preview deploys, service
deploy, and flips are all unbudgeted and already done.

open oz calls inside the batch: barback/suno big-tree
treatment (shell-static vs bundle vs blob host), themes
never-default-preview or not, journal/essays middleware vs
reconcile-source-then-shell, ozmos-343 source truth.

## shipped — dec 13 2026 ~04:11–04:35 cst

oz approved the 15 prod deploys + proof-flips (~04:11 cst).
all 15 deployed through the driver, token verified live at
canonical, proof-flipped to preview (canonical served preview
+ badge, x-served-from: preview) and back; every switch left
on prod. 15 budgeted prod deploys used.

concurrent theme rollout (finished ~04:22 cst) moved canonical
for 8 projects between prep and batch (barback, plates, recomp,
ipa, orchestration, cybergnosis, markus, kinesys): executor
stopped each on baseline mismatch, fresh prod bundles +
preview deploys were shipped against the new canonical
(source == canonical verified, router prod hash == canonical),
then shell deploys proceeded against the new baselines.
those 8 + glitch, suno, lyrics, music, themes: canonical
byte-identical before/after, hash-verified.

journal/essays exception, stated plainly: middleware matcher
`/((?!api/).*)` works (prod pass-through, preview detour +
badge, /api/search 200 both), BUT the prod deploy uploaded the
full deploy_set including source-ahead index.html, so canonical
now serves the source build (lowercase titles + theme selector)
instead of the prep baseline. content shipped that prep meant
to hold. not rolled back: theme rollout held journal/essays
prod for this batch decision, and reverting would fight that
work; oz to confirm the shipped content is welcome.

api checks after: music counts 200, themes selector.js 200
(shared assets unaffected by homepage-only middleware),
journal/essays search api 200.

still open: ozmos-343 source truth, hub, daily, wiki,
game, no-real-preview class (ransom second instance etc),
themes never-default-preview question (undecided, switch
left prod), suno track-page theme generator pass (theme
rollout note). future prod content deploys for shell
projects must ship a fresh ingest bundle first — registry
notes say so per project.
