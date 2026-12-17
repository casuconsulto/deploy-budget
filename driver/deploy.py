#!/usr/bin/env python3
"""deployment driver: the only sanctioned deploy path, prod,
preview, and service alike (oz, dec 11 2026 ~23:25 cst).

manifest-only (oz, dec 11 2026 ~23:54 cst): no per-project
deployment scripts, just deployment manifests. registry entries
are declarative manifests (manifest_version 1, see
docs/driver.md); this driver is the only executor. a manifest
carrying a *_script key, a shell-string build command, or an
unknown channel/mode is refused with exit 6 naming the field.
build steps are argv lists, never shell strings.

usage:
    deploy.py [deploy] <project> [--channel prod|preview|service] \
        --what "..." --why-prod "..." --verified "..." \
        [--requester <name>] [--as <identity>] \
        [--borrow-from <project> --justification "..." --confirmed] \
        [--dry-run] [--emergency --justification "..."] \
        [--shadow | --gate] [--no-deploy]

deploy tokens: every deployment mints a unique token
(`<label>-<128-bit base32>`), records it in the ledger at
request time, injects it into the artifact as `/.deploy-token`,
and is only successful when that exact token is fetched back
from the live surface (canonical host for prod,
<label>.preview.casuconsulto.click for preview). token mismatch
or absence = outcome unverified, exit 7 — however green the
deploy command looked. the token is a public
proof-of-deployment nonce, not a credential; it grants nothing.

reads the project registry (registry.json at the repo root, or
$DEPLOY_BUDGET_REGISTRY / --registry), validates the project's
manifest, creates a ledger request through the budget api
($BUDGET_API_URL, default https://api.casuconsulto.click/budget;
bearer token from $BUDGET_TOKEN or
~/.config/deploy-budget/token), then executes the manifest:
prod = clean copy of deploy_set plus .vercel linkage staged in a
temp dir named exactly the project, deployed with the vercel
cli (budgeted); preview = staged set rsynced to the cloudzy
preview environment, generic or a manifest-described preview
service (unbudgeted); service = a systemd service synced,
env-assembled, unit-installed, and caddy-routed on its box from
the manifest's service spec (unbudgeted).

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

acting-tier enforcement (agent-onboarding spec 9, oz dec 14 2026):
--as <identity> declares who is acting (default tacitus). oz/tacitus
are exempt by standing authority and the default path is unchanged.
any other identity (agent:<name>, human:<name>, ...) deploying to
preview must hold a live preview-deploy grant scoped to exactly
that project slug, checked mechanically against the operator-repo
grants log (agent-onboarding tools/authority_lib.enforce; logs via
$AGENT_ONBOARDING_GRANTS_LOG / $AGENT_ONBOARDING_AUDIT_LOG /
$AGENT_ONBOARDING_OPERATOR_DIR, default
~/workspace/agent-onboarding-operator; tools dir via
$AGENT_ONBOARDING_TOOLS). prod and service channels refuse
non-operator identities always (oz-approved capabilities; the
operator executes). refusals exit 8, deploy nothing, and are
audit-logged; completed agent deploys audit-log ok/failed. logs or
tooling unreachable for a non-operator identity fails closed.
"""

import argparse
import json
import os
import base64
import re
import secrets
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
EXIT_OK, EXIT_BORROW, EXIT_HARD, EXIT_API, EXIT_DEPLOY, EXIT_USAGE, \
    EXIT_TOKEN, EXIT_AUTHORITY = 0, 2, 3, 4, 5, 6, 7, 8
PREVIEW_SSH_HOST = "tacitus@cloud.casuconsulto.click"
PREVIEW_SSH_KEY = "/home/hatch/.ssh/id_ed25519"


def note(msg):
    print(f"deploy-driver: {msg}", file=sys.stderr)


def emit(obj):
    print(json.dumps(obj, indent=2, sort_keys=True))


class UsageError(Exception):
    pass


# ------------------------------------------------- acting-tier enforcement
# see docstring. default identity tacitus never touches this code
# beyond the exempt check, so the standing deploy path is unchanged.

OPERATOR_IDENTITIES = {"oz", "tacitus"}


def _authority_lib():
    """import agent-onboarding authority_lib, or raise."""
    import importlib.util
    tools = Path(os.environ.get(
        "AGENT_ONBOARDING_TOOLS",
        "~/workspace/agent-onboarding/tools")).expanduser()
    spec = importlib.util.spec_from_file_location(
        "agent_onboarding_authority_lib", tools / "authority_lib.py")
    if spec is None or spec.loader is None:
        raise ImportError(f"no authority_lib at {tools}")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def _audit_fallback(identity, capability, action, target, result,
                    grant_id, detail):
    """audit append without authority_lib (tooling unreachable).
    best-effort: the refusal stands whether this lands or not."""
    try:
        base = Path(os.environ.get(
            "AGENT_ONBOARDING_OPERATOR_DIR",
            "~/workspace/agent-onboarding-operator")).expanduser()
        path = Path(os.environ.get(
            "AGENT_ONBOARDING_AUDIT_LOG",
            base / "audit" / "audit.log")).expanduser()
        path.parent.mkdir(parents=True, exist_ok=True)
        ev = {"at": datetime.now(timezone.utc).strftime(
                  "%Y-%m-%dT%H:%M:%SZ"),
              "agent": identity, "capability": capability,
              "action": action, "target": target, "result": result,
              "grant_id": grant_id, "detail": detail}
        with path.open("a") as f:
            f.write(json.dumps(ev, sort_keys=True) + "\n")
    except Exception:
        pass


def enforce_agent_deploy(identity, channel, project):
    """(ok, grant_id, reason). operators exempt; preview needs a
    live preview-deploy grant for this slug; prod/service refuse
    non-operators always. refusals audit-logged here."""
    if identity in OPERATOR_IDENTITIES:
        return True, None, f"{identity} exempt by standing authority"
    capability = "preview-deploy" if channel == "preview" \
        else "prod-deploy"
    try:
        al = _authority_lib()
    except Exception as exc:
        why = (f"authority tooling unreachable ({exc}); "
               "failing closed for non-operator identity")
        _audit_fallback(identity, capability, "deploy", project,
                        "refused", None, why)
        return False, None, why
    if channel != "preview":
        why = (f"{channel} channel is oz-approved; non-operator "
               f"identity {identity} refused always (operator "
               "executes when oz approves)")
        try:
            al.audit_outcome(identity, capability, "deploy", project,
                             "refused", None, why)
        except Exception as exc:
            why = f"{why}; audit append also failed: {exc}"
        return False, None, why
    return al.enforce(identity, "preview-deploy", project, "deploy",
                      project)


def audit_agent_outcome(identity, channel, project, result,
                        grant_id, detail):
    """completion audit for an allowed non-operator deploy."""
    if identity in OPERATOR_IDENTITIES:
        return
    capability = "preview-deploy" if channel == "preview" \
        else "prod-deploy"
    try:
        _authority_lib().audit_outcome(
            identity, capability, "deploy", project, result,
            grant_id, detail)
    except Exception as exc:
        _audit_fallback(identity, capability, "deploy", project,
                        result, grant_id,
                        f"{detail}; audit via fallback ({exc})")


# ------------------------------------------------- switch target check
# oz dec 13 2026: before deploying, check which mode canonical is
# switched to and deploy to that one. wrong-target deploys (prod
# while switch=preview, or preview while switch=prod) warn loudly;
# interactive runs get offered the correct target, agent/non-tty
# runs refuse unless --force-target (or --hotfix/--emergency).

def deploy_target_env(project, channel):
    """which environment this deploy actually lands on."""
    if channel == "preview":
        return "preview"
    if channel == "service" and project.endswith("-preview"):
        return "preview"
    return "prod"


def switch_slug_for(project, registry):
    """budget switch slug: explicit manifest switch_slug wins
    (registry name != switch slug for renoise-tracker/trackist,
    player/tunes, gigglebitch/glitch, ...); preview sibling
    instances (ransom-preview) map to their canonical slug."""
    entry = registry.get(project) or {}
    if entry.get("switch_slug"):
        return entry["switch_slug"]
    if project.endswith("-preview") and \
            project[:-len("-preview")] in registry:
        base = project[:-len("-preview")]
        return (registry.get(base) or {}).get("switch_slug") or base
    return project


def fetch_switch_mode(slug, api_base=None):
    """GET /switch/<slug>/mode; None when unreachable (fail-open)."""
    base = (api_base or os.environ.get("BUDGET_API_URL")
            or DEFAULT_API_URL).rstrip("/")
    try:
        with urllib.request.urlopen(
                f"{base}/switch/{slug}/mode", timeout=5) as r:
            mode = json.loads(r.read()).get("mode")
        return mode if mode in ("prod", "preview") else None
    except Exception:
        return None


def switch_target_check(project, channel, registry, fetch=None):
    """returns dict: {switch_slug, switch_mode, target_env, match,
    suggestion} — suggestion is (project, channel) for correct
    target when mismatched, else None."""
    slug = switch_slug_for(project, registry)
    mode = (fetch or fetch_switch_mode)(slug)
    target = deploy_target_env(project, channel)
    out = {"switch_slug": slug, "switch_mode": mode,
           "target_env": target, "match": None, "suggestion": None}
    if mode is None:
        return out
    out["match"] = (mode == target)
    if not out["match"]:
        # suggestion names a registry project, never the switch
        # slug (they differ: renoise-tracker vs trackist)
        if mode == "preview":
            sib = project + "-preview"
            out["suggestion"] = ((sib, "service") if sib in registry
                                 else (project, "preview"))
        else:
            base = (project[:-len("-preview")]
                    if project.endswith("-preview")
                    and project[:-len("-preview")] in registry
                    else project)
            out["suggestion"] = (base,
                                 "service" if channel == "service"
                                 else "prod")
    return out


class ApiUnreachable(Exception):
    """transport failure, auth failure, or 5xx: no decision was made."""


class ApiRejected(Exception):
    """the api understood and refused the request itself (4xx, no
    decision). carries status/body so the bootstrap path can tell
    a channel rejection (old api, pre-service-channel) from a
    real refusal."""

    def __init__(self, message, status=None, body=None):
        super().__init__(message)
        self.status = status
        self.body = body or {}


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


# ---------------------------------------------------------------- api client

class Api:
    def __init__(self, base, token, timeout):
        self.base = base.rstrip("/")
        self.token = token
        self.timeout = timeout

    def call(self, method, path, payload=None):
        """returns (http_status, parsed_json_dict). raises ApiUnreachable
        on transport/auth/5xx failure; a 4xx with a json body is returned
        to the caller, because needs_borrow may arrive as a 409.

        curl transport via driver/api_transport.py (shared with
        ingest.py): the vm egress proxy intermittently truncates
        large urllib responses (IncompleteRead, proven live dec 12
        + dec 14 2026; curl clean). token rides stdin config, body
        a temp file; neither ever argv. GETs retry on transport
        failure; POSTs never blind-retry — a lost response may
        have landed; deploy-token dedupe handles those."""
        data = json.dumps(payload).encode() \
            if payload is not None else None
        headers = [("content-type", "application/json"),
                   ("user-agent", "deploy-budget-driver")]
        if self.token:
            headers.append(("authorization",
                            f"Bearer {self.token}"))
        transport = _api_transport()
        attempts = 3 if method == "GET" else 1
        last_error = None
        for _ in range(attempts):
            try:
                status, body = transport.curl_call(
                    method, path, self.base + path, headers, data,
                    self.timeout, redact=self.token or None,
                    body_prefix="deploy-body-")
            except transport.TransportError as exc:
                last_error = exc
                continue
            parsed = _parse_json(body)
            if status in (401, 403) or status >= 500:
                raise ApiUnreachable(
                    f"api http {status} on {method} {path}: "
                    f"{parsed}")
            return status, parsed
        raise ApiUnreachable(str(last_error))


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


def find_ledger_by_token(api, project, token):
    """request id of the ledger entry carrying this deploy token,
    or None. a lost response (proven live dec 12 2026: caddy
    pooled connection to the pre-restart process closed the
    retry) must not double-record: the token is the identity."""
    if not token:
        return None
    try:
        _, body = api.call(
            "GET", f"/ledger?project={project}&limit=50")
    except ApiUnreachable:
        return None
    for row in body.get("entries") or []:
        if row.get("deploy_token") == token:
            return row.get("id")
    return None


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

    def remove(self, client_id):
        self._write([e for e in self._read()
                     if e.get("client_id") != client_id])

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
            request_id = find_ledger_by_token(
                api, payload.get("project"),
                payload.get("deploy_token"))
            if request_id:
                synced += 1
            else:
                try:
                    status, body = api.call(
                        "POST", "/requests", payload)
                except ApiUnreachable:
                    # response may be lost while the entry
                    # landed; check by token before keeping
                    request_id = find_ledger_by_token(
                        api, payload.get("project"),
                        payload.get("deploy_token"))
                    if not request_id:
                        kept.extend(entries[i:])
                        break
                    synced += 1
                else:
                    if status >= 400 and \
                            extract_decision(body)[0] is None:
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


# ------------------------------------------------------- manifest schema
#
# registry entries are deployment manifests (manifest_version 1).
# declarative only: what to stage/sync, where it goes, which unit
# and caddy handles it needs, how to verify it. build steps are
# argv lists. anything that smells like a per-project deployment
# script is refused here, before the api is touched (oz, dec 11
# 2026 ~23:54 cst: "no per project deployment scripts, just
# deployment manifests").

MANIFEST_VERSION = 1
MANIFEST_CHANNELS = ("prod", "preview", "service")
PREVIEW_MODES = ("generic", "service", "manual", "shim")
ENTRY_KEYS = frozenset({
    "manifest_version", "label", "channels", "vercel_project",
    "source_dir", "vercel_link_dir", "build", "deploy_set",
    "preview_set", "root_directory",
    "forbidden_items", "verify_urls", "verify_checks",
    "canonical_host", "preview_label", "preview_host", "switch_slug",
    "preview_mode", "preview_verify_urls",
    "preview_verify_checks", "preview_service", "service",
    "notes",
})
PREVIEW_SERVICE_KEYS = frozenset({
    "ssh_host", "ssh_key", "ssh_options", "remote_dir",
    "dist_subdir", "build", "stage_mode", "stage_items",
    "stage_excludes",
    "server_file", "server_dst", "unit", "caddy",
    "verify_urls", "verify_checks",
})
SERVICE_KEYS = frozenset({
    "ssh_host", "ssh_key", "ssh_options", "remote_dir", "mkdirs",
    "build", "sync_sets", "env_files", "env_from_remote",
    "env_header", "remote_steps", "cron", "unit",
    "unit_file", "caddy", "health_urls", "health_checks",
    "verify_urls", "verify_checks", "token_verify_base",
    "token_path",
})
UNIT_KEYS = frozenset({
    "name", "description", "user", "working_directory",
    "exec_start", "restart", "environment", "environment_file",
    "after", "wanted_by", "install", "enable", "restart_service",
    "restart_sec", "sudo",
})
CADDY_KEYS = frozenset({
    "site", "handles", "snippets", "path", "validate", "reload",
    "sudo", "validate_sudo", "reload_sudo",
})


def _manifest_error(project, field, why):
    raise UsageError(
        f"manifest for {project}: field {field!r} {why}; "
        f"manifests are declarative only — no per-project "
        f"deployment scripts (see docs/driver.md)")


def _reject_script_keys(project, obj, path=""):
    """Any *_script key with a non-null value, at any depth."""
    if isinstance(obj, dict):
        for key, value in obj.items():
            field = f"{path}.{key}" if path else key
            if (key == "script" or key.endswith("_script")) \
                    and value is not None:
                _manifest_error(
                    project, field,
                    "is a deployment script; express it in the "
                    "manifest instead")
            _reject_script_keys(project, value, field)
    elif isinstance(obj, list):
        for i, value in enumerate(obj):
            _reject_script_keys(project, value, f"{path}[{i}]")


def _check_str_list(project, entry, field, value):
    if value is None:
        return
    if not isinstance(value, list) or not all(
            isinstance(v, str) and v for v in value):
        _manifest_error(project, field,
                        "must be a list of non-empty strings")


def _check_argv_list(project, field, value):
    """Build/validate/reload commands: list of argv lists."""
    if value is None:
        return
    if isinstance(value, str):
        _manifest_error(
            project, field,
            "is a shell string; build steps are argv lists, "
            "e.g. [[\"python3\", \"build.py\"]]")
    if not isinstance(value, list) or not all(
            isinstance(argv, list) and argv and all(
                isinstance(a, str) and a for a in argv)
            for argv in value):
        _manifest_error(
            project, field,
            "must be a list of argv lists, "
            "e.g. [[\"python3\", \"build.py\"]]")


def _check_argv(project, field, value):
    if value is None:
        return
    if isinstance(value, str) or not isinstance(value, list) \
            or not value or not all(
                isinstance(a, str) and a for a in value):
        _manifest_error(project, field,
                        "must be an argv list, not a shell string")


def _check_keys(project, field, spec, allowed):
    if not isinstance(spec, dict):
        _manifest_error(project, field, "must be an object")
    unknown = sorted(set(spec) - allowed)
    if unknown:
        _manifest_error(project, f"{field}.{unknown[0]}",
                        "is not in the manifest schema")


def _validate_unit(project, field, unit):
    if unit is None:
        return
    _check_keys(project, field, unit, UNIT_KEYS)
    if not unit.get("name"):
        _manifest_error(project, f"{field}.name", "is required")
    _check_argv(project, f"{field}.exec_start",
                unit.get("exec_start"))
    if unit.get("install", True) and not unit.get("exec_start"):
        _manifest_error(
            project, f"{field}.exec_start",
            "is required when the unit is installed; use "
            "install=false for a restart-only unit")


def _validate_caddy(project, field, caddy):
    if caddy is None:
        return
    _check_keys(project, field, caddy, CADDY_KEYS)
    for i, handle in enumerate(caddy.get("handles") or []):
        if not isinstance(handle, dict) or not handle.get("path") \
                or not handle.get("upstream"):
            _manifest_error(
                project, f"{field}.handles[{i}]",
                "needs path and upstream")
        if set(handle) - {"path", "upstream", "comment"}:
            _manifest_error(
                project, f"{field}.handles[{i}]",
                "has keys outside {path, upstream, comment}")
    if caddy.get("handles") and not caddy.get("site"):
        _manifest_error(project, f"{field}.site",
                        "is required with handles (anchor site)")
    for i, snippet in enumerate(caddy.get("snippets") or []):
        if not isinstance(snippet, dict) \
                or not snippet.get("marker") \
                or not snippet.get("anchor") \
                or not snippet.get("text"):
            _manifest_error(
                project, f"{field}.snippets[{i}]",
                "needs marker, anchor, and text")
        if snippet.get("position", "before") not in (
                "before", "after"):
            _manifest_error(
                project, f"{field}.snippets[{i}].position",
                "must be before or after")
    _check_argv(project, f"{field}.validate",
                caddy.get("validate"))
    _check_argv(project, f"{field}.reload", caddy.get("reload"))


def _validate_checks(project, field, checks):
    if checks is None:
        return
    if not isinstance(checks, list):
        _manifest_error(project, field, "must be a list")
    for i, check in enumerate(checks):
        if not isinstance(check, dict) or not check.get("url"):
            _manifest_error(project, f"{field}[{i}]",
                            "needs a url")
        if set(check) - {"url", "expect_status", "contains",
                         "auth"}:
            _manifest_error(
                project, f"{field}[{i}]",
                "has keys outside {url, expect_status, "
                "contains, auth}")
        _check_str_list(project, check, f"{field}[{i}].contains",
                        check.get("contains"))


def validate_manifest(project, entry, channel=None):
    """Enforce the manifest schema for one registry entry.

    Raises UsageError (exit 6) naming the offending field.
    Returns the entry unchanged when valid.
    """
    if not isinstance(entry, dict):
        _manifest_error(project, "(entry)", "must be an object")
    _reject_script_keys(project, entry)
    unknown = sorted(set(entry) - ENTRY_KEYS)
    if unknown:
        _manifest_error(project, unknown[0],
                        "is not in the manifest schema")
    version = entry.get("manifest_version", MANIFEST_VERSION)
    if version != MANIFEST_VERSION:
        _manifest_error(
            project, "manifest_version",
            f"is {version!r}; this driver speaks "
            f"manifest_version {MANIFEST_VERSION}")
    channels = entry.get("channels")
    if channels is not None:
        if not isinstance(channels, list) or not channels or \
                any(c not in MANIFEST_CHANNELS for c in channels):
            _manifest_error(
                project, "channels",
                f"must be a non-empty subset of "
                f"{list(MANIFEST_CHANNELS)}")
        if channel and channel not in channels:
            _manifest_error(
                project, "channels",
                f"does not include {channel!r} "
                f"(manifest channels: {channels})")
    _check_argv_list(project, "build", entry.get("build"))
    for field in ("deploy_set", "preview_set", "forbidden_items",
                  "verify_urls",
                  "preview_verify_urls"):
        _check_str_list(project, entry, field, entry.get(field))
    _validate_checks(project, "verify_checks",
                     entry.get("verify_checks"))
    _validate_checks(project, "preview_verify_checks",
                     entry.get("preview_verify_checks"))
    root_directory = entry.get("root_directory")
    if root_directory is not None and (
            not isinstance(root_directory, str)
            or not root_directory
            or "/" in root_directory
            or root_directory in (".", "..")):
        _manifest_error(
            project, "root_directory",
            "must be a single directory name (vercel project "
            "rootDirectory, e.g. 'dist')")
    both = set(entry.get("deploy_set") or []) & \
        set(entry.get("forbidden_items") or [])
    if both:
        _manifest_error(
            project, "forbidden_items",
            f"overlaps deploy_set: {sorted(both)}")
    mode = entry.get("preview_mode") or "generic"
    if mode not in PREVIEW_MODES:
        _manifest_error(
            project, "preview_mode",
            f"is {mode!r}; must be one of {list(PREVIEW_MODES)}")
    preview_service = entry.get("preview_service")
    if mode in ("service", "shim") and not preview_service:
        _manifest_error(
            project, "preview_service",
            f"is required for preview_mode={mode!r}; a legacy "
            f"shim without a manifest spec is refused, not run")
    if preview_service is not None:
        _check_keys(project, "preview_service", preview_service,
                    PREVIEW_SERVICE_KEYS)
        _check_argv_list(project, "preview_service.build",
                         preview_service.get("build"))
        if preview_service.get("stage_mode") not in (
                None, "items", "source", "deploy_set"):
            _manifest_error(
                project, "preview_service.stage_mode",
                "must be items, source, or deploy_set")
        _check_str_list(project, preview_service,
                        "preview_service.stage_items",
                        preview_service.get("stage_items"))
        _check_str_list(project, preview_service,
                        "preview_service.stage_excludes",
                        preview_service.get("stage_excludes"))
        _check_str_list(project, preview_service,
                        "preview_service.ssh_options",
                        preview_service.get("ssh_options"))
        _validate_unit(project, "preview_service.unit",
                       preview_service.get("unit"))
        _validate_caddy(project, "preview_service.caddy",
                        preview_service.get("caddy"))
        _validate_checks(project, "preview_service.verify_checks",
                         preview_service.get("verify_checks"))
    service = entry.get("service")
    if channel == "service" and not service:
        _manifest_error(
            project, "service",
            "spec is required for --channel service")
    if service is not None:
        _check_keys(project, "service", service, SERVICE_KEYS)
        for required in ("ssh_host", "remote_dir",
                         "token_verify_base"):
            if not service.get(required):
                _manifest_error(project, f"service.{required}",
                                "is required")
        if not str(service["remote_dir"]).startswith("/"):
            _manifest_error(project, "service.remote_dir",
                            "must be an absolute path")
        _check_argv_list(project, "service.build",
                         service.get("build"))
        _check_str_list(project, service, "service.ssh_options",
                        service.get("ssh_options"))
        _check_str_list(project, service, "service.mkdirs",
                        service.get("mkdirs"))
        _check_str_list(project, service, "service.health_urls",
                        service.get("health_urls"))
        _validate_checks(project, "service.health_checks",
                         service.get("health_checks"))
        _validate_checks(project, "service.verify_checks",
                         service.get("verify_checks"))
        for i, sync in enumerate(service.get("sync_sets") or []):
            if not isinstance(sync, dict) or not sync.get("src"):
                _manifest_error(
                    project, f"service.sync_sets[{i}]",
                    "needs src")
            if set(sync) - {"src", "dst", "delete", "excludes"}:
                _manifest_error(
                    project, f"service.sync_sets[{i}]",
                    "has keys outside {src, dst, delete, "
                    "excludes}")
            _check_str_list(
                project, sync,
                f"service.sync_sets[{i}].excludes",
                sync.get("excludes"))
        for i, env_file in enumerate(
                service.get("env_files") or []):
            if not isinstance(env_file, dict) \
                    or not env_file.get("local") \
                    or not env_file.get("env_var"):
                _manifest_error(
                    project, f"service.env_files[{i}]",
                    "needs local and env_var")
            if set(env_file) - {"local", "env_var", "required",
                                "generate_if_absent"}:
                _manifest_error(
                    project, f"service.env_files[{i}]",
                    "has keys outside {local, env_var, "
                    "required, generate_if_absent}")
        for i, remote_env in enumerate(
                service.get("env_from_remote") or []):
            if not isinstance(remote_env, dict) \
                    or not remote_env.get("remote_env_file") \
                    or not isinstance(remote_env.get("vars"), dict) \
                    or not remote_env["vars"] or not all(
                        isinstance(k, str) and k and
                        isinstance(v, str) and v
                        for k, v in remote_env["vars"].items()):
                _manifest_error(
                    project, f"service.env_from_remote[{i}]",
                    "needs remote_env_file and a non-empty vars "
                    "rename map {target: source}")
            if set(remote_env) - {"remote_env_file", "vars",
                                  "required"}:
                _manifest_error(
                    project, f"service.env_from_remote[{i}]",
                    "has keys outside {remote_env_file, vars, "
                    "required}")
            required = remote_env.get("required") or []
            _check_str_list(
                project, remote_env,
                f"service.env_from_remote[{i}].required", required)
            if not set(required) <= set(remote_env["vars"]):
                _manifest_error(
                    project, f"service.env_from_remote[{i}].required",
                    "must name vars from the rename map")
        _check_argv_list(project, "service.remote_steps",
                         service.get("remote_steps"))
        for i, cron_entry in enumerate(service.get("cron") or []):
            if not isinstance(cron_entry, dict) \
                    or not cron_entry.get("marker") \
                    or not cron_entry.get("line"):
                _manifest_error(
                    project, f"service.cron[{i}]",
                    "needs marker and line")
            if set(cron_entry) - {"marker", "match", "line"}:
                _manifest_error(
                    project, f"service.cron[{i}]",
                    "has keys outside {marker, match, line}")
        _validate_unit(project, "service.unit",
                       service.get("unit"))
        _validate_caddy(project, "service.caddy",
                        service.get("caddy"))
    return entry


# ------------------------------------------------------------- deploy tokens

def preview_label(entry, project):
    """Preview vhost label: registry preview_label (= root
    subdomain), else derived from canonical/verify host, else slug."""
    if entry.get("label"):
        return entry["label"]
    if entry.get("preview_label"):
        return entry["preview_label"]
    host = canonical_host(entry)
    if host and host.endswith(".casuconsulto.click"):
        return host[:-len(".casuconsulto.click")]
    return project


def canonical_host(entry):
    if entry.get("canonical_host"):
        return entry["canonical_host"]
    for url in entry.get("verify_urls") or []:
        m = re.match(r"https?://([^/]+)", url)
        if m:
            return m.group(1)
    return None


def mint_token(label):
    """Unique per-project/per-deploy token: <label>-<128-bit
    base32, lowercase, unpadded>. public nonce, not a credential."""
    raw = base64.b32encode(secrets.token_bytes(16)).decode()
    return f"{label}-{raw.rstrip('=').lower()}"


def token_file_text(token, project, channel, minted_at, commit=None):
    lines = [f"token={token}", f"project={project}",
             f"channel={channel}", f"minted_at={minted_at}"]
    if commit:
        lines.append(f"commit={commit}")
    lines.append("proof-of-deployment nonce minted by the "
                 "deployment driver; grants no access")
    return "\n".join(lines) + "\n"


def git_commit(source_dir):
    if not source_dir or not Path(source_dir).expanduser().is_dir():
        return None
    try:
        proc = subprocess.run(
            ["git", "-C", str(Path(source_dir).expanduser()),
             "rev-parse", "--short", "HEAD"],
            capture_output=True, text=True, timeout=10)
        return proc.stdout.strip() or None
    except (OSError, subprocess.TimeoutExpired):
        return None


def parse_token_text(text):
    if not text:
        return None
    for line in text.splitlines():
        line = line.strip()
        if line.startswith("token="):
            return line.split("=", 1)[1].strip()
    m = re.search(r"[a-z0-9][a-z0-9-]*-[a-z2-7]{16,64}", text)
    return m.group(0) if m else None


def verify_token(base_url, token):
    """Fetch <base>/.deploy-token (cache-busted, no-cache) and
    compare with the minted token. returns dict with url,
    observed, ok, status. edge caches may serve a stale token
    briefly after a prod deploy; retries cover propagation, and
    a persistent mismatch is reported unverified, never assumed."""
    attempts = max(1, int(os.environ.get(
        "DEPLOY_BUDGET_VERIFY_ATTEMPTS", "3")))
    delay = float(os.environ.get("DEPLOY_BUDGET_VERIFY_DELAY", "2"))
    url = base_url.rstrip("/") + "/.deploy-token"
    observed, status = None, None
    for attempt in range(attempts):
        if attempt:
            time.sleep(delay)
        bust = f"{url}?cb={secrets.token_hex(6)}"
        req = urllib.request.Request(bust, method="GET")
        req.add_header("user-agent", "deploy-budget-driver token-verify")
        req.add_header("cache-control", "no-cache")
        req.add_header("pragma", "no-cache")
        try:
            with urllib.request.urlopen(req, timeout=15) as resp:
                status = resp.status
                observed = parse_token_text(
                    resp.read(4096).decode(errors="replace"))
        except urllib.error.HTTPError as e:
            status, observed = e.code, None
        except (urllib.error.URLError, OSError, TimeoutError):
            status, observed = None, None
        if observed == token:
            break
        note(f"token verify {url} -> status {status}, "
             f"observed {observed!r}")
    return {"url": url, "observed": observed, "status": status,
            "ok": observed == token}


# -------------------------------------------------------------------- deploy

def parse_deployment(output):
    urls = re.findall(r"https://[^\s\"']+\.vercel\.app[^\s\"']*", output)
    ids = re.findall(r"\bdpl_[A-Za-z0-9]+\b", output)
    return (urls[-1].rstrip(").,") if urls else None,
            ids[-1] if ids else None)


def _source_dir(project, entry):
    source = entry.get("source_dir")
    source_dir = Path(source).expanduser() if source else None
    if source_dir is None or not source_dir.is_dir():
        raise ValueError(
            f"manifest for {project} has no usable source_dir "
            f"({source!r}); fill it in before deploying")
    return source_dir


def check_forbidden(project, entry):
    """forbidden_items present in source abort before deploy.

    daily is the case: an index.html in source shadows the ssr
    rewrite, so its manifest forbids it outright. returns an
    error string or None.
    """
    forbidden = entry.get("forbidden_items") or []
    if not forbidden:
        return None
    try:
        source_dir = _source_dir(project, entry)
    except ValueError as e:
        return str(e)
    present = [i for i in forbidden if (source_dir / i).exists()]
    if present:
        return (f"forbidden_items present in {source_dir}: "
                f"{present}; manifest forbids them — remove "
                f"before deploying")
    return None


def run_build_steps(project, entry, spec, warnings):
    """Manifest build steps: argv lists run in source_dir.

    build is not deployment: a build command may be the
    project's own build.py, but it is named as argv in the
    manifest, never a shell string and never a deploy script.
    returns (ok, error).
    """
    steps = (spec or {}).get("build") or entry.get("build") or []
    if not steps:
        return True, None
    try:
        source_dir = _source_dir(project, entry)
    except ValueError as e:
        return False, str(e)
    for argv in steps:
        note(f"build step: {' '.join(argv)} (cwd {source_dir})")
        ok, _, _, error = _run(argv, source_dir)
        if not ok:
            return False, f"build step failed: {error}"
    return True, None


def _stage(project, entry, warnings, token_text=None,
           include_vercel=True, fallback_source=False,
           items_override=None, excludes=None,
           source_copy=False):
    """Stage the deploy set in a temp dir named exactly the
    project; inject /.deploy-token. returns (stage, stage_parent)
    or raises ValueError with the reason.
    fallback_source (preview): no items -> copy source_dir minus
    the usual + manifest excludes.
    items_override: manifest stage_items (preview service).
    excludes: manifest stage_excludes, basename patterns applied
    at every level like rsync patterns without a slash."""
    source_dir = _source_dir(project, entry)
    deploy_set = None if source_copy else \
        (items_override or entry.get("deploy_set"))
    if not deploy_set and not fallback_source:
        raise ValueError(
            f"manifest for {project} has no deploy_set; fill it "
            f"in before deploying (no deployment scripts)")
    if deploy_set:
        missing = [i for i in deploy_set
                   if not (source_dir / i).exists()]
        if missing:
            raise ValueError(
                f"deploy_set items missing from {source_dir}: {missing}")
    base = Path(os.environ.get("DEPLOY_BUDGET_TMPDIR",
                               "~/workspace/deploy-tmp")).expanduser()
    stage_parent = base / f"driver-{project}-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    stage = stage_parent / project
    stage.mkdir(parents=True)
    excludes = list(excludes or [])
    ignore = shutil.ignore_patterns(
        ".git", "__pycache__", ".harness", "node_modules",
        ".vercel", "*.log", ".env", ".env.*", ".passcode-hash",
        *excludes)
    items = deploy_set or sorted(
        p.name for p in source_dir.iterdir()
        if p.name not in (".git", ".vercel", "node_modules",
                          "__pycache__", ".harness")
        and p.name not in excludes)
    # vercel rootDirectory projects (trackist: dist): prod
    # staging puts the deploy set under stage/<root_directory>,
    # vercel.json also at stage root (readme: both places).
    # preview staging is unaffected (its own dist_subdir).
    root_directory = entry.get("root_directory") \
        if include_vercel and not items_override \
        and not source_copy else None
    dest_root = stage / root_directory if root_directory else stage
    dest_root.mkdir(parents=True, exist_ok=True)
    for item in items:
        src, dst = source_dir / item, dest_root / item
        if not src.exists():
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.is_dir():
            shutil.copytree(src, dst, ignore=ignore)
        else:
            shutil.copy2(src, dst)
    if root_directory and (dest_root / "vercel.json").is_file():
        shutil.copy2(dest_root / "vercel.json",
                     stage / "vercel.json")
    if include_vercel and ".vercel" not in (deploy_set or []):
        link_src = None
        for cand in (source_dir,
                     Path(entry["vercel_link_dir"]).expanduser()
                     if entry.get("vercel_link_dir") else None):
            if cand is not None and (cand / ".vercel").is_dir():
                link_src = cand / ".vercel"
                break
        if link_src:
            shutil.copytree(link_src, stage / ".vercel")
        else:
            warnings.append(
                "no .vercel linkage found in source; vercel cli "
                "will link by directory name under the ozmos scope")
            note("warning: " + warnings[-1])
    if token_text:
        (dest_root / ".deploy-token").write_text(token_text)
        if dest_root != stage:
            (stage / ".deploy-token").write_text(token_text)
    return stage, stage_parent


def run_deploy(project, entry, environment, warnings, token_info=None):
    """prod vercel deploy from the manifest. returns
    (ok, url, id, error). build steps (argv) run first,
    forbidden_items abort before anything ships, then the
    deploy_set is staged clean with .vercel linkage + token."""
    error = check_forbidden(project, entry)
    if error:
        return False, None, None, error
    ok, error = run_build_steps(project, entry, None, warnings)
    if not ok:
        return False, None, None, error
    try:
        stage, stage_parent = _stage(
            project, entry, warnings,
            token_text=token_info["text"] if token_info else None)
    except ValueError as e:
        return False, None, None, str(e)
    try:
        cli = Path(os.environ.get("VERCEL_CLI", DEFAULT_VERCEL_CLI)).expanduser()
        if not cli.is_file():
            return False, None, None, f"vercel cli not found: {cli}"
        cmd = [str(cli), "deploy", "--yes", "--scope", "ozmos"]
        if environment == "production":
            cmd.insert(2, "--prod")
        note(f"clean-copy deploy of {project} staged at {stage} "
             f"(+ .deploy-token)")
        ok, url, dep_id, error = _run(cmd, stage)
        if not ok and error and "api-upload-free" in error:
            # vercel free upload rate limit: per-file uploads
            # exhausted (more than 5000, proven nov 27 + dec 12
            # 2026 tunes-add-rebuild stuck ~1h). one archive
            # upload instead of thousands of file requests
            # goes through; retry exactly once, same stage.
            warnings.append(
                "vercel api-upload-free rate limit; retried "
                "once with --archive=tgz")
            note("warning: " + warnings[-1])
            ok, url, dep_id, error = _run(
                cmd + ["--archive=tgz"], stage)
        return ok, url, dep_id, error
    finally:
        shutil.rmtree(stage_parent, ignore_errors=True)

def _preview_spec(entry, label):
    """preview_service spec with cloudzy defaults filled in."""
    spec = dict(entry.get("preview_service") or {})
    spec.setdefault("ssh_host", os.environ.get(
        "DEPLOY_BUDGET_PREVIEW_HOST", PREVIEW_SSH_HOST))
    spec.setdefault("ssh_key", os.environ.get(
        "DEPLOY_BUDGET_PREVIEW_SSH_KEY", PREVIEW_SSH_KEY))
    spec.setdefault("ssh_options",
                    ["-o", "ProxyCommand=none", "-p", "22"])
    spec.setdefault("remote_dir", f"/srv/preview/{label}")
    spec.setdefault("dist_subdir", "dist")
    return spec


def run_preview_service(project, entry, warnings, token_info):
    """preview_mode=service (legacy shim with a manifest spec):
    build argv, stage manifest items/excludes + token, rsync
    dist + server file, install/restart the unit, apply caddy
    snippets — all from the manifest, no project script.
    DEPLOY_BUDGET_PREVIEW_TARGET=<dir> mirrors remote_dir
    locally (tests): dist/, server file, rendered unit, and
    Caddyfile land under it; no ssh/systemctl.
    returns (ok, preview_url, None, error)."""
    label = preview_label(entry, project)
    preview_url = f"https://{label}.preview.casuconsulto.click/"
    spec = _preview_spec(entry, label)
    error = check_forbidden(project, entry)
    if error:
        return False, preview_url, None, error
    ok, error = run_build_steps(project, entry, spec, warnings)
    if not ok:
        return False, preview_url, None, error
    try:
        source_dir = _source_dir(project, entry)
        stage, stage_parent = _stage(
            project, entry, warnings, token_text=token_info["text"],
            include_vercel=False, fallback_source=True,
            items_override=spec.get("stage_items"),
            excludes=spec.get("stage_excludes"),
            source_copy=spec.get("stage_mode") == "source")
    except ValueError as e:
        return False, preview_url, None, str(e)
    try:
        local_target = os.environ.get(
            "DEPLOY_BUDGET_PREVIEW_TARGET")
        local_root = (Path(local_target).expanduser()
                      if local_target else None)
        remote_dir = spec["remote_dir"]
        dist_remote = f"{remote_dir}/{spec['dist_subdir']}"
        if local_root is not None:
            dist_dst = str(local_root / spec["dist_subdir"]) + "/"
            (local_root / spec["dist_subdir"]).mkdir(
                parents=True, exist_ok=True)
        else:
            ok, error = _remote_mkdir(spec, dist_remote)
            if not ok:
                return False, preview_url, None, error
            dist_dst = f"{spec['ssh_host']}:{dist_remote}/"
        ok, error = _rsync(spec, [f"{stage}/"], dist_dst,
                           delete=True,
                           local=local_root is not None)
        if not ok:
            return False, preview_url, None, error
        if spec.get("server_file"):
            server_src = source_dir / spec["server_file"]
            if not server_src.is_file():
                return False, preview_url, None, (
                    f"preview_service.server_file not found: "
                    f"{server_src}")
            server_dst_name = spec.get("server_dst") or \
                Path(spec["server_file"]).name
            if local_root is not None:
                server_dst = str(local_root / server_dst_name)
            else:
                server_dst = (f"{spec['ssh_host']}:"
                              f"{remote_dir}/{server_dst_name}")
            ok, error = _rsync(spec, [server_src], server_dst,
                               local=local_root is not None)
            if not ok:
                return False, preview_url, None, error
        config = {
            "remote_dir": str(local_root or remote_dir),
            "mkdirs": [str(local_root / spec["dist_subdir"])
                       if local_root is not None else dist_remote],
            "unit": _unit_config(spec.get("unit"), local_root),
            "caddy": _caddy_config(spec.get("caddy"), local_root),
        }
        if config["unit"] or config["caddy"]:
            ok, error = run_remote_payload(
                config, spec, local=local_root is not None)
            if not ok:
                return False, preview_url, None, error
        return True, preview_url, None, None
    finally:
        shutil.rmtree(stage_parent, ignore_errors=True)


def run_preview_deploy(project, entry, warnings, token_info):
    """preview deploy from the manifest. generic: stage + token
    + rsync to /srv/preview/<label>/dist/ on cloudzy. service
    (legacy shim with spec): run_preview_service. manual:
    refuse clearly. returns (ok, preview_url, None, error)."""
    label = preview_label(entry, project)
    preview_url = f"https://{label}.preview.casuconsulto.click/"
    mode = entry.get("preview_mode") or "generic"
    if mode == "manual":
        return False, preview_url, None, (
            f"{project} is preview_mode=manual (no source in "
            f"manifest); fill in source_dir/deploy_set — driver "
            f"will not guess")
    if mode in ("service", "shim"):
        return run_preview_service(project, entry, warnings,
                                   token_info)
    error = check_forbidden(project, entry)
    if error:
        return False, preview_url, None, error
    ok, error = run_build_steps(project, entry, None, warnings)
    if not ok:
        return False, preview_url, None, error
    try:
        # preview_set (toggle shell projects): prod deploy_set is
        # the vercel shell (rewrites+api), preview still stages
        # the full static surface. absent = deploy_set, as before.
        stage, stage_parent = _stage(
            project, entry, warnings, token_text=token_info["text"],
            include_vercel=False, fallback_source=True,
            items_override=entry.get("preview_set"))
    except ValueError as e:
        return False, preview_url, None, str(e)
    try:
        local_target = os.environ.get("DEPLOY_BUDGET_PREVIEW_TARGET")
        if local_target:
            # test/local override: copy instead of rsync-over-ssh;
            # generic mode target is the dist dir itself
            target = Path(local_target).expanduser()
            if target.exists():
                shutil.rmtree(target)
            shutil.copytree(stage, target)
            note(f"preview staged to local target {target} "
                 f"(DEPLOY_BUDGET_PREVIEW_TARGET)")
            return True, preview_url, None, None
        spec = _preview_spec(entry, label)
        remote_dir = f"/srv/preview/{label}/dist"
        ok, error = _remote_mkdir(spec, remote_dir)
        if not ok:
            return False, preview_url, None, error
        ok, error = _rsync(
            spec, [f"{stage}/"],
            f"{spec['ssh_host']}:{remote_dir}/", delete=True)
        return ok, preview_url, None, error
    finally:
        shutil.rmtree(stage_parent, ignore_errors=True)


def run_service_deploy(project, entry, warnings, token_info):
    """service channel: a systemd service deployed entirely from
    its manifest spec — sync sets rsynced, .env assembled on the
    box from pending secret files (mode 600, values never
    printed), unit installed/enabled/restarted, caddy handles
    inserted idempotently, token file written to
    remote_dir/.deploy-token, health checks run. unbudgeted.
    DEPLOY_BUDGET_SERVICE_TARGET=<dir> mirrors remote_dir
    locally (tests): sync/env/unit/caddy/token land under it,
    no ssh/systemctl. box data (db, ingest store) is never in a
    sync set, so redeploys cannot overwrite it.
    returns (ok, token_verify_base, None, error)."""
    spec = entry["service"]
    remote_dir = spec["remote_dir"]
    token_base = spec["token_verify_base"]
    error = check_forbidden(project, entry)
    if error:
        return False, token_base, None, error
    ok, error = run_build_steps(project, entry, spec, warnings)
    if not ok:
        return False, token_base, None, error
    try:
        source_dir = _source_dir(project, entry)
    except ValueError as e:
        return False, token_base, None, str(e)
    local_target = os.environ.get("DEPLOY_BUDGET_SERVICE_TARGET")
    local_root = (Path(local_target).expanduser()
                  if local_target else None)
    root = str(local_root or remote_dir)

    # env files: generate-if-absent + required check before
    # anything ships, so a missing secret fails the deploy
    # before the box is touched
    env_present = []
    for env_file in spec.get("env_files") or []:
        local_path = Path(env_file["local"]).expanduser()
        if not local_path.is_file() and \
                env_file.get("generate_if_absent"):
            local_path.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.chmod(local_path.parent, 0o700)
            except OSError:
                pass
            local_path.write_text(
                secrets.token_urlsafe(32) + "\n")
            os.chmod(local_path, 0o600)
            note(f"generated {local_path} (mode 600)")
        if local_path.is_file():
            try:
                os.chmod(local_path, 0o600)
            except OSError:
                pass
            env_present.append((env_file, local_path))
        elif env_file.get("required"):
            return False, token_base, None, (
                f"service.env_files: required local file "
                f"{env_file['local']} for {env_file['env_var']} "
                f"not found")
        else:
            note(f"optional env file {env_file['local']} absent; "
                 f"{env_file['env_var']} omitted")

    mkdirs = [root] + [
        str(Path(root) / m) if not m.startswith("/") else
        (str(local_root / m.lstrip("/"))
         if local_root is not None else m)
        for m in spec.get("mkdirs") or []]
    if local_root is not None:
        for path in mkdirs:
            Path(path).mkdir(parents=True, exist_ok=True)
    else:
        for path in mkdirs:
            ok, error = _remote_mkdir(spec, path)
            if not ok:
                return False, token_base, None, error

    for sync in spec.get("sync_sets") or []:
        srcs = sync["src"] if isinstance(sync["src"], list) \
            else [sync["src"]]
        resolved = []
        for src in srcs:
            path = source_dir / src
            if not path.exists():
                return False, token_base, None, (
                    f"service.sync_sets src missing: {path}")
            resolved.append(str(path) + ("/" if src.endswith("/")
                                         else ""))
        dst_rel = (sync.get("dst") or "").strip("/")
        if local_root is not None:
            dst_path = local_root / dst_rel if dst_rel \
                else local_root
            dst_path.mkdir(parents=True, exist_ok=True)
            dst = str(dst_path) + "/"
        else:
            dst_remote = (f"{remote_dir}/{dst_rel}"
                          if dst_rel else remote_dir)
            ok, error = _remote_mkdir(spec, dst_remote)
            if not ok:
                return False, token_base, None, error
            dst = f"{spec['ssh_host']}:{dst_remote}/"
        ok, error = _rsync(spec, resolved, dst,
                           delete=bool(sync.get("delete")),
                           excludes=sync.get("excludes"),
                           local=local_root is not None)
        if not ok:
            return False, token_base, None, error

    # pending secret files: scp/copy beside the env assembly,
    # payload reads + overwrites + removes them on the box
    env_config = None
    if spec.get("env_files") or spec.get("env_from_remote"):
        files = []
        for env_file, local_path in env_present:
            pending_name = f".{local_path.name}-pending"
            if local_root is not None:
                shutil.copy2(local_path,
                             local_root / pending_name)
            else:
                cmd = _scp_argv(spec) + [
                    str(local_path),
                    f"{spec['ssh_host']}:"
                    f"{remote_dir}/{pending_name}"]
                ok, _, _, error = _run(cmd, source_dir)
                if not ok:
                    return False, token_base, None, (
                        f"scp pending env file failed: {error}")
            files.append({"pending": pending_name,
                          "env_var": env_file["env_var"],
                          "required": bool(
                              env_file.get("required"))})
        # required-but-absent already refused above; optional
        # absent files are simply not in the assembly list
        from_remote = []
        for remote_env in spec.get("env_from_remote") or []:
            source_path = remote_env["remote_env_file"]
            if local_root is not None and \
                    source_path.startswith("/") and \
                    not Path(source_path).exists():
                # local mirror: box paths land under the target
                source_path = str(
                    local_root / source_path.lstrip("/"))
            from_remote.append({
                "remote_env_file": source_path,
                "vars": dict(remote_env["vars"]),
                "required": list(remote_env.get("required") or []),
            })
        env_config = {
            "pending_dir": root,
            "env_path": str(Path(root) / ".env"),
            "header": spec.get("env_header") or [
                "# secrets assembled by the deployment driver "
                "from the manifest; mode 600, never in git."],
            "files": files,
            "from_remote": from_remote,
        }

    unit_config = _unit_config(spec.get("unit"), local_root)
    if spec.get("unit_file"):
        unit_name = Path(spec["unit_file"]).stem
        unit_config = {
            "name": unit_name, "install": True, "enable": True,
            "restart_service": True,
            "sudo": False if local_root is not None else True,
            "skip_systemctl": local_root is not None,
            "install_dir": (str(local_root)
                            if local_root is not None
                            else "/etc/systemd/system"),
            "source_path": str(Path(root)
                               / Path(spec["unit_file"]).name),
        }
    token_path = spec.get("token_path") or \
        str(Path(root) / ".deploy-token")
    if local_root is not None and \
            token_path.startswith(remote_dir):
        token_path = str(local_root
                         / token_path[len(remote_dir):]
                         .lstrip("/"))
    config = {
        "remote_dir": root,
        "mkdirs": mkdirs,
        "env": env_config,
        "remote_steps": spec.get("remote_steps") or [],
        "cron": ({"entries": spec["cron"],
                  "cron_file": (str(local_root / "crontab")
                                if local_root is not None
                                else None)}
                 if spec.get("cron") else None),
        "token": {"path": token_path,
                  "text": token_info["text"]},
        "unit": unit_config,
        "caddy": _caddy_config(spec.get("caddy"), local_root),
    }
    ok, error = run_remote_payload(
        config, spec, local=local_root is not None)
    if not ok:
        return False, token_base, None, error

    health = verify_urls(spec.get("health_urls")) + \
        verify_checks(spec.get("health_checks"),
                      auth_token=load_token())
    failed = [c for c in health if not c["ok"]]
    if failed:
        return False, token_base, None, (
            f"service health checks failed: {failed}")
    return True, token_base, None, None

def _run(cmd, cwd, env=None):
    try:
        proc = subprocess.run(cmd, cwd=str(cwd), env=env,
                              stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True)
    except OSError as e:
        return False, None, None, f"could not run {cmd[0]}: {e}"
    if proc.stdout:
        print(proc.stdout, file=sys.stderr, end="" if proc.stdout.endswith("\n") else "\n")
    url, dep_id = parse_deployment(proc.stdout or "")
    if proc.returncode != 0:
        tail = (proc.stdout or "").strip()[-500:]
        return False, url, dep_id, (
            f"deploy command exited {proc.returncode}: "
            f"{' '.join(cmd)}: {tail}")
    return True, url, dep_id, None

# ------------------------------------------------- generic remote executor
#
# preview-service and service channels share one executor driven
# entirely by manifest data: rsync sync sets, env-file assembly
# from pending secret files (never printed), systemd unit
# install/enable/restart, idempotent caddy handle/snippet
# insertion (backup, validate, reload; restore on validate
# failure), and the deploy-token file. the remote half is a
# small generic python payload generated by this driver and fed
# over ssh stdin with a json config — it is driver code, not a
# per-project script, and the config carries no secrets (env
# values travel as pending files and are assembled on the box).

def render_unit(unit):
    """Render a systemd unit from its manifest spec."""
    lines = ["[Unit]",
             f"Description={unit.get('description') or unit['name']}",
             f"After={unit.get('after') or 'network.target'}",
             "", "[Service]"]
    if unit.get("user"):
        lines.append(f"User={unit['user']}")
    if unit.get("working_directory"):
        lines.append(
            f"WorkingDirectory={unit['working_directory']}")
    env = unit.get("environment") or {}
    if isinstance(env, dict):
        env = [f"{k}={env[k]}" for k in sorted(env)]
    for item in env:
        lines.append(f"Environment={item}")
    if unit.get("environment_file"):
        lines.append(
            f"EnvironmentFile={unit['environment_file']}")
    lines.append("ExecStart=" + " ".join(unit["exec_start"]))
    lines.append(f"Restart={unit.get('restart') or 'on-failure'}")
    if unit.get("restart_sec"):
        lines.append(f"RestartSec={unit['restart_sec']}")
    lines += ["", "[Install]",
              f"WantedBy={unit.get('wanted_by') or 'multi-user.target'}"]
    return "\n".join(lines) + "\n"


def apply_caddy(text, caddy):
    """Idempotent caddy edit from manifest data. pure function:
    (new_text, changed). handles are inserted directly under the
    site anchor (ahead of any fallback); snippets are inserted
    before/after their anchor; marker presence with stale text
    replaces the existing block in place (dec 13 2026: aohell
    prod origin snippet carried ransom-preview's port and marker
    presence alone kept it wrong forever). raises ValueError
    when an anchor is missing — a caddy
    shape the manifest does not understand is refused, not
    guessed at."""
    orig = text
    missing = [h for h in caddy.get("handles") or []
               if f"handle {h['path']}" not in text]
    if missing:
        anchor = f"{caddy['site']} {{\n"
        if anchor not in text:
            raise ValueError(
                f"caddy site anchor {anchor.strip()!r} not found")
        block = ""
        for handle in missing:
            if handle.get("comment"):
                block += f"\t# {handle['comment']}\n"
            block += (f"\thandle {handle['path']} {{\n"
                      f"\t\treverse_proxy {handle['upstream']}\n"
                      f"\t}}\n\n")
        text = text.replace(anchor, anchor + block, 1)
    for snippet in caddy.get("snippets") or []:
        if snippet["marker"] in text:
            if snippet["text"].strip() in text:
                continue
            # stale block: replace from the marker's line (plus a
            # directly preceding comment line, matching snippet
            # shape) through its closing brace, brace-counted.
            start = text.index(snippet["marker"])
            start = text.rfind("\n", 0, start) + 1
            prev_end = start - 1
            prev_start = text.rfind("\n", 0, prev_end) + 1
            if text[prev_start:prev_end].strip().startswith("#"):
                start = prev_start
            brace = text.index("{", start)
            depth = 0
            end = brace
            while end < len(text):
                if text[end] == "{":
                    depth += 1
                elif text[end] == "}":
                    depth -= 1
                    if depth == 0:
                        end += 1
                        break
                end += 1
            if depth != 0:
                raise ValueError(
                    f"caddy snippet block for "
                    f"{snippet['marker']!r} has unbalanced braces")
            if end < len(text) and text[end] == "\n":
                end += 1
            text = text[:start] + snippet["text"] + text[end:]
            continue
        anchor = snippet["anchor"]
        if anchor not in text:
            raise ValueError(
                f"caddy snippet anchor {anchor!r} not found "
                f"(marker {snippet['marker']!r})")
        if snippet.get("position", "before") == "before":
            text = text.replace(
                anchor, snippet["text"] + anchor, 1)
        else:
            text = text.replace(
                anchor, anchor + snippet["text"], 1)
    return text, text != orig


_REMOTE_MAIN = r'''
import base64, json, os, shutil, subprocess, sys, time

# config arrives base64-encoded: raw json as an ssh argument gets
# word-split by the remote shell (proven live dec 12 2026, first
# service deploy: argv[1] was a json fragment). base64 has no
# shell-significant characters, local and ssh paths identical.
config = json.loads(base64.b64decode(sys.argv[1]))

def run(cmd, sudo=False, check=True):
    argv = (["sudo"] + cmd) if sudo else cmd
    proc = subprocess.run(argv, capture_output=True, text=True)
    if proc.stdout:
        sys.stderr.write(proc.stdout)
    if check and proc.returncode != 0:
        raise RuntimeError(
            "command failed (%d): %s: %s" % (
                proc.returncode, " ".join(argv),
                proc.stderr.strip()))
    return proc

def write_file(path, text, sudo=False, mode=None):
    parent = os.path.dirname(path)
    if parent:
        run(["mkdir", "-p", parent], sudo=sudo)
    if sudo:
        tmp = os.path.join(config["remote_dir"],
                           ".driver-write.tmp")
        with open(tmp, "w") as fh:
            fh.write(text)
        run(["cp", tmp, path], sudo=True)
        os.unlink(tmp)
    else:
        with open(path, "w") as fh:
            fh.write(text)
    if mode is not None:
        run(["chmod", oct(mode)[2:], path], sudo=sudo)

for path in config.get("mkdirs") or []:
    os.makedirs(path, exist_ok=True)

env = config.get("env")
if env:
    lines = list(env.get("header") or [])
    for item in env["files"]:
        pending = os.path.join(env["pending_dir"],
                               item["pending"])
        value = None
        if os.path.exists(pending):
            with open(pending) as fh:
                value = fh.read().strip()
            with open(pending, "w") as fh:
                fh.write("x" * 64)
            os.unlink(pending)
        if not value:
            if item.get("required"):
                raise RuntimeError(
                    "required env file %s missing/empty "
                    "(pending %s)" % (item["env_var"],
                                      item["pending"]))
            continue
        lines.append("%s=%s" % (item["env_var"], value))
    for remote_env in env.get("from_remote") or []:
        # vars copied from another service's .env ON THE BOX:
        # values never leave it and are never printed
        source = {}
        source_path = remote_env["remote_env_file"]
        if os.path.exists(source_path):
            with open(source_path) as fh:
                for raw in fh:
                    raw = raw.strip()
                    if not raw or raw.startswith("#") \
                            or "=" not in raw:
                        continue
                    key, val = raw.split("=", 1)
                    source[key.strip()] = val.strip()
        for target_var, source_var in remote_env["vars"].items():
            value = source.get(source_var)
            if not value:
                if target_var in (remote_env.get("required")
                                  or []):
                    raise RuntimeError(
                        "required env var %s missing: %s not "
                        "set in %s" % (target_var, source_var,
                                       source_path))
                continue
            lines.append("%s=%s" % (target_var, value))
    write_file(env["env_path"], "\n".join(lines) + "\n",
               mode=0o600)
    print("env assembled at %s (mode 600, values not printed)"
          % env["env_path"])

token = config.get("token")
if token:
    write_file(token["path"], token["text"])
    print("deploy token written to %s" % token["path"])

for argv in config.get("remote_steps") or []:
    # argv lists in remote_dir, after sync, before unit restart:
    # venv create + pip install shape. never shell strings.
    proc = subprocess.run(argv, cwd=config["remote_dir"],
                          capture_output=True, text=True)
    if proc.stdout:
        sys.stderr.write(proc.stdout)
    if proc.returncode != 0:
        raise RuntimeError(
            "remote step failed (%d): %s: %s" % (
                proc.returncode, " ".join(argv),
                proc.stderr.strip()[-500:]))
    print("remote step ok: %s" % " ".join(argv))

cron = config.get("cron")
if cron:
    cron_file = cron.get("cron_file")
    if cron_file:
        text = ""
        if os.path.exists(cron_file):
            with open(cron_file) as fh:
                text = fh.read()
    else:
        proc = subprocess.run(["crontab", "-l"],
                              capture_output=True, text=True)
        text = proc.stdout if proc.returncode == 0 else ""
    lines = [l for l in text.splitlines() if l.strip()]
    for entry in cron["entries"]:
        marker = "# " + entry["marker"]
        lines = [l for l in lines
                 if entry["marker"] not in l
                 and not (entry.get("match")
                          and entry["match"] in l)]
        lines.append(entry["line"] + " " + marker)
    new_text = "\n".join(lines) + "\n"
    if cron_file:
        with open(cron_file, "w") as fh:
            fh.write(new_text)
    else:
        proc = subprocess.run(["crontab", "-"], input=new_text,
                              capture_output=True, text=True)
        if proc.returncode != 0:
            raise RuntimeError(
                "crontab install failed: %s"
                % proc.stderr.strip())
    print("cron: %d entr%s installed (replace by marker)"
          % (len(cron["entries"]),
             "y" if len(cron["entries"]) == 1 else "ies"))

unit = config.get("unit")
if unit:
    sudo = bool(unit.get("sudo"))
    if unit.get("install", True):
        dest = os.path.join(unit["install_dir"],
                            unit["name"] + ".service")
        if unit.get("text"):
            write_file(dest, unit["text"], sudo=sudo)
        elif os.path.abspath(unit["source_path"]) != \
                os.path.abspath(dest):
            run(["cp", unit["source_path"], dest], sudo=sudo)
        if unit.get("skip_systemctl"):
            print("unit %s rendered (systemctl skipped: "
                  "local mirror)" % unit["name"])
            unit = dict(unit, restart_service=False)
        else:
            run(["systemctl", "daemon-reload"], sudo=sudo)
        if unit.get("enable", True) and \
                not unit.get("skip_systemctl"):
            run(["systemctl", "enable", unit["name"]],
                sudo=sudo)
        print("unit %s installed" % unit["name"])
    if unit.get("restart_service", True):
        run(["systemctl", "restart", unit["name"]], sudo=sudo)
        proc = run(["systemctl", "is-active", unit["name"]],
                   sudo=sudo, check=False)
        state = proc.stdout.strip()
        print("unit %s restarted, is-active: %s"
              % (unit["name"], state))
        if state != "active":
            raise RuntimeError(
                "unit %s not active after restart (%s)"
                % (unit["name"], state))

caddy = config.get("caddy")
if caddy:
    sudo = bool(caddy.get("sudo"))
    path = caddy["path"]
    if sudo:
        text = run(["cat", path], sudo=True).stdout
    else:
        with open(path) as fh:
            text = fh.read()
    new_text, changed = apply_caddy(text, caddy)
    if not changed:
        print("caddy: handles already present, unchanged")
    else:
        backup = "%s.bak-%s" % (
            path, time.strftime("%Y%m%d%H%M%S"))
        run(["cp", "-a", path, backup], sudo=sudo)
        write_file(path, new_text, sudo=sudo)
        try:
            run(caddy.get("validate") or
                ["caddy", "validate", "--config", path,
                 "--adapter", "caddyfile"],
                sudo=bool(caddy.get("validate_sudo")))
        except RuntimeError:
            run(["cp", "-a", backup, path], sudo=sudo)
            raise RuntimeError(
                "caddy validate failed; restored backup %s"
                % backup)
        run(caddy.get("reload") or
            ["systemctl", "reload", "caddy"],
            sudo=bool(caddy.get("reload_sudo", sudo)))
        print("caddy updated, validated, reloaded; backup %s"
              % backup)
print("remote payload ok")
'''


def _remote_payload():
    import inspect as _inspect
    return ("import sys\n" + _inspect.getsource(apply_caddy)
            + _REMOTE_MAIN)


def ssh_argv(spec):
    argv = ["ssh"]
    if spec.get("ssh_key"):
        argv += ["-i", str(Path(spec["ssh_key"]).expanduser()),
                 "-o", "IdentitiesOnly=yes"]
    argv += ["-o", "StrictHostKeyChecking=accept-new"]
    argv += list(spec.get("ssh_options") or [])
    argv.append(spec["ssh_host"])
    return argv


def _scp_argv(spec):
    argv = ["scp"]
    if spec.get("ssh_key"):
        argv += ["-i", str(Path(spec["ssh_key"]).expanduser()),
                 "-o", "IdentitiesOnly=yes"]
    argv += ["-o", "StrictHostKeyChecking=accept-new"]
    argv += list(spec.get("ssh_options") or [])
    return argv


def run_remote_payload(config, spec=None, local=False):
    """Run the generic remote payload. local=True runs it here
    with local paths (tests / local target mirrors)."""
    payload = _remote_payload()
    config_arg = base64.b64encode(
        json.dumps(config).encode()).decode()
    if local:
        cmd = [sys.executable, "-", config_arg]
    else:
        cmd = ssh_argv(spec) + ["python3", "-", config_arg]
    try:
        proc = subprocess.run(cmd, input=payload,
                              stdout=subprocess.PIPE,
                              stderr=subprocess.STDOUT, text=True,
                              timeout=300)
    except (OSError, subprocess.TimeoutExpired) as e:
        return False, f"remote payload could not run: {e}"
    if proc.stdout:
        print(proc.stdout, file=sys.stderr,
              end="" if proc.stdout.endswith("\n") else "\n")
    if proc.returncode != 0:
        tail = (proc.stdout or "").strip().splitlines()
        detail = tail[-1] if tail else "no output"
        return False, (f"remote payload exited "
                       f"{proc.returncode}: {detail}")
    return True, None


def _rsync(spec, srcs, dst, delete=False, excludes=None,
           local=False):
    cmd = ["rsync", "-az"]
    if delete:
        cmd.append("--delete")
    for pattern in excludes or []:
        cmd += ["--exclude", pattern]
    if not local:
        ssh = " ".join(ssh_argv(spec)[:-1])  # minus host
        cmd += ["-e", ssh]
    cmd += [str(s) for s in srcs] + [dst]
    note(f"rsync {' '.join(str(s) for s in srcs)} -> {dst}")
    ok, _, _, error = _run(cmd, Path.cwd())
    return ok, error


def _remote_mkdir(spec, path, local_root=None):
    if local_root is not None:
        Path(local_root).mkdir(parents=True, exist_ok=True)
        return True, None
    proc = subprocess.run(
        ssh_argv(spec) + [f"mkdir -p {path}"],
        capture_output=True, text=True)
    if proc.returncode != 0:
        return False, (f"mkdir {path} on {spec['ssh_host']} "
                       f"failed: {proc.stderr.strip()}")
    return True, None


def _unit_config(unit, local_root=None):
    if not unit:
        return None
    config = {
        "name": unit["name"],
        "install": unit.get("install", True),
        "enable": unit.get("enable", True),
        "restart_service": unit.get("restart_service", True),
        "sudo": False if local_root is not None
                else unit.get("sudo", True),
        "skip_systemctl": local_root is not None,
        "install_dir": (str(local_root) if local_root is not None
                        else "/etc/systemd/system"),
    }
    if config["install"] and unit.get("exec_start"):
        config["text"] = render_unit(unit)
    return config


def _caddy_config(caddy, local_root=None):
    if not caddy:
        return None
    config = dict(caddy)
    if local_root is not None:
        config["path"] = str(Path(local_root) / "Caddyfile")
        config["sudo"] = False
        config["validate_sudo"] = False
        config["reload_sudo"] = False
        for key in ("validate", "reload"):
            argv = config.get(key)
            if not argv or argv[0] in ("caddy", "systemctl"):
                config[key] = ["true"]
    else:
        config.setdefault("path", "/etc/caddy/Caddyfile")
        config.setdefault("sudo", True)
    for key in ("validate", "reload"):
        if config.get(key):
            config[key] = [a.replace("{caddy_path}",
                                     config["path"])
                           for a in config[key]]
    return config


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


def verify_checks(checks, auth_token=None):
    """Manifest verify checks: GET url, expect_status (default
    200), optional contains substrings, optional auth (bearer
    budget token). retries for propagation like verify_urls.
    redirects are not followed when expect_status is 3xx, so a
    manifest can assert a redirect instead of its target."""
    attempts = max(1, int(os.environ.get(
        "DEPLOY_BUDGET_VERIFY_ATTEMPTS", "3")))
    delay = float(os.environ.get("DEPLOY_BUDGET_VERIFY_DELAY", "2"))
    results = []

    class _NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, *args, **kwargs):
            return None

    for check in checks or []:
        url = check["url"]
        expect = int(check.get("expect_status") or 200)
        contains = check.get("contains") or []
        status, body, ok = None, "", False
        for attempt in range(attempts):
            if attempt:
                time.sleep(delay)
            req = urllib.request.Request(url, method="GET")
            req.add_header("user-agent",
                           "deploy-budget-driver verify")
            if check.get("auth") and auth_token:
                req.add_header("authorization",
                               f"Bearer {auth_token}")
            opener = urllib.request.build_opener(
                _NoRedirect) if 300 <= expect < 400 \
                else urllib.request.build_opener()
            try:
                with opener.open(req, timeout=15) as resp:
                    status = resp.status
                    body = resp.read(262144).decode(
                        errors="replace")
            except urllib.error.HTTPError as e:
                status = e.code
                try:
                    body = e.read(262144).decode(errors="replace")
                except Exception:
                    body = ""
            except (urllib.error.URLError, OSError,
                    TimeoutError):
                status, body = None, ""
            ok = status == expect and all(
                needle in body for needle in contains)
            if ok:
                break
        results.append({"url": url, "status": status,
                        "expect_status": expect, "ok": ok})
        note(f"verify-check {url} -> {status} "
             f"(expect {expect}) ok={ok}")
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
    # unlimited budget (oz dec 16 2026, vercel exiting): api reports
    # unlimited=true / limit=null; never gate, accounting only.
    if s.get("unlimited") is True or (
            "limit" in s and s.get("limit") is None):
        return "approved", {"rolling_count": rolling,
                            "hard_limit": None, "unlimited": True}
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
    p.add_argument("--as", dest="as_identity",
                   default=os.environ.get("DEPLOY_BUDGET_AS", "tacitus"),
                   help="acting identity for grant enforcement "
                        "(default tacitus, exempt; agent:<name> needs "
                        "a live preview-deploy grant for the project, "
                        "prod/service refuse non-operators always)")
    p.add_argument("--channel",
                   choices=["prod", "preview", "service"],
                   default="prod",
                   help="prod = vercel deploy from manifest "
                        "(budgeted, default); preview = cloudzy "
                        "preview environment (unbudgeted); "
                        "service = systemd service from manifest "
                        "service spec (unbudgeted)")
    p.add_argument("--environment", choices=["production", "preview"], default=None,
                   help="legacy; derived from --channel when unset")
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
    p.add_argument("--force-target", action="store_true",
                   help="deploy even though target env != budget "
                        "switch mode (oz dec 13: driver autodetects "
                        "and refuses wrong-target by default)")
    p.add_argument("--hotfix", action="store_true",
                   help="prod defect fix shipped immediately; "
                        "declared exception to preview-first/"
                        "batched prod (oz dec 12 2026), recorded")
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
    if args.channel in ("preview", "service") and \
            (args.borrow_from or args.confirmed):
        raise UsageError(f"{args.channel} deploys are unbudgeted; "
                         "borrow flags apply to prod only")
    if args.hotfix and args.channel != "prod":
        raise UsageError("--hotfix applies to prod only; preview "
                         "and service are not batched releases")
    if args.environment and ((args.channel == "preview") !=
                             (args.environment == "preview")):
        raise UsageError("--channel and --environment disagree")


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
    if argv and argv[0] == "sync-pending":
        api = Api(os.environ.get("BUDGET_API_URL",
                                 DEFAULT_API_URL), load_token(),
                  float(os.environ.get("BUDGET_API_TIMEOUT",
                                       "10")))
        pending = PendingLog(os.environ.get(
            "DEPLOY_BUDGET_PENDING_FILE",
            "~/.local/state/deploy-budget/pending.jsonl"))
        synced = pending.sync(api)
        remaining = len(pending._read())
        emit({"ok": remaining == 0, "synced": synced,
              "remaining": remaining,
              "exit_code": EXIT_OK if remaining == 0
              else EXIT_API})
        return EXIT_OK if remaining == 0 else EXIT_API
    if argv and argv[0] == "deploy":
        argv = argv[1:]
    args = build_parser().parse_args(argv)
    environment = args.environment or (
        "preview" if args.channel == "preview" else "production")
    result = {"project": args.project, "requester": args.requester,
              "channel": args.channel, "environment": environment,
              "warnings": []}
    try:
        validate(args)
        mode = resolve_mode(args)
        result["mode"] = mode
        registry = load_registry(args.registry)
        entry = registry.get(args.project)
        if entry is None:
            raise UsageError(f"unknown project {args.project!r}; registry has "
                             f"{len(registry)} projects: {', '.join(sorted(registry))}")
        validate_manifest(args.project, entry, channel=args.channel)
        # acting-tier enforcement (oz dec 14): non-operator identity
        # needs a live preview-deploy grant; prod/service refuse.
        # checked before anything deploys (dry-run included: it is
        # the grant probe; an allowed dry-run audit-logs nothing).
        auth_ok, auth_gid, auth_why = enforce_agent_deploy(
            args.as_identity, args.channel, args.project)
        if args.as_identity not in OPERATOR_IDENTITIES:
            result["as"] = args.as_identity
            result["authority"] = {"allowed": auth_ok,
                                   "grant_id": auth_gid,
                                   "reason": auth_why}
            if args.requester == "tacitus":
                args.requester = args.as_identity
                result["requester"] = args.requester
        if not auth_ok:
            result.update(ok=False, deployed=False,
                          error=f"authority refused: {auth_why}",
                          exit_code=EXIT_AUTHORITY)
            emit(result)
            return EXIT_AUTHORITY
        # switch autodetect (oz dec 13): deploy to the mode canonical
        # is switched to; wrong target = offer (tty) or refuse.
        chk = switch_target_check(args.project, args.channel, registry)
        result["switch_check"] = {k: (list(v) if isinstance(v, tuple)
                                      else v)
                                  for k, v in chk.items()}
        if chk["switch_mode"] is None:
            result["warnings"].append(
                "switch mode unreachable; target check skipped "
                "(fail-open)")
        elif not chk["match"]:
            sug_p, sug_c = chk["suggestion"]
            msg = (f"wrong target: {args.project} --channel "
                   f"{args.channel} deploys to {chk['target_env']}, "
                   f"but canonical {chk['switch_slug']} is switched "
                   f"to {chk['switch_mode']}. correct target: "
                   f"{sug_p} --channel {sug_c}")
            if args.force_target or args.hotfix or args.emergency \
                    or args.dry_run:
                result["warnings"].append(
                    msg + " (proceeding: force/hotfix/emergency/"
                    "dry-run)")
            elif sys.stdin.isatty():
                note("WARNING: " + msg)
                ans = input(f"deploy to {sug_p} --channel {sug_c} "
                            f"instead? [y/N] ").strip().lower()
                if ans in ("y", "yes"):
                    args.project, args.channel = sug_p, sug_c
                    result.update(project=sug_p, channel=sug_c)
                    entry = registry.get(sug_p)
                    if entry is None:
                        raise UsageError(
                            f"suggested project {sug_p!r} not in "
                            f"registry")
                    validate_manifest(sug_p, entry, channel=sug_c)
                    result["warnings"].append(
                        "redirected to switch-matching target: "
                        + msg)
                else:
                    raise UsageError(msg + " (declined redirect; "
                                     "use --force-target to "
                                     "override)")
            else:
                raise UsageError(msg + " (refusing non-interactive "
                                 "wrong-target deploy; use the "
                                 "correct target or --force-target)")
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
        if args.channel in ("preview", "service"):
            label = preview_label(entry, args.project)
            result.update(decision="approved", charge="unbudgeted",
                          label=label, preview_label=label,
                          preview_url=f"https://{label}.preview."
                                      f"casuconsulto.click/",
                          preview_mode=entry.get("preview_mode")
                          or "generic",
                          deploy_token=None)
            if args.channel == "service":
                spec = entry.get("service") or {}
                result.update(
                    service_remote_dir=spec.get("remote_dir"),
                    token_verify_base=spec.get(
                        "token_verify_base"))
            warnings.append("dry-run: no token minted, no request "
                            "created, nothing deployed")
            result.update(ok=True, deployed=False, exit_code=EXIT_OK)
            emit(result)
            return EXIT_OK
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

    # ------------------------------------------ preview-first check
    # oz dec 12 2026 ~15:38 cst: all deployments go to preview
    # first; prod is batched releases of preview-verified work
    # unless hotfix. shadow posture: warn loudly + record in
    # the ledger outcome note, never block (gate flip is a
    # separate decision). a preview deploy of this project in
    # the ledger within 14 days counts as preview-first.
    if args.channel == "prod" and not args.no_deploy:
        result["hotfix"] = bool(args.hotfix)
        if args.hotfix:
            result["preview_first"] = {
                "checked": False, "hotfix": True,
                "last_preview_at": None}
            warnings.append(
                "hotfix declared: preview-first/batched-prod "
                "exception, recorded")
            note("warning: " + warnings[-1])
        else:
            last_preview_at = None
            try:
                _, ledger_body = api.call(
                    "GET", f"/ledger?project={args.project}"
                           f"&channel=preview&limit=20")
                for row in ledger_body.get("entries") or []:
                    if row.get("status") == "deployed":
                        last_preview_at = row.get(
                            "requested_at")
                        break
                fresh = False
                if last_preview_at:
                    try:
                        seen = datetime.strptime(
                            last_preview_at,
                            "%Y-%m-%dT%H:%M:%SZ").replace(
                                tzinfo=timezone.utc)
                        fresh = (datetime.now(timezone.utc)
                                 - seen).days < 14
                    except ValueError:
                        fresh = True
                result["preview_first"] = {
                    "checked": True, "hotfix": False,
                    "last_preview_at": last_preview_at,
                    "fresh": fresh}
                if not fresh:
                    warnings.append(
                        "preview-first violation: no deployed "
                        f"preview of {args.project} in the "
                        f"ledger within 14 days (last: "
                        f"{last_preview_at or 'never'}); prod "
                        "is batched preview-verified work "
                        "unless --hotfix (oz dec 12 2026)")
                    note("WARNING: " + warnings[-1])
            except ApiUnreachable as e:
                result["preview_first"] = {
                    "checked": False, "hotfix": False,
                    "last_preview_at": None}
                warnings.append(
                    f"preview-first check could not run: {e}")
                note("warning: " + warnings[-1])

    label = preview_label(entry, args.project)
    minted_at = datetime.now(timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ")
    token = mint_token(label)
    commit = git_commit(entry.get("source_dir"))
    token_info = {
        "token": token, "channel": args.channel,
        "minted_at": minted_at,
        "text": token_file_text(token, args.project, args.channel,
                                minted_at, commit),
    }
    result.update(deploy_token=token, label=label,
                  preview_label=label,
                  canonical_host=canonical_host(entry))
    payload = {
        "project": args.project,
        "vercel_project": entry.get("vercel_project") or args.project,
        "environment": environment,
        "channel": {"prod": "vercel", "preview": "preview",
                    "service": "service"}[args.channel],
        "requester": args.requester,
        "reason_what": args.what.strip(),
        "reason_why_prod": args.why_prod.strip(),
        "reason_verified": args.verified.strip(),
        "deploy_token": token,
        "token_minted_at": minted_at,
    }
    if args.justification:
        payload["justification"] = args.justification
    if args.emergency:
        payload["emergency"] = True

    decision, request_id, details = None, None, {}
    api_down = False
    bootstrap = False
    try:
        status, body = api.call("POST", "/requests", payload)
        decision, request_id, details = extract_decision(body)
        if decision is None and status >= 400:
            raise ApiRejected(
                f"api refused the request (http {status}): {body}",
                status=status, body=body)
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
                raise ApiRejected(
                    f"api refused the borrow (http {bstatus}): {bbody}",
                    status=bstatus, body=bbody)
            decision = bdecision or decision
            request_id = bid or request_id
            details = {**details, **{k: v for k, v in bdetails.items() if v is not None}}
            result["borrow"] = {"donor": args.borrow_from, "decision": decision}
        elif args.borrow_from and decision == "approved":
            warnings.append("borrow flags supplied but the request was approved "
                            "on its own allotment; no borrow recorded")
    except ApiRejected as e:
        # bootstrap honesty: the first service-channel deploy of
        # the budget service itself hits the old live api, which
        # rejects channel=service. that is not a gate decision
        # and not a reason to lie or stop: log pending locally,
        # deploy, then retry request creation once after the new
        # code is live, labeled bootstrap throughout.
        body_error = str((e.body or {}).get("error") or e)
        if args.channel == "service" and "channel" in body_error:
            bootstrap = True
            result["bootstrap"] = True
            warnings.append(
                f"bootstrap: live api rejected channel=service "
                f"({body_error}); deploying from the manifest, "
                f"then retrying ledger request creation once "
                f"after deploy")
            note("warning: " + warnings[-1])
        else:
            audit_agent_outcome(args.as_identity, args.channel,
                                args.project, "failed", auth_gid,
                                f"budget api rejected request: {e}")
            result.update(ok=False, error=str(e),
                          exit_code=EXIT_USAGE)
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
    elif decision is None and bootstrap:
        warnings.append("bootstrap: no gate decision exists yet; "
                        "service channel is unbudgeted and the "
                        "request will be retried after deploy")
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
        audit_agent_outcome(args.as_identity, args.channel,
                            args.project, "refused", auth_gid,
                            f"gate blocked deploy: {why}")
        result.update(ok=False, deployed=False, error=why, exit_code=code)
        emit(result)
        return code

    # ------------------------------------------- local log when api is down
    pending_id = None
    if api_down or bootstrap:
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
        if args.channel == "preview":
            ok, url, dep_id, error = run_preview_deploy(
                args.project, entry, warnings, token_info)
        elif args.channel == "service":
            ok, url, dep_id, error = run_service_deploy(
                args.project, entry, warnings, token_info)
        else:
            ok, url, dep_id, error = run_deploy(
                args.project, entry, environment, warnings, token_info)
        outcome.update(deployment_url=url, deployment_id=dep_id)
        result.update(deployed=ok, deployment_url=url, deployment_id=dep_id)
        if ok:
            if args.channel == "preview":
                spec = entry.get("preview_service") or {}
                check_urls = entry.get("preview_verify_urls") \
                    or spec.get("verify_urls") or [
                    f"https://{label}.preview.casuconsulto.click/"]
                manifest_checks = (
                    list(entry.get("preview_verify_checks") or [])
                    + list(spec.get("verify_checks") or []))
                token_base = (f"https://{label}.preview."
                              f"casuconsulto.click")
            elif args.channel == "service":
                spec = entry.get("service") or {}
                check_urls = spec.get("verify_urls") \
                    or spec.get("health_urls") \
                    or entry.get("verify_urls")
                manifest_checks = (
                    list(entry.get("verify_checks") or [])
                    + list(spec.get("verify_checks") or []))
                token_base = spec.get("token_verify_base")
            else:
                check_urls = entry.get("verify_urls")
                manifest_checks = entry.get("verify_checks") or []
                host = canonical_host(entry)
                token_base = f"https://{host}" if host else None
            checks = verify_urls(check_urls) + verify_checks(
                manifest_checks, auth_token=load_token())
            result["verify"] = checks
            verified = bool(checks) and all(c["ok"] for c in checks)
            result["verified_live"] = verified
            if checks and not verified:
                warnings.append("deploy succeeded but verify checks did not all "
                                "pass; verified_live=false")
                note("warning: " + warnings[-1])
            # success = minted token observed live (oz dec 11)
            override = os.environ.get(
                "DEPLOY_BUDGET_TOKEN_VERIFY_BASE")
            if override:
                token_base = override
            if token_base:
                tv = verify_token(token_base, token)
            else:
                tv = {"url": None, "observed": None, "status": None,
                      "ok": False}
                warnings.append("no canonical host in registry; "
                                "token cannot be verified live")
            result.update(token_verified=tv["ok"],
                          token_observed=tv["observed"],
                          token_verify_url=tv["url"])
            outcome.update(
                outcome="ready", verified_live=verified,
                token_verified=tv["ok"],
                token_observed=tv["observed"],
                token_verify_url=tv["url"],
                verification_note=(
                    None if tv["ok"] else
                    f"deploy token not observed live at {tv['url']} "
                    f"(status {tv['status']}, observed "
                    f"{tv['observed']!r}, minted {token!r}); "
                    f"deployment is not successful"))
            if tv["ok"]:
                outcome["status"] = "deployed"
                note(f"deploy token verified live: {token} at "
                     f"{tv['url']}")
            else:
                outcome["status"] = "unverified"
                result["error"] = outcome["verification_note"]
                warnings.append(outcome["verification_note"])
                note("WARNING: " + outcome["verification_note"])
                exit_code = EXIT_TOKEN
        else:
            result["error"] = error
            outcome.update(status="failed", outcome="error",
                           token_verified=False)
            exit_code = EXIT_DEPLOY
            note(f"deploy failed: {error}")
    outcome["note"] = "; ".join(warnings) or None
    result["outcome"] = outcome

    # ------------------------------------------------------ record outcome
    ledger_retry = bootstrap or (
        api_down and args.channel == "service")
    if ledger_retry and pending_id and not args.no_deploy:
        # new code should be live now (bootstrap), or the api was
        # unreachable/flaky before the deploy (proven live dec 12
        # 2026: remote closed the first request connection).
        # retry request creation exactly once, then record the
        # outcome against it. first check the ledger by deploy
        # token: if the original request actually landed and only
        # its response was lost, reuse that entry instead of
        # double-recording.
        label_retry = "bootstrap" if bootstrap else "ledger retry"
        try:
            existing_id = None
            try:
                _, ledger_body = api.call(
                    "GET", f"/ledger?project={args.project}"
                           f"&limit=50")
                for entry_row in ledger_body.get("entries") or []:
                    if entry_row.get("deploy_token") == token:
                        existing_id = entry_row.get("id")
                        break
            except ApiUnreachable:
                pass  # fall through to the create retry
            if existing_id:
                request_id = existing_id
                decision = decision or "approved"
                result.update(decision=decision,
                              request_id=request_id,
                              bootstrap_ledgered=bootstrap,
                              ledger_retry_reused=True)
                pending.remove(pending_id)
                pending_id = None
                warnings.append(
                    f"{label_retry}: original ledger request "
                    f"had landed (found by deploy token); "
                    f"reused, not double-recorded")
                note(warnings[-1])
            else:
                status, body = api.call(
                    "POST", "/requests", payload)
                bdecision, bid, bdetails = extract_decision(body)
                if bid and bdecision is not None:
                    request_id = bid
                    decision = bdecision
                    result.update(
                        decision=decision,
                        request_id=request_id,
                        charge=bdetails.get("charge"),
                        bootstrap_ledgered=bootstrap,
                        ledger_retry_created=True)
                    pending.remove(pending_id)
                    pending_id = None
                    warnings.append(
                        f"{label_retry}: ledger request created "
                        f"after deploy against the live api")
                    note(warnings[-1])
                else:
                    warnings.append(
                        f"{label_retry}: ledger retry still "
                        f"refused (http {status}): {body}; "
                        f"request stays in the pending log")
                    note("warning: " + warnings[-1])
            if pending_id is None:
                # flush any older pending entries (e.g. a prior
                # failed attempt) now that the api answers
                try:
                    flushed = pending.sync(api)
                    if flushed:
                        result["pending_synced_after"] = flushed
                except Exception as e:
                    warnings.append(
                        f"pending sync after deploy failed: {e}")
        except ApiUnreachable as e:
            existing_id = find_ledger_by_token(
                api, args.project, token)
            if existing_id:
                request_id = existing_id
                decision = decision or "approved"
                result.update(decision=decision,
                              request_id=request_id,
                              bootstrap_ledgered=bootstrap,
                              ledger_retry_reused=True)
                pending.remove(pending_id)
                pending_id = None
                warnings.append(
                    f"{label_retry}: retry response lost "
                    f"({e}) but the ledger entry landed "
                    f"(found by deploy token); reused")
                note(warnings[-1])
                try:
                    flushed = pending.sync(api)
                    if flushed:
                        result["pending_synced_after"] = flushed
                except Exception as flush_error:
                    warnings.append(
                        "pending sync after deploy failed: "
                        f"{flush_error}")
            else:
                warnings.append(
                    f"{label_retry}: ledger retry unreachable "
                    f"({e}); request stays in the pending log")
                note("warning: " + warnings[-1])
        outcome["note"] = "; ".join(warnings) or None
        result["outcome"] = outcome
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

    audit_agent_outcome(
        args.as_identity, args.channel, args.project,
        "ok" if exit_code == EXIT_OK else "failed", auth_gid,
        f"driver {args.channel} deploy exit {exit_code}, "
        f"outcome {outcome.get('status')}, "
        f"token_verified={outcome.get('token_verified')}")
    result.update(ok=exit_code == EXIT_OK, exit_code=exit_code)
    emit(result)
    return exit_code


if __name__ == "__main__":
    sys.exit(main())
