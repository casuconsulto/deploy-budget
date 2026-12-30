# prod/development toggle — the ssr layer is the router

wording (oz, dec 13 2026 ~14:40 cst): user-facing, the
non-prod mode is **development** — the pill reads
"(under development)". internal identifiers stay `preview`
(mode values, `*.preview.casuconsulto.click` hosts, cookie
names/values, `x-served-from` values, driver `--channel
preview`, registry fields): renaming those breaks bookmarks,
cookies, and tooling, so this doc says development for the
human concept and `preview` where it names the identifier.

correction (oz, dec 13 2026 ~02:17 cst): middleware was
never banned. the ssr layer was built partly to make
middleware possible — it owns switch state, flip api,
ledger, override semantics, badge, preview origins, so a
project's middleware only asks it the mode. two mechanisms,
one switch: static projects use the shell + ssr router
below (prod = ingest bundle); function-rendered projects
(tunes, docs) use vercel middleware — prod = pass through
to the functions, preview = detour page requests to the ssr
router, which fetches the preview origin. mode read:
public `GET /budget/switch/<slug>/mode` (mode only; record
+ ledger stay bearer-gated). middleware projects carry
`prod_bundle: null` + `prod_fallback_url` in ssr-projects;
preview-origin failure bounces to canonical with `?env=prod`
(loop breaker). an earlier version of this paragraph
recorded a middleware ban oz never made; that misrecord
steered a prod_origin detour on dec 13, superseded same
night.

```
canonical url
  -> vercel shell (rewrites only; api routes stay vercel)
  -> api.casuconsulto.click/ssr/<slug>/<path>   (ec2, budget service)
  -> switch read server-side, per request
  -> prod: active ingest bundle for the project
     preview: fetched from <label>.preview.casuconsulto.click,
              badge injected, noindex stripped
```

first project: **rng** (canonical dec 12 ~14:54 cst).
second: **trackist** (shim origin, canonical dec 12 ~15:14 cst
on oz's "gogogogo" rollout approval). docs chapter prod live
same batch. next candidates in order: wordspace (generic
static), hub (apex, registry consumer), tunes (shim, player
chat coordination), dashboard (switch consumer itself).

## the switch

per-project server-side state in the budget api's sqlite
(`env_switches`: slug, mode `prod|preview`, updated_at,
updated_by, reason). default `prod` when never flipped. read
per request by the router in the same process — a flip is
effective on the next request, no cache to stale, no redeploy.

every flip is ledger-recorded (`channel=switch`, charge
`unbudgeted`, reason fields carry who/why), so flips are as
auditable as deployments.

### api contract (dashboard module consumes this)

bearer auth (`BUDGET_TOKEN`) on all switch endpoints; the
ledger is never public and neither is switch state.

- `GET /budget/switch` -> `{switches: [...], ssr_projects: [...]}`
- `GET /budget/switch/<slug>` ->
  `{switch: {slug, mode, updated_at, updated_by, reason, source}}`
  (`source: default` when never flipped, mode `prod`)
- `POST /budget/switch/<slug>` body
  `{mode: "prod"|"preview", reason: "...", updated_by: "..."}`
  -> `{before, after, ledger_id}`. missing fields -> `400`
  with `missing`; bad mode/slug -> `400`; no auth -> `401`.

dashboard control is the dashboard chat's module; it flips
through exactly this contract and must collect a reason.

### cli

```
driver/switch.py status [slug]
driver/switch.py flip rng preview --reason "eyeball the new roll ui"
driver/switch.py flip rng prod --reason "verified, back to prod"
```

## visitor override

- `?env=preview` / `?env=prod` on any canonical url wins over
  the switch for that visitor and sticks via cookie.
  `?env=dev` and `?env=development` are aliases for
  `?env=preview` (oz dec 13 2026), normalized to the canonical
  `preview` cookie value so old cookies and new spellings
  interoperate; same precedence and `x-env-source` semantics
  `casu-env-<slug>` (30d, `SameSite=Lax`, `Path=/`, readable by
  js on purpose so pages can show their own env state).
- `?env=clear` drops the cookie; the switch decides again.
- invalid env values are ignored, never an error page.
- precedence: query > cookie > switch. response header
  `x-env-source: query|cookie|switch` says which decided.

## serving rules

- `x-served-from: prod|preview|prod-fallback` on **every**
  router response.
- preview html gets the shared badge injected before
  `</body>`: fixed bottom-right pill (always visible regardless of scroll, out of document flow — oz dec 13 2026), lowercase
  "(under development)",
  pink on white text, safe-area aware, tap = `?env=clear`
  (drops a visitor override; if the switch itself is preview
  the badge honestly returns). snippet canonical in
  `service/toggle.py` (`BADGE_HTML`), mirrored byte-identical
  in ssr-kit `lib/badge.js`.
- preview `x-robots-tag: noindex` is stripped (never
  forwarded) when preview serves canonically. og/canonical
  urls in the content already point at prod and stay prod.
- assets/non-html pass through unmodified; content types
  preserved. caching (egress audit dec 22 2026): html is
  `no-cache` + etag -- revalidation hits the router every load
  (switch read per request, flips instant) and an unchanged
  shell answers 304; token/text/plain stay `no-store`.
  content-hashed asset names are immutable for a year,
  fonts/wasm a week, images a day, other assets (unhashed
  js/css/json) 60s must-revalidate + etag; preview-served
  assets cap at 60s + etag except hashed names. scanner
  probes (dot-segments like `.git/config`, `@vite/client`)
  404 instead of pulling the spa shell; exact bundle
  dotfiles (`.deploy-token`, `.well-known/security.txt`)
  still serve.
- `/.deploy-token` serves the token of whichever surface
  actually served (prod bundle token in prod mode, preview
  origin token in preview mode) so driver verification stays
  truthful per mode.
- **fail-open**: preview origin transport error/timeout/5xx
  in preview mode serves prod with
  `x-served-from: prod-fallback`. a preview 404 is content
  truth and passes through as preview.
- passcode gates are untouched: the router serves what the
  surfaces serve; it adds no gate and removes none.

## prod content source

prod mode serves the project's **active ingest bundle**
(`service/ssr-projects.json`: slug -> canonical_host,
preview_origin, prod_bundle). bundle-based prod is the
migration direction anyway and makes shell-rewrite loops
impossible by construction. shipping prod content =
`driver/ingest.py ship` (unbudgeted); the vercel shell deploy
becomes rare (rewrite/api changes only, budgeted, oz-approved
in daytime per the dec 12 deploy rule).

extensionless paths fall back to the bundle's `index.html`
(spa shape); everything else 404s honestly. multi-page
projects opt out per project with `"not_found": "404.html"`
in ssr-projects.json (tacitus, dec 29 2026): the root-index
fallback drops out of the candidate chain and misses serve
that bundle page with a real 404 status.

## onboarding a project

1. ship its prod static surface as an ingest bundle
   (`driver/ingest.py ship --project <slug> --kind assets ...`).
2. add the slug to `service/ssr-projects.json`; deploy the
   service (`driver/deploy.py deploy-budget --channel service`).
3. verify both modes at `api.casuconsulto.click/ssr/<slug>/`
   (flip, override, cookie, token, fail-open).
4. shell rewrite in the project's `vercel.json`: canonical
   traffic (except api/function routes, which stay vercel)
   rewrites to `https://api.casuconsulto.click/ssr/<slug>/...`;
   static files that would shadow the rewrite leave the deploy
   set. prod shell deploy needs oz's approval (daytime rule).
5. flip at will; rollback of a bad preview is
   `driver/switch.py flip <slug> prod --reason ...`.

## rng prototype notes

- rng api routes (`/api/*`, `/s/:slug`) stay on vercel in the
  shell — the toggle covers the page shell + assets; preview
  api changes are not served canonically in the prototype.
- rng preview carries a visible "preview build" marker so a
  flip is eyeballable beyond the badge.
- shell deploy set: `vercel.json` + `api` (+ readme/scripts);
  `index.html`/`assets`/`og-image.png` leave the set so the
  rewrite wins over the filesystem, and live in the prod
  bundle instead. rollback = redeploy the pre-shell manifest
  set (git history of registry.json + rng vercel.json).

## trackist notes (second project, dec 12 2026)

- preview origin is the shim service
  (`trackist.preview.casuconsulto.click`, port 8010); preview
  deploys go through the driver preview-service manifest and
  ship `/.deploy-token` into the shim dist.
- prod bundle = html/css/js/assets/manifests/chiptunes.json
  (2.3mb). fonts (35mb) + chiptunes (47mb) stay vercel shell
  static — filesystem wins over the rewrite, so they serve in
  both modes; preview changes to those trees do not toggle.
- player/tracker/song-id routes stay vercel `api/song` for
  per-song og injection (verified canonical after shell:
  title/og:url canonical short). those pages do not toggle;
  page shell + assets do.
- vercel project rootDirectory is `dist`: manifest
  `root_directory: "dist"` stages the shell under `dist/`
  with `vercel.json` at both levels (driver support added
  dec 12 after the first shell attempt failed on exactly
  this; tests cover staging + rejection).
- canonical `/.deploy-token` serves the shell token in both
  modes (vercel static shadows the ssr token path, same as
  rng); preview token verifies at the preview vhost.
- rollback = redeploy pre-shell manifest set (registry +
  vercel.json git history) or flip switch prod (content
  level only).

## dashboard notes (third project, dec 12 2026)

oz picked the ssr toggle route for dashboard dec 12 ~15:43 cst
after the static preview vhost gate 501'd (api routes don't run
on preview). kanban-board branch content is the preview surface;
`?env=preview` on dashboard.casuconsulto.click shows it with
live same-origin api (api routes stay vercel in the shell).
assets/ (fonts) stay shell static, trackist pattern. `/view`
rewrites explicitly to `ssr/dashboard/view.html` in both modes.
preview shells render no dispatch box (banner: development —
dispatch disabled), detected by preview hostname, env cookie,
or `?env=preview`.

## hub notes (apex, dec 13 2026)

oz confirmed onboarding dec 13 ~15:32 cst with the switch
already flipped to development. shell+ssr shape: prod
deploy_set is the shell only (`api`, `vercel.json`,
`hardchats/fonts`, `assets/fonts`, `iop`, cad-pems statics —
filesystem wins, both modes); page surface (index,
hardchats, assets, subdirs, fonts excluded) lives in the
prod ingest bundle + `preview_set`. rewrites sit after the
api/cad-pems/iop-host rules, so `/api/*`, the api-rendered
`/cad-pems/`, and iop.casuconsulto.click never toggle.
multi-page bundles needed a router fix: directory paths
serve their own `index.html` before the root spa fallback
(test in test_toggle). `api/hub-preview` template rides as
`api/_hub-shell.html` (build refreshes it from the rendered
index). canonical `/.deploy-token` is the shell token in
both modes. rollback = flip switch prod (content) or
redeploy pre-shell manifest set (registry + vercel.json git
history).

## design note: preview function runtime (oz aside, dec 12 2026)

"if only we could clone the serverless functions of vercel and
have them run in the preview environment" — not built, captured:
node handlers from a project's `api/` dir run on the box behind
the preview host, so preview vhosts execute the same functions
prod vercel does (env from a preview-scoped store, never prod
secrets by default). would make *.preview fully usable for
api-backed projects without canonical toggle. open questions:
runtime isolation, env provisioning, cold-start budget on 1gb
box, which projects opt in.
- default env rule (oz dec 12 ~15:45 cst): projects under
  active development default env=preview (switch flipped,
  badge visible at canonical url); flip to prod for batched
  release. dashboard defaults preview from its migration.

## canonical shells on cloudzy (dec 18 2026, vercel exit)

middleware shells are retired where both origins live on
cloudzy: caddy canonical vhost -> `shell/canonical-shell.mjs`
(per-project unit, registry entries `blog-shell` :8091,
`aohell-shell` :8092, `tunes-shell` :8093) -> prod/preview
origin by switch, query > cookie > switch, fail-open prod,
`x-served-from`/`x-env-source`, `x-canonical-preview` always
overridden, noindex stripped on canonical preview. the proxy
pipes method/body/stream — no ssr-router detour (aohell
POST/streaming, blog posts). badge semantics per project:
blog pill keys on `x-canonical-preview` (+ retired
`blog-env-mode` cookie expired), aohell pill on
`aohell-env-mode` cookie, tunes badge injected into preview
html and `/api/player/*` always prod origin (middleware
detoured only pages + sw.js; preview 501s api by design).
plain `/.deploy-token` is the shell token; `?env=prod|preview`
asks the origin. ai-or-nah stays caddy -> ssr router
(prod = ingest bundle); the router sets `<slug>-env-mode`
on every ssr response so page pills keyed on it (ai-or-nah)
hide on prod. player prod origin is `player-prod` :8094
(ssr + statics on cloudzy, `/api/player/*` proxied to
player-api on the api box — one store). switches were not
flipped by the migration: blog prod, aohell preview,
ai-or-nah prod, tunes preview.
