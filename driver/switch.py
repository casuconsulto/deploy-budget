#!/usr/bin/env python3
"""prod/preview switch cli — flip what the canonical url serves.

oz dec 12 2026: the ssr layer is the router. each onboarded
project has a server-side switch (prod|preview) the ssr router
reads per request; this cli reads/flips it through the budget
api. flips require a reason and land in the ledger
(channel=switch). the dashboard switch module (dashboard chat)
consumes the same api contract — see docs/toggle.md.

usage:
  driver/switch.py status [slug]
  driver/switch.py flip <slug> preview|prod --reason "..."
                     [--by <chat/agent>]

token: ~/.config/deploy-budget/token (same as the deploy
driver). api base: BUDGET_API env, default
https://api.casuconsulto.click/budget.
exit codes: 0 ok, 4 api unreachable/auth, 6 usage.
"""

import argparse
import http.client
import json
import os
import sys
from pathlib import Path

API = os.environ.get("BUDGET_API",
                     "https://api.casuconsulto.click/budget")


def token():
    path = os.path.expanduser("~/.config/deploy-budget/token")
    try:
        with open(path) as fh:
            return fh.read().strip()
    except OSError:
        return os.environ.get("BUDGET_TOKEN", "")


def _api_transport():
    """shared curl transport (driver/api_transport.py beside this
    file), loaded by path under a stable name: driver scripts are
    run/imported by file path, so a plain sibling import may not
    resolve."""
    import importlib.util
    name = "deploy_budget_api_transport"
    if name in sys.modules:
        return sys.modules[name]
    path = Path(__file__).resolve().parent / "api_transport.py"
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod


def call(method, path, payload=None):
    """(http_status, parsed_json) for any http response, error
    statuses included — main maps non-200 to exit 4. transport
    failure prints {ok: false, error} and exits 4. no retries:
    a flip POST whose response was lost may have landed, and
    status is cheap to re-run by hand.

    curl transport via driver/api_transport.py (shared with
    deploy.py + ingest.py): the vm egress proxy truncates large
    urllib responses (proven dec 14 2026). token rides stdin
    config, body a temp file; neither ever argv."""
    tok = token()
    transport = _api_transport()
    try:
        status, body = transport.curl_call(
            method, path, API + path,
            [("Authorization", f"Bearer {tok}"),
             ("Content-Type", "application/json")],
            json.dumps(payload).encode() if payload else None,
            15, redact=tok or None, body_prefix="switch-body-")
    except transport.TransportError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        sys.exit(4)
    if status >= 400:
        try:
            return status, json.loads(body)
        except ValueError:
            reason = http.client.responses.get(status, "")
            return status, {
                "error": f"HTTP Error {status}: {reason}"}
    return status, json.loads(body)


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="switch", description=__doc__.splitlines()[0])
    sub = parser.add_subparsers(dest="command", required=True)
    status = sub.add_parser("status", help="switch state")
    status.add_argument("slug", nargs="?")
    flip = sub.add_parser("flip", help="flip a project's switch")
    flip.add_argument("slug")
    flip.add_argument("mode", choices=["prod", "preview"])
    flip.add_argument("--reason", required=True,
                      help="why this flip, for the ledger")
    flip.add_argument("--by", default="tacitus",
                      help="chat/agent flipping (default tacitus)")
    args = parser.parse_args(argv)

    if args.command == "status":
        path = f"/switch/{args.slug}" if args.slug else "/switch"
        code, body = call("GET", path)
    else:
        code, body = call("POST", f"/switch/{args.slug}", {
            "mode": args.mode, "reason": args.reason,
            "updated_by": args.by})
    print(json.dumps(body, indent=1))
    return 0 if code == 200 else 4


if __name__ == "__main__":
    sys.exit(main())
