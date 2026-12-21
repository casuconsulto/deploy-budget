# deploy-budget + blog-shell + aohell-shell + tunes-shell — index

what it is (deploy-budget): the deploy driver + budget service: manifests in, verified deploys out, ledger kept.
what it is (blog-shell): canonical shell for blog: switch-aware routing between prod and preview origins.
what it is (aohell-shell): canonical shell for aohell: switch-aware streaming proxy, badge cookie, no ssr detour.
what it is (tunes-shell): canonical shell for tunes: switch-aware routing to the player origins.

agents: read this first. generated 2026-12-20 from deploy-budget registry + directory listing (casu doctor debt batch); edit freely, facts over prose.

readme heading: deploy-budget

registry projects served from this directory:

- deploy-budget: type system (casu inference), tier personal-canonical, channels service, preview_mode manual, canonical https://api.casuconsulto.click/, preview https://budget.preview.casuconsulto.click/.
- blog-shell: type content (casu inference), tier personal-canonical, channels service, preview_mode manual, canonical https://blog.casuconsulto.click/, preview https://blog-shell.preview.casuconsulto.click/.
- aohell-shell: type service (casu inference), tier personal-canonical, channels service, preview_mode manual, canonical https://aohell.casuconsulto.click/, preview https://aohell-shell.preview.casuconsulto.click/.
- tunes-shell: type service (casu inference), tier personal-canonical, channels service, preview_mode manual, canonical https://tunes.casuconsulto.click/, preview https://tunes-shell.preview.casuconsulto.click/.

top level:

- .gitignore: file.
- archive/: directory.
- budget-backup.service: file.
- budget-backup.timer: file.
- budget.service: file.
- casu-plugin.js: vendored casu plug-in declaration.
- casu.json: file.
- docs/: documentation.
- driver/: directory.
- index.md: this index.
- INGEST-SPEC.md: file.
- README.md: project readme: form/function/rationale.
- registry.json: file.
- service/: directory.
- shell/: directory.
- SPEC.md: file.
- tests/: tests.

deploy/doctor: casu front gate (casu explain deploy, casu explain manifest); no vercel deploys, driver channels only.
