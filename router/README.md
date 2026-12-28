# host-router

one process folding canonical-shell ×3 (blog/aohell/tunes switch proxy),
preview-host static preview trees, and the ssr-host proxy path — one-box
wave 1 (specs/one-box-optimization-plan.md). target pss ≤35mb on ec2.

routing table `router.json` is generated from the registry shell units +
preview-host labels: `node router/generate-config.mjs`
(`ROUTER_UPSTREAM_HOST` overrides shell origin host; default 127.0.0.1,
the one-box end state).

run: `ROUTER_PORT=8145 python3 router/host_router.py` (loopback,
stdlib only — the node original, `host-router.mjs`, left no room
in the 35mb memory bucket). health: `/.router-health`. tests:
`node --test router/host-router.test.mjs`.

rollback: old shell/preview-host/ssr units stay installed; repoint caddy
back to them. no dns flip is part of wave-1 proof.

wave 2 lazy dispatch: `/lazy-py/<tenant>/...` and
`/lazy-node/<tenant>/...` proxy to the tenant hosts (:8146/:8147,
`tenant-hosts/`), env derived from `?env=` (prod default) and
asserted as `x-casu-tenant`/`x-casu-env`; client copies of those
headers are stripped on every proxy path. accounting stays
loopback-direct on the hosts. tests:
`python3 tenant-hosts/test_router_lazy.py`.

wave 3b slice2 canonical host dispatch: `host_tenants` in
router.json (generated) maps canonical hosts to lazy tenants —
fn paths proxy to the tenant host with env=prod forced and
`?env=` stripped, statics serve from canonical-statics roots,
shell proxies to budget `/ssr/<slug>` or a static shell root.
route shapes replicate the retired cloudzy vercel-shim vhosts.

wave 3b aohell: lazy/shell/raw proxies stream chunked, flush per
chunk, header/body inactivity timeouts split (per-tenant
`timeouts`, aohell 240s; preview header budget before prod
fallback, aohell 30s; `streaming_paths` no body timeout).
`lazy_shell` hosts carry badge cookie + canonical-preview +
no-store (aohell canonical/preview/prod-origin). `strip_env_query`
keeps router-consumed `?env=` out of tenant artifact keys.

bun edition (one-process bun estate slice 1, 2026-12-28):
`router/host-router-bun.mjs` is a behavior-identical bun port of
`host_router.py` — same router.json, dispatch, env assertion,
lazy/canonical/lazy_shell handling, streaming + timeout split,
preview fail-open. run: `ROUTER_PORT=8145 bun
router/host-router-bun.mjs`. tests: `bun test
router/host-router-bun.test.mjs` (ports both suites above).
idle rss measured on router.json: bun ~24mb, python ~21mb,
both inside the 35mb bucket. not deployed, caddy unchanged;
flip is a unit-command swap, rollback is swapping back —
python router stays until the flip proves.
