# preview-switch audit — dec 12 2026

oz, dec 12 2026 ~20:43 cst: any project with a production
environment must be switchable on demand to its preview version
at the canonical url. when set to preview mode, canonical
transparently serves preview — oz never types `.preview` during
development. audit-first was oz's pick (~20:44 cst). read-only
audit, no flips, no deploys.

sources: `registry.json` (33 projects), `driver/switch.py status`
(live budget api), `docs/toggle.md`, `service/ssr-projects.json`,
AGENTS.md preview entries. proof level: registry + switch api are
authoritative for configuration; canonical hosts spot-checked with
`curl -sI` (10 hosts, one per class) — headers only, not a full
crawl. un-sampled hosts are classified from registry shape.

## switchable now (3)

in the ssr toggle (`service/ssr-projects.json`); flip is
`driver/switch.py flip <slug> preview|prod --reason ...`,
effective next request, `x-served-from` on every router response.

| slug | canonical | switch state dec 12 ~20:45 cst | caveat |
|---|---|---|---|
| dashboard | dashboard.casuconsulto.click | **preview** (default while in active dev) | api routes stay vercel; verified live: `x-served-from: preview`, `x-env-source: switch` |
| rng | rng.casuconsulto.click | prod | api routes (`/api/*`, `/s/:slug`) stay vercel, don't toggle; verified `x-served-from: prod` |
| renoise-tracker (trackist) | trackist.casuconsulto.click | prod | fonts/chiptunes trees + `api/song` pages stay vercel static, don't toggle; `?env=preview` verified `x-served-from: preview` (plain HEAD on `/` served shell static, no router headers) |

shared caveat for all three: the toggle covers page shell +
assets. preview changes to api/function code are **not** served
canonically in any mode (toggle.md design note: preview function
runtime not built).

## preview exists, canonical cannot serve it (24)

preview vhost/origin is real (generic preview-host on cloudzy, or
a preview-service shim), but canonical is a plain vercel deploy
with no shell rewrite to the ssr router, so there is no switch
path. gap mechanism is identical for all: **not onboarded to
`ssr-projects.json` + no ingest prod bundle + no shell rewrite**
(toggle.md onboarding steps 1–4). onboarding size per project:
config-only-ish for static, more where api routes or big static
trees must stay in the shell (trackist pattern).

### generic preview, vercel static (11)

wordspace, gigglebitch (glitch), rhymecrafter (barback),
ozmos-343 (343), suno-explorer (suno), art-plates (plates),
lyrics-database (lyrics), recomp-launcher (recomp),
ipa-playground (ipa), orchestration, cybergnosis.
shape: static deploy_set, no `api/`. onboarding: ship prod bundle
+ ssr-projects entry + shell rewrite. smallest class; wordspace
is already toggle.md's named next candidate. data fiddliness:
none known (static; lyrics audio tree may need shell-static
treatment like trackist fonts — check bundle size).

living-wiki-explorer also sits here by shape, but its
canonical_host duplicates wiki.casuconsulto.click (same host as
wiki project) — registry ambiguity to resolve before onboarding
either; counted in the api group below with wiki. total generic
static is 11 + living-wiki-explorer.

### generic preview, vercel + api (9)

projects-hub (apex casuconsulto.click), themes, music,
markus-mirror (markus), daily, wiki (+ living-wiki-explorer,
same host), kinesys, journal-reader (journal), essays-reader
(essays). shape: deploy_set includes `api/`. onboarding: same
ssr steps, but api routes stay vercel in the shell and don't
toggle (rng/dashboard pattern) — preview api changes invisible
canonically until preview function runtime exists. per-project
fiddliness:
- projects-hub: apex + hardchats/api subtrees in deploy set;
  toggle.md already flags it "apex, registry consumer". biggest
  of this class.
- daily: server-rendered (cad/pems ssr core), forbidden
  index.html in deploy set; bundle must capture rendered surface,
  and noon-prompt/data freshness rides the api, not the bundle.
- wiki: one codebase two faces with docs; driver doesn't flip
  site.json mode yet (manual deploys) — fix that first or
  onboarding inherits the manual step.
- themes: shared resource other properties consume; flipping
  canonical to preview affects every consumer's theme fetch —
  switch with care, maybe exclude from default-preview habit.
- kinesys/music/markus/journal/essays: no special state known;
  api-not-toggling is the only gap.

### preview-service shim, vercel prod (2)

- player (tunes): preview shim service exists and answers
  (tunes.preview 200 sampled); canonical plain vercel, no router
  headers sampled. toggle.md: "tunes (shim, player chat
  coordination)". onboarding = trackist pattern exactly.
  fiddliness: la.playa data/playlists live server-side; shell
  api stays vercel.
- docs: preview-service shim + preview_verify_urls; canonical
  vercel (docs prod went live dec 12, not via toggle).
  onboarding = trackist pattern. fiddliness: shares docs-site
  codebase with wiki (above).

### game (1) — canonical not answering

game.casuconsulto.click: connection fails (curl 000) at audit
time; game.preview.casuconsulto.click 200. registry has prod +
preview channels and a vercel project, so prod is intended but
not reachable — either dns/vercel domain not finished or prod
never deployed. classify as preview-exists/no-switch, but first
question is whether prod exists at all. if prod is deliberately
not launched yet, it belongs in no-prod below until launch, and
should launch switchable.

## no real preview (6)

`preview_mode: manual`, no preview origin distinct from prod.

| slug | canonical | shape | gap / onboarding |
|---|---|---|---|
| ransom | ransom.casuconsulto.click | box service (cloudzy, caddy, one process both vhosts) | known violation. no preview build exists. onboarding: second instance (own port/checkout) + shared read-only corpus + switch-driven canonical (caddy or ssr router fetching preview origin). fiddliness: renders write edl rows into db — instances can't share one db file; corpus sync (watchdog) targets prod copy; passcode/session shared. size: second instance, the largest single fix |
| deploy-budget | api.casuconsulto.click/budget | ec2 service, is the switch itself | preview of the router can't route through itself. onboarding: separate preview instance + canonical flip at caddy/dns level, or explicit exemption. fiddliness: ledger/switch state is the data; preview must never write prod ledger |
| digest-api | api.casuconsulto.click/digest | ec2 service, path on shared api host | no per-project canonical host to flip. onboarding: preview instance + path-level routing in caddy keyed off switch state, or exemption for api-only services. fiddliness: box db, bearer ingest |
| agenda | api.casuconsulto.click/agenda | ec2 service, path on shared api host | same as digest-api. fiddliness: google oauth refresh token in box data — preview instance needs its own or read-only snapshot |
| retention-pond-page | retention-pond-page.vercel.app | vercel, no source dir found, deploy_set null | no prod custom domain, no source. onboarding blocked on finding/declaring source; then generic pattern. possibly dormant — oz call |
| baph | baph.vercel.app | vercel, no source dir, deploy_set null | same as retention-pond-page |

## no prod environment (0 clean cases)

every registry project declares a canonical host. game is the
only maybe (canonical unreachable, above). retention-pond-page
and baph have vercel.app prod urls but no source — prod exists,
it's just unmanaged.

## counts

- switchable now: **3** (dashboard, rng, trackist)
- preview exists, canonical can't serve it: **24**
  (11 generic static + living-wiki-explorer, 9 generic api,
  2 preview-service shims, 1 game)
- no real preview: **6** (ransom, deploy-budget, digest-api,
  agenda, retention-pond-page, baph)
- no prod: **0** declared (game questionable)
- total registry projects: **33**

## proposed single fix pattern per shape class

1. **vercel static + generic preview** → existing ssr toggle
   onboarding (bundle + ssr-projects + shell rewrite), batched
   several per service deploy. no new mechanism.
2. **vercel + api** → same onboarding, api stays in shell
   (rng/dashboard pattern), accepting api-doesn't-toggle until
   the preview function runtime (toggle.md design note) is built.
   that runtime is the one mechanism that closes the api gap for
   the whole class at once.
3. **preview-service shim (tunes, docs)** → trackist pattern
   verbatim; preview origin already exists.
4. **box/ec2 service with own canonical host (ransom)** →
   second instance + preview origin registered in ssr-projects,
   canonical shell = caddy reverse-proxy to ssr router (or router
   fetches prod origin too — needs prod-origin mode, currently
   prod = ingest bundle only). decide once, reuse for future
   services. data rule: preview instance gets read-only/snapshot
   data, writes go to its own scratch, never prod db.
5. **api-path services on shared host (digest, agenda,
   deploy-budget)** → either path-level switch routing in caddy
   reading the same switch state, or a named exemption class
   "infra api, no canonical page" — oz's call, but it should be
   a class decision, not per-project drift.
6. **unmanaged vercel.app (pond-page, baph)** → find source or
   retire from registry; no pattern until then.

## recommended order

1. wordspace (named next, static, proves batch onboarding).
2. tunes + docs (shims exist, trackist pattern, high daily use).
3. generic static batch (glitch, barback, 343, suno, plates,
   lyrics, recomp, ipa, orchestration, cybergnosis).
4. generic api batch (kinesys, music, markus, journal, essays,
   themes-with-care), then hub + daily + wiki (special cases).
5. ransom second instance (own mechanism decision, class 4).
6. api-path class decision (digest/agenda/deploy-budget),
   game prod question, pond-page/baph source hunt.

each onboarding's prod shell deploy is a daytime prod deploy —
oz approval per batch under the dec 12 rule; flips themselves
are unbudgeted and instant.

## open questions for oz

- api-path infra services: switchable, or named exemption class?
- ransom: second instance on cloudzy (1gb box, corpus shared
  read-only) vs ssr-router prod-origin mode? affects class 4
  pattern for all future box services.
- game: is prod supposed to be live? canonical doesn't answer.
- retention-pond-page + baph: source lost, dormant, or retire?
- themes: switchable but never default-preview (shared
  resource), or treat like everything else?
- living-wiki-explorer vs wiki sharing wiki.casuconsulto.click:
  which project owns the host?
- default-preview habit: dashboard defaults preview in active
  dev (dec 12 rule). apply to each project as it onboards, or
  only when oz flips?
