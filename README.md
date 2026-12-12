# deploy-budget

a deployment budget over vercel's 100-per-rolling-24h free-tier
limit: per-project allotments, borrowing with oz's written
justification, every deployment a tracked request with a reason
from tacitus, all deployments routed through one driver script,
reconciliation against vercel's deployment list to catch
bypasses.

api served at `api.casuconsulto.click/budget`; dashboard module
and driver script are clients.

status: spec draft, dec 11 2026. see [SPEC.md](SPEC.md).
