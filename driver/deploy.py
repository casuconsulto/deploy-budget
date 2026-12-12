#!/usr/bin/env python3
"""deployment driver: the only sanctioned vercel deploy path.

usage:
    deploy.py [deploy] <project> --what "..." --why-prod "..." \
        --verified "..." [--requester <name>] \
        [--borrow-from <project> --justification "..." --confirmed] \
        [--dry-run] [--emergency --justification "..."] \
        [--shadow | --gate] [--no-deploy]

reads the project registry (registry.json at the repo root, or
$DEPLOY_BUDGET_REGISTRY / --registry), creates a ledger request
through the budget api ($BUDGET_API_URL, default
https://api.casuconsulto.click/budget; bearer token from
$BUDGET_TOKEN or ~/.config/deploy-budget/token), then deploys:
the project's own deploy_script if it has one, else a clean copy
of its deploy_set plus .vercel linkage staged in a temp dir named
exactly the project, deployed with the vercel cli.

modes: shadow (default; $DEPLOY_BUDGET_MODE) records the request
and reports the gate decision but never blocks a deploy. gate
blocks: needs_borrow exits 2, hard_gated exits 3, api unreachable
exits 4 (unless --emergency with a justification, which deploys,
logs locally, and syncs later). exit 0 deployed, 5 deploy failed
(recorded), 6 usage error (missing reason fields, unknown
project, partial borrow flags). stdout is one json object; human
notes go to stderr. see docs/driver.md.

the driver never invents a justification and never self-confirms
a borrow: --borrow-from/--justification/--confirmed are oz's
words, passed through verbatim.
"""

import argparse
import json
import os
import re
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_API_URL = "https://api.casuconsulto.click/budget"
DEFAULT_VERCEL_CLI = "~/workspace/vercel-cli/node_modules/.bin/vercel"
EXIT_OK, EXIT_BORROW, EXIT_HARD, EXIT_API, EXIT_DEPLOY, EXIT_USAGE = 0, 2, 3, 4, 5, 6


def note(msg):
    print(f"deploy-driver: {msg}", file=sys.stderr)


def emit(obj):
    print(json.dumps(obj, indent=2, sort_keys=True))


class UsageError(Exception):
    pass


class ApiUnreachable(Exception):
    """transport failure, auth failure, or 5xx: no decision was made."""


class ApiRejected(Exception):
    """the api understood and refused the request itself (4xx, no decision)."""


# ---------------------------------------------------------------- api client

class Api:
    def __init__(self, base, token, timeout):
        self.base = base.rstrip("/")
        self.token = token
        self.timeout = timeout

    def call(self, method, path, payload=None):
        """returns (http_status, parsed_json_dict). raises ApiUnreachable
        on transport/auth/5xx failure; a 4xx with a json body is returned
        to the caller, because needs_borrow may arrive as a 409."""
        url = self.base + path
        data = json.dumps(payload).encode() if payload is not None else None
        req = urllib.request.Request(url, data=data, method=method)
        req.add_header("content-type", "application/json")
        req.add_header("user-agent", "deploy-budget-driver")
        if self.token:
            req.add_header("authorization", f"Bearer {self.token}")
        try:
            with urllib.request.urlopen(req, timeout=self.timeout) as resp:
                return resp.status, _parse_json(resp.read())
        except urllib.error.HTTPError as e:
            body = _parse_json(e.read())
            if e.code in (401, 403) or e.code >= 500:
                raise ApiUnreachable(f"api http {e.code} on {method} {path}: {body}")
            return e.code, body
        except (urllib.error.URLError, OSError, TimeoutError) as e:
            raise ApiUnreachable(f"api unreachable on {method} {path}: {e}")


def _parse_json(raw):
    try:
        val = json.loads(raw.decode() if isinstance(raw, bytes) else raw)
        return val if isinstance(val, dict) else {"value": val}
    except (ValueError, UnicodeDecodeError):
        return {}


def _first(d, keys):
    for k in keys:
        if isinstance(d, dict) and d.get(k) is not None:
            return d[k]
    return None


def extract_decision(body):
    """pull (decision, request_id, details) out of an api response,
    tolerating the plausible nestings: decision/status at top level
    or under request/gate, id at top level or under request."""
    if not isinstance(body, dict):
        return None, None, {}
    req = body.get("request") if isinstance(body.get("request"), dict) else {}
    gate = body.get("gate") if isinstance(body.get("gate"), dict) else {}
    raw = _first(body, ["decision", "gate_decision"]) or _first(gate, ["decision", "status"]) \
        or _first(req, ["decision", "status"]) or _first(body, ["status"])
    request_id = _first(body, ["id", "request_id"]) or _first(req, ["id", "request_id"])
    details = {
        "charge": _first(body, ["charge"]) or _first(req, ["charge"]) or _first(gate, ["charge"]),
        "proposed_donor": _first(body, ["proposed_donor", "donor", "borrow_from"])
            or _first(gate, ["proposed_donor", "donor"]) or _first(req, ["proposed_donor", "donor"]),
        "next_slot_free": _first(body, ["next_slot_free", "next_slot_free_at"])
            or _first(gate, ["next_slot_free", "next_slot_free_at"]),
    }
    decision = None
    if isinstance(raw, str):
        r = raw.strip().lower().replace("-", "_").replace(" ", "_")
        if r in ("approved", "approve", "ok", "allowed"):
            decision = "approved"
        elif r in ("needs_borrow", "borrow", "needs_justification"):
            decision = "needs_borrow"
        elif r in ("hard_gated", "hard_gate", "gated_hard"):
            decision = "hard_gated"
        elif r == "gated":
            # ambiguous alone; the accompanying fields disambiguate
            decision = "needs_borrow" if details["proposed_donor"] else "hard_gated"
    if decision is None and details["proposed_donor"]:
        decision = "needs_borrow"
    return decision, request_id, details


# ------------------------------------------------------------------- pending

class PendingLog:
    """local jsonl of requests that could not reach the api. synced
    (as emergency requests, with their outcome if known) at the
    start of every non-dry-run invocation; synced entries are
    removed, everything else is kept verbatim."""

    def __init__(self, path):
        self.path = Path(path).expanduser()

    def _read(self):
        if not self.path.is_file():
            return []
        entries = []
        for line in self.path.read_text().splitlines():
            if not line.strip():
                continue
            try:
                entries.append(json.loads(line))
            except ValueError:
                entries.append({"_corrupt_raw": line})
        return entries

    def _write(self, entries):
        if not entries:
            self.path.unlink(missing_ok=True)
            return
        self.path.parent.mkdir(parents=True, exist_ok=True)
        tmp = self.path.with_suffix(".jsonl.tmp")
        tmp.write_text("".join(json.dumps(e) + "\n" for e in entries))
        tmp.replace(self.path)

    def append(self, payload, mode):
        entry = {
            "client_id": uuid.uuid4().hex,
            "logged_at": datetime.now(timezone.utc).isoformat(),
            "mode": mode,
            "payload": payload,
            "outcome": None,
        }
        self.path.parent.mkdir(parents=True, exist_ok=True)
        with self.path.open("a") as f:
            f.write(json.dumps(entry) + "\n")
        return entry["client_id"]

    def set_outcome(self, client_id, outcome):
        entries = self._read()
        for e in entries:
            if e.get("client_id") == client_id:
                e["outcome"] = outcome
        self._write(entries)

    def sync(self, api):
        """returns count synced. transport failure stops the sync and
        keeps the remainder; a decision response (even needs_borrow /
        hard_gated — the deploy already happened) counts as synced,
        because the ledger entry now exists."""
        entries = self._read()
        if not entries:
            return 0
        kept, synced = [], 0
        for i, entry in enumerate(entries):
            if "_corrupt_raw" in entry or "payload" not in entry:
                kept.append(entry)
                continue
            payload = dict(entry["payload"])
            payload["emergency"] = True
            try:
                status, body = api.call("POST", "/requests", payload)
            except ApiUnreachable:
                kept.extend(entries[i:])
                break
            if status >= 400 and extract_decision(body)[0] is None:
                kept.append(entry)
                continue
            synced += 1
            _, request_id, _ = extract_decision(body)
            if entry.get("outcome") and request_id:
                try:
                    api.call("POST", f"/requests/{request_id}/outcome", entry["outcome"])
                except ApiUnreachable:
                    note(f"pending sync: outcome for {request_id} did not land")
        self._write(kept)
        if synced:
            note(f"synced {synced} pending local request(s) to the ledger")
        return synced


# ------------------------------------------------------------------ registry

def load_registry(path):
    p = Path(path).expanduser()
    if not p.is_file():
        raise UsageError(f"registry not found: {p}")
    try:
        data = json.loads(p.read_text())
    except ValueError as e:
        raise UsageError(f"registry {p} is not valid json: {e}")
    projects = data.get("projects", data) if isinstance(data, dict) else data
    if isinstance(projects, list):
        projects = {e["slug"]: e for e in projects if isinstance(e, dict) and "slug" in e}
    if not isinstance(projects, dict):
        raise UsageError(f"registry {p}: no projects mapping")
    return projects


# -------------------------------------------------------------------- deploy

def parse_deployment(output):
    urls = re.findall(r"https://[^\s\"']+\.vercel\.app[^\s\"']*", output)
    ids = re.findall(r"\bdpl_[A-Za-z0-9]+\b", output)
    return (urls[-1].rstrip(").,") if urls else None,
            ids[-1] if ids else None)


def run_deploy(project, entry, environment, warnings):
    """returns (ok, deployment_url, deployment_id, error)."""
    source = entry.get("source_dir")
    source_dir = Path(source).expanduser() if source else None
    script = entry.get("deploy_script")
    if script:
        script_path = Path(script).expanduser()
        if not script_path.is_absolute():
            if source_dir is None:
                return False, None, None, f"deploy_script {script} but no source_dir in registry"
            script_path = source_dir / script_path
        if not script_path.is_file():
            return False, None, None, f"deploy script not found: {script_path}"
        cmd = [str(script_path)] if os.access(script_path, os.X_OK) else ["bash", str(script_path)]
        cwd = source_dir if source_dir and source_dir.is_dir() else script_path.parent
        note(f"running deploy script {script_path} (cwd {cwd})")
        return _run(cmd, cwd)

    deploy_set = entry.get("deploy_set")
    if not deploy_set or source_dir is None:
        return False, None, None, (
            f"registry entry for {project} has no deploy_script and no "
            f"deploy_set/source_dir; fill it in before deploying")
    if not source_dir.is_dir():
        return False, None, None, f"source_dir does not exist: {source_dir}"
    missing = [item for item in deploy_set if not (source_dir / item).exists()]
    if missing:
        return False, None, None, f"deploy_set items missing from {source_dir}: {missing}"

    # stage under ~/workspace, not /tmp: tmpfs filled mid-deploy on
    # dec 11 and took a hub deploy with it (see deploy-hub.sh).
    base = Path(os.environ.get("DEPLOY_BUDGET_TMPDIR",
                               "~/workspace/deploy-tmp")).expanduser()
    stage_parent = base / f"driver-{project}-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    stage = stage_parent / project  # temp dir named exactly the project
    try:
        stage.mkdir(parents=True)
        ignore = shutil.ignore_patterns(".git", "__pycache__", ".harness")
        for item in deploy_set:
            src, dst = source_dir / item, stage / item
            dst.parent.mkdir(parents=True, exist_ok=True)
            if src.is_dir():
                shutil.copytree(src, dst, ignore=ignore)
            else:
                shutil.copy2(src, dst)
        if ".vercel" not in deploy_set:
            link_src = None
            for cand in (source_dir, Path(entry["vercel_link_dir"]).expanduser()
                         if entry.get("vercel_link_dir") else None):
                if cand is not None and (cand / ".vercel").is_dir():
                    link_src = cand / ".vercel"
                    break
            if link_src:
                shutil.copytree(link_src, stage / ".vercel")
            else:
                warnings.append("no .vercel linkage found in source; vercel cli "
                                "will link by directory name under the ozmos scope")
                note("warning: " + warnings[-1])
        cli = Path(os.environ.get("VERCEL_CLI", DEFAULT_VERCEL_CLI)).expanduser()
        if not cli.is_file():
            return False, None, None, f"vercel cli not found: {cli}"
        cmd = [str(cli), "deploy", "--yes", "--scope", "ozmos"]
        if environment == "production":
            cmd.insert(2, "--prod")
        note(f"clean-copy deploy of {project}: {len(deploy_set)} item(s) staged at {stage}")
        return _run(cmd, stage)
    finally:
        shutil.rmtree(stage_parent, ignore_errors=True)


def _run(cmd, cwd):
    try:
        proc = subprocess.run(cmd, cwd=str(cwd), stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True)
    except OSError as e:
        return False, None, None, f"could not run {cmd[0]}: {e}"
    if proc.stdout:
        print(proc.stdout, file=sys.stderr, end="" if proc.stdout.endswith("\n") else "\n")
    url, dep_id = parse_deployment(proc.stdout or "")
    if proc.returncode != 0:
        return False, url, dep_id, f"deploy command exited {proc.returncode}: {' '.join(cmd)}"
    return True, url, dep_id, None


def verify_urls(urls):
    """curl-check equivalent: GET each url, 200 is live. retries a
    couple of times for propagation; attempts/delay via env."""
    attempts = max(1, int(os.environ.get("DEPLOY_BUDGET_VERIFY_ATTEMPTS", "3")))
    delay = float(os.environ.get("DEPLOY_BUDGET_VERIFY_DELAY", "2"))
    results = []
    for url in urls or []:
        status = None
        for attempt in range(attempts):
            if attempt:
                time.sleep(delay)
            req = urllib.request.Request(url, method="GET")
            req.add_header("user-agent", "deploy-budget-driver verify")
            try:
                with urllib.request.urlopen(req, timeout=15) as resp:
                    status = resp.status
                    resp.read(1024)
            except urllib.error.HTTPError as e:
                status = e.code
            except (urllib.error.URLError, OSError, TimeoutError):
                status = None
            if status == 200:
                break
        results.append({"url": url, "status": status, "ok": status == 200})
        note(f"verify {url} -> {status}")
    return results


# ------------------------------------------------------------------- dry run

def local_decision(state, project):
    """compute the would-be gate decision from a GET /budget state,
    as far as its shape allows. returns (decision, details); decision
    is 'unknown' when the state does not carry enough to decide."""
    if not isinstance(state, dict):
        return "unknown", {}
    s = state.get("state") if isinstance(state.get("state"), dict) else state
    rolling = _first(s, ["rolling_count", "vercel_count", "rolling_vercel_count",
                         "count_24h", "deployments_24h", "total_used"])
    limit = _first(s, ["hard_limit", "limit", "vercel_limit"]) or 100
    allotment = _first(s, ["allotment", "per_project_allotment"])
    details = {"rolling_count": rolling, "hard_limit": limit, "allotment": allotment,
               "next_slot_free": _first(s, ["next_slot_free", "next_slot_free_at"]),
               "reserve_remaining": _first(s, ["reserve_remaining", "reserve"])}
    if isinstance(rolling, (int, float)) and rolling >= limit:
        return "hard_gated", details

    raw_projects = s.get("projects") or s.get("per_project") or {}
    per = {}
    if isinstance(raw_projects, dict):
        per = {k: v for k, v in raw_projects.items() if isinstance(v, dict)}
    elif isinstance(raw_projects, list):
        for e in raw_projects:
            if isinstance(e, dict):
                name = _first(e, ["project", "name", "slug", "vercel_project"])
                if name:
                    per[name] = e

    def headroom(entry):
        h = _first(entry, ["headroom", "remaining"])
        if isinstance(h, (int, float)):
            return h
        used = _first(entry, ["used", "count", "deployments"])
        own = _first(entry, ["allotment"]) or allotment
        if isinstance(used, (int, float)) and isinstance(own, (int, float)):
            return own - used
        return None

    mine = per.get(project)
    if mine is not None:
        details["project_state"] = mine
        h = headroom(mine)
        if h is not None:
            if h > 0:
                return "approved", details
            donors = [(headroom(e), name) for name, e in per.items() if name != project]
            donors = [(h2, n) for h2, n in donors if h2 is not None and h2 > 0]
            if donors:
                details["proposed_donor"] = max(donors)[1]
            return "needs_borrow", details
    return "unknown", details


# ----------------------------------------------------------------------- cli

class Parser(argparse.ArgumentParser):
    def error(self, message):
        emit({"ok": False, "error": f"usage: {message}", "exit_code": EXIT_USAGE})
        self.print_usage(sys.stderr)
        sys.exit(EXIT_USAGE)


def build_parser():
    p = Parser(prog="deploy", description="deployment-budget driver (see docs/driver.md)")
    p.add_argument("project", help="registry slug, e.g. projects-hub")
    p.add_argument("--what", help="reason: what ships, concretely")
    p.add_argument("--why-prod", help="reason: why production now, why not batch/preview")
    p.add_argument("--verified", help="reason: what was actually checked before asking")
    p.add_argument("--requester", default=os.environ.get("DEPLOY_BUDGET_REQUESTER", "tacitus"),
                   help="chat/agent/cron name asking (default tacitus)")
    p.add_argument("--environment", choices=["production", "preview"], default="production")
    p.add_argument("--borrow-from", help="donor project (oz-confirmed borrow)")
    p.add_argument("--justification", help="oz's justification, verbatim (borrow/reserve/emergency)")
    p.add_argument("--confirmed", action="store_true",
                   help="oz explicitly confirmed the borrow")
    p.add_argument("--dry-run", action="store_true",
                   help="create no request, deploy nothing, print the would-be decision")
    p.add_argument("--emergency", action="store_true",
                   help="deploy even if the api is unreachable (needs --justification)")
    p.add_argument("--no-deploy", action="store_true",
                   help="record the request only; do not execute the deploy")
    mode = p.add_mutually_exclusive_group()
    mode.add_argument("--shadow", action="store_true", help="record + report, never block (default)")
    mode.add_argument("--gate", action="store_true", help="block on needs_borrow/hard_gated/api-down")
    p.add_argument("--registry", default=os.environ.get(
        "DEPLOY_BUDGET_REGISTRY",
        str(Path(__file__).resolve().parent.parent / "registry.json")),
        help="registry.json path (default: repo root)")
    return p


def validate(args):
    missing = [flag for flag, val in
               [("--what", args.what), ("--why-prod", args.why_prod),
                ("--verified", args.verified)]
               if not (val and val.strip())]
    if missing:
        raise UsageError("missing reason field(s): " + ", ".join(missing) +
                         " — a request that cannot fill all three is a deploy "
                         "that should not happen")
    if args.borrow_from and not (args.justification and args.justification.strip()):
        raise UsageError("--borrow-from requires --justification (oz's words, verbatim)")
    if args.borrow_from and not args.confirmed:
        raise UsageError("--borrow-from requires --confirmed (oz's explicit confirmation)")
    if args.confirmed and not args.borrow_from:
        raise UsageError("--confirmed without --borrow-from confirms nothing")
    if args.emergency and not (args.justification and args.justification.strip()):
        raise UsageError("--emergency requires --justification")


def resolve_mode(args):
    if args.gate:
        return "gate"
    if args.shadow:
        return "shadow"
    env = os.environ.get("DEPLOY_BUDGET_MODE", "shadow").strip().lower()
    if env not in ("shadow", "gate"):
        raise UsageError(f"DEPLOY_BUDGET_MODE must be shadow or gate, got {env!r}")
    return env


def load_token():
    token = os.environ.get("BUDGET_TOKEN")
    if token:
        return token.strip()
    path = Path(os.environ.get("DEPLOY_BUDGET_TOKEN_FILE",
                               "~/.config/deploy-budget/token")).expanduser()
    if path.is_file():
        return path.read_text().strip() or None
    return None


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv and argv[0] == "deploy":
        argv = argv[1:]
    args = build_parser().parse_args(argv)
    result = {"project": args.project, "requester": args.requester,
              "environment": args.environment, "warnings": []}
    try:
        validate(args)
        mode = resolve_mode(args)
        result["mode"] = mode
        registry = load_registry(args.registry)
        entry = registry.get(args.project)
        if entry is None:
            raise UsageError(f"unknown project {args.project!r}; registry has "
                             f"{len(registry)} projects: {', '.join(sorted(registry))}")
    except UsageError as e:
        result.update(ok=False, error=str(e), exit_code=EXIT_USAGE)
        emit(result)
        return EXIT_USAGE

    api = Api(os.environ.get("BUDGET_API_URL", DEFAULT_API_URL), load_token(),
              float(os.environ.get("BUDGET_API_TIMEOUT", "10")))
    pending = PendingLog(os.environ.get(
        "DEPLOY_BUDGET_PENDING_FILE", "~/.local/state/deploy-budget/pending.jsonl"))
    warnings = result["warnings"]

    # ------------------------------------------------------------ dry run
    if args.dry_run:
        result["dry_run"] = True
        try:
            _, state = api.call("GET", "")
            decision, details = local_decision(state, args.project)
            result.update(decision=decision, state=state, **{
                k: v for k, v in details.items() if v is not None})
            if decision == "unknown":
                warnings.append("state did not carry enough to compute a local "
                                "decision; reporting state only, no request created")
        except ApiUnreachable as e:
            result.update(decision="unknown", state=None)
            warnings.append(f"{e}; no request created, nothing deployed")
        result.update(ok=True, deployed=False, exit_code=EXIT_OK)
        emit(result)
        return EXIT_OK

    # ------------------------------------------------- sync pending first
    try:
        result["pending_synced"] = pending.sync(api)
    except Exception as e:  # sync must never block the deploy itself
        warnings.append(f"pending sync failed: {e}")
        result["pending_synced"] = 0

    payload = {
        "project": args.project,
        "vercel_project": entry.get("vercel_project") or args.project,
        "environment": args.environment,
        "requester": args.requester,
        "reason_what": args.what.strip(),
        "reason_why_prod": args.why_prod.strip(),
        "reason_verified": args.verified.strip(),
    }
    if args.justification:
        payload["justification"] = args.justification
    if args.emergency:
        payload["emergency"] = True

    decision, request_id, details = None, None, {}
    api_down = False
    try:
        status, body = api.call("POST", "/requests", payload)
        decision, request_id, details = extract_decision(body)
        if decision is None and status >= 400:
            raise ApiRejected(f"api refused the request (http {status}): {body}")
        # borrow resubmission: attach donor + justification + confirmation
        if decision == "needs_borrow" and args.borrow_from and request_id:
            bstatus, bbody = api.call("POST", f"/requests/{request_id}/borrow", {
                "donor": args.borrow_from,
                "borrow_from": args.borrow_from,
                "justification": args.justification,
                "confirmed": True,
                "confirmed_by": "oz",
            })
            bdecision, bid, bdetails = extract_decision(bbody)
            if bdecision is None and bstatus >= 400:
                raise ApiRejected(f"api refused the borrow (http {bstatus}): {bbody}")
            decision = bdecision or decision
            request_id = bid or request_id
            details = {**details, **{k: v for k, v in bdetails.items() if v is not None}}
            result["borrow"] = {"donor": args.borrow_from, "decision": decision}
        elif args.borrow_from and decision == "approved":
            warnings.append("borrow flags supplied but the request was approved "
                            "on its own allotment; no borrow recorded")
    except ApiRejected as e:
        result.update(ok=False, error=str(e), exit_code=EXIT_USAGE)
        emit(result)
        return EXIT_USAGE
    except ApiUnreachable as e:
        api_down = True
        warnings.append(str(e))
        note(f"warning: {e}")

    result.update(decision=decision, request_id=request_id,
                  charge=details.get("charge"),
                  proposed_donor=details.get("proposed_donor"),
                  next_slot_free=details.get("next_slot_free"))

    # ------------------------------------------------------------ gating
    blocked = None
    if api_down:
        if mode == "gate" and not args.emergency:
            blocked = (EXIT_API, "api unreachable and gate mode is on; not deploying "
                                 "(--emergency with a justification overrides)")
        else:
            warnings.append("api unreachable: deploying anyway "
                            f"({'emergency' if args.emergency else 'shadow mode'}), "
                            "request logged locally for later sync")
            note("warning: " + warnings[-1])
    elif decision is None:
        if mode == "gate":
            blocked = (EXIT_API, "api response carried no recognizable gate "
                                 "decision; gate mode fails closed")
        else:
            warnings.append("api response carried no recognizable gate decision; "
                            "shadow mode continues")
            note("warning: " + warnings[-1])
    elif decision == "needs_borrow":
        if mode == "gate":
            blocked = (EXIT_BORROW,
                       f"needs_borrow: {args.project} is out of allotment; proposed "
                       f"donor {details.get('proposed_donor')!r}. bring the "
                       "justification prompt to oz and resubmit with --borrow-from, "
                       "--justification, --confirmed")
        else:
            warnings.append(f"needs_borrow (proposed donor "
                            f"{details.get('proposed_donor')!r}): shadow mode "
                            "continues to deploy; borrow need recorded in outcome")
            note("warning: " + warnings[-1])
    elif decision == "hard_gated":
        if mode == "gate":
            blocked = (EXIT_HARD,
                       f"hard_gated: rolling vercel count is at the limit; next "
                       f"slot free at {details.get('next_slot_free')}")
        else:
            warnings.append(f"hard_gated (next slot free "
                            f"{details.get('next_slot_free')}): SHADOW MODE "
                            "CONTINUES TO DEPLOY ANYWAY")
            note("WARNING: " + warnings[-1])

    if blocked:
        code, why = blocked
        result.update(ok=False, deployed=False, error=why, exit_code=code)
        emit(result)
        return code

    # ------------------------------------------- local log when api is down
    pending_id = None
    if api_down:
        pending_id = pending.append(payload, mode)
        result["pending_logged"] = True

    # ------------------------------------------------------------- deploy
    outcome = {"status": None, "outcome": None, "deployment_id": None,
               "deployment_url": None, "verified_live": False,
               "note": "; ".join(warnings) or None}
    exit_code = EXIT_OK
    if args.no_deploy:
        result.update(deployed=False, no_deploy=True)
        outcome.update(status="requested-only", outcome="shadow" if mode == "shadow" else "not-deployed")
        note("--no-deploy: request recorded only, deploy not executed")
    else:
        ok, url, dep_id, error = run_deploy(args.project, entry, args.environment, warnings)
        outcome.update(deployment_url=url, deployment_id=dep_id)
        result.update(deployed=ok, deployment_url=url, deployment_id=dep_id)
        if ok:
            checks = verify_urls(entry.get("verify_urls"))
            result["verify"] = checks
            verified = bool(checks) and all(c["ok"] for c in checks)
            result["verified_live"] = verified
            outcome.update(status="deployed", outcome="ready", verified_live=verified)
            if checks and not verified:
                warnings.append("deploy succeeded but verify checks did not all "
                                "return 200; verified_live=false")
                note("warning: " + warnings[-1])
        else:
            result["error"] = error
            outcome.update(status="failed", outcome="error")
            exit_code = EXIT_DEPLOY
            note(f"deploy failed: {error}")
    outcome["note"] = "; ".join(warnings) or None
    result["outcome"] = outcome

    # ------------------------------------------------------ record outcome
    if pending_id:
        pending.set_outcome(pending_id, outcome)
        result["outcome_recorded"] = False
        result["outcome_pending_sync"] = True
    elif request_id:
        try:
            api.call("POST", f"/requests/{request_id}/outcome", outcome)
            result["outcome_recorded"] = True
        except ApiUnreachable as e:
            result["outcome_recorded"] = False
            warnings.append(f"outcome did not land: {e}")
            note("warning: " + warnings[-1])
    else:
        result["outcome_recorded"] = False

    result.update(ok=exit_code == EXIT_OK, exit_code=exit_code)
    emit(result)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
