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
import json
import os
import sys
import urllib.error
import urllib.request

API = os.environ.get("BUDGET_API",
                     "https://api.casuconsulto.click/budget")


def token():
    path = os.path.expanduser("~/.config/deploy-budget/token")
    try:
        with open(path) as fh:
            return fh.read().strip()
    except OSError:
        return os.environ.get("BUDGET_TOKEN", "")


def call(method, path, payload=None):
    req = urllib.request.Request(
        API + path, method=method,
        data=json.dumps(payload).encode() if payload else None,
        headers={"Authorization": f"Bearer {token()}",
                 "Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            return resp.status, json.loads(resp.read())
    except urllib.error.HTTPError as exc:
        try:
            return exc.code, json.loads(exc.read())
        except ValueError:
            return exc.code, {"error": str(exc)}
    except (urllib.error.URLError, TimeoutError, OSError) as exc:
        print(json.dumps({"ok": False,
                          "error": f"api unreachable: {exc}"}))
        sys.exit(4)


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
