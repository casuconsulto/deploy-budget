# prod/preview toggle — the ssr layer is the router

oz, dec 12 2026 (~14:42 cst correction, prototype picked
~14:44): no vercel middleware flag-reading, no global config,
no dns flip. the ssr layer routes.

```
canonical url
  -> vercel shell (rewrites only; api routes stay vercel)
  -> api.casuconsulto.click/ssr/<slug>/<path>   (ec2, budget service)
  -> switch read server-side, per request
  -> prod: active ingest bundle for the project
     preview: fetched from <label>.preview.casuconsulto.click,
              badge injected, noindex stripped
```

first project: **rng**. trackist (shim origin) is second.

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
  the switch for that visitor and sticks via cookie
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
  `</body>`: fixed bottom-left pill, lowercase "preview",
  pink on white text, safe-area aware, tap = `?env=clear`
  (drops a visitor override; if the switch itself is preview
  the badge honestly returns). snippet canonical in
  `service/toggle.py` (`BADGE_HTML`), mirrored byte-identical
  in ssr-kit `lib/badge.js`.
- preview `x-robots-tag: noindex` is stripped (never
  forwarded) when preview serves canonically. og/canonical
  urls in the content already point at prod and stay prod.
- assets/non-html pass through unmodified; content types
  preserved. html + token responses are `no-store` so flips
  are instant; assets cache 60s must-revalidate.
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
(spa shape); everything else 404s honestly.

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
