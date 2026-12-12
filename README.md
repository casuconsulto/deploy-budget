# deploy-budget

a deployment budget over vercel's 100-per-rolling-24h free-tier
limit: per-project allotments, borrowing with oz's written
justification, every deployment a tracked request with a reason
from tacitus, all deployments routed through one driver script,
reconciliation against vercel's deployment list to catch
bypasses.

api served at `api.casuconsulto.click/budget`; dashboard module
and driver script are clients.

status: spec approved dec 11 2026, building in shadow mode.
see [SPEC.md](SPEC.md). the driver (`driver/deploy.py`) and the
project registry (`registry.json`) are documented in
[docs/driver.md](docs/driver.md).
