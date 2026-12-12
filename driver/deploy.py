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
        [--requester <name>] \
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
    EXIT_TOKEN = 0, 2, 3, 4, 5, 6, 7
PREVIEW_SSH_HOST = "tacitus@cloud.casuconsulto.click"
PREVIEW_SSH_KEY = "/home/hatch/.ssh/id_ed25519"


def note(msg):
    print(f"deploy-driver: {msg}", file=sys.stderr)


def emit(obj):
    print(json.dumps(obj, indent=2, sort_keys=True))


class UsageError(Exception):
    pass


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
    "forbidden_items", "verify_urls", "verify_checks",
    "canonical_host", "preview_label", "preview_host",
    "preview_mode", "preview_verify_urls",
    "preview_verify_checks", "preview_service", "service",
    "notes",
})
PREVIEW_SERVICE_KEYS = frozenset({
    "ssh_host", "ssh_key", "ssh_options", "remote_dir",
    "dist_subdir", "build", "stage_items", "stage_excludes",
    "server_file", "server_dst", "unit", "caddy",
    "verify_urls", "verify_checks",
})
SERVICE_KEYS = frozenset({
    "ssh_host", "ssh_key", "ssh_options", "remote_dir", "mkdirs",
    "build", "sync_sets", "env_files", "env_header", "unit",
    "unit_file", "caddy", "health_urls", "health_checks",
    "verify_urls", "verify_checks", "token_verify_base",
    "token_path",
})
UNIT_KEYS = frozenset({
    "name", "description", "user", "working_directory",
    "exec_start", "restart", "environment", "environment_file",
    "after", "wanted_by", "install", "enable", "restart_service",
    "sudo",
})
CADDY_KEYS = frozenset({
    "site", "handles", "snippets", "path", "validate", "reload",
    "sudo",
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
    for field in ("deploy_set", "forbidden_items", "verify_urls",
                  "preview_verify_urls"):
        _check_str_list(project, entry, field, entry.get(field))
    _validate_checks(project, "verify_checks",
                     entry.get("verify_checks"))
    _validate_checks(project, "preview_verify_checks",
                     entry.get("preview_verify_checks"))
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
           items_override=None, excludes=None):
    """Stage the deploy set in a temp dir named exactly the
    project; inject /.deploy-token. returns (stage, stage_parent)
    or raises ValueError with the reason.
    fallback_source (preview): no items -> copy source_dir minus
    the usual + manifest excludes.
    items_override: manifest stage_items (preview service).
    excludes: manifest stage_excludes, basename patterns applied
    at every level like rsync patterns without a slash."""
    source_dir = _source_dir(project, entry)
    deploy_set = items_override or entry.get("deploy_set")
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
    for item in items:
        src, dst = source_dir / item, stage / item
        if not src.exists():
            continue
        dst.parent.mkdir(parents=True, exist_ok=True)
        if src.is_dir():
            shutil.copytree(src, dst, ignore=ignore)
        else:
            shutil.copy2(src, dst)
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
        (stage / ".deploy-token").write_text(token_text)
    return stage, stage_parent


def _run_script(script_path, cwd, token_info=None):
    """Run a project deploy/preview script with the token in env
    and as .deploy-token in cwd (restored after). whether the
    script ships the file is verified afterwards by fetching it
    live — a script that drops it yields unverified, honestly."""
    cmd = [str(script_path)] if os.access(script_path, os.X_OK) \
        else ["bash", str(script_path)]
    env = dict(os.environ)
    token_path = Path(cwd) / ".deploy-token"
    prior = token_path.read_bytes() if token_path.is_file() else None
    if token_info:
        env["DEPLOY_TOKEN"] = token_info["token"]
        env["DEPLOY_CHANNEL"] = token_info["channel"]
        token_path.write_text(token_info["text"])
    note(f"running script {script_path} (cwd {cwd})")
    try:
        return _run(cmd, cwd, env=env)
    finally:
        if token_info:
            if prior is None:
                token_path.unlink(missing_ok=True)
            else:
                token_path.write_bytes(prior)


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
        return _run(cmd, stage)
    finally:
        shutil.rmtree(stage_parent, ignore_errors=True)

def run_preview_deploy(project, entry, warnings, token_info):
    """preview deploy: stage + token + rsync to
    /srv/preview/<label>/dist/ on cloudzy (generic mode).
    shim projects run their own tools/deploy-preview.sh with the
    token in env/cwd; manual projects refuse clearly.
    returns (ok, preview_url, None, error)."""
    label = preview_label(entry, project)
    preview_url = f"https://{label}.preview.casuconsulto.click/"
    mode = entry.get("preview_mode") or "generic"
    source = entry.get("source_dir")
    source_dir = Path(source).expanduser() if source else None
    if mode == "manual":
        return False, preview_url, None, (
            f"{project} is preview_mode=manual (no source in "
            f"registry); fill in source_dir/deploy_set or deploy "
            f"its preview by hand and record it — driver will not "
            f"guess")
    if mode == "shim":
        script = (source_dir / "tools" / "deploy-preview.sh"
                  if source_dir else None)
        if script and script.is_file():
            ok, _, _, error = _run_script(script, source_dir,
                                          token_info)
            return ok, preview_url, None, error
        return False, preview_url, None, (
            f"{project} owns its preview shim ({label}.preview) "
            f"and has no tools/deploy-preview.sh the driver can "
            f"run; deploy via the project's own preview path and "
            f"place .deploy-token (token in env DEPLOY_TOKEN) — "
            f"driver refuses to clobber the shim")
    try:
        stage, stage_parent = _stage(
            project, entry, warnings, token_text=token_info["text"],
            include_vercel=False, fallback_source=True)
    except ValueError as e:
        return False, preview_url, None, str(e)
    try:
        local_target = os.environ.get("DEPLOY_BUDGET_PREVIEW_TARGET")
        if local_target:
            # test/local override: copy instead of rsync-over-ssh
            target = Path(local_target).expanduser()
            if target.exists():
                shutil.rmtree(target)
            shutil.copytree(stage, target)
            note(f"preview staged to local target {target} "
                 f"(DEPLOY_BUDGET_PREVIEW_TARGET)")
            return True, preview_url, None, None
        host = os.environ.get("DEPLOY_BUDGET_PREVIEW_HOST",
                              PREVIEW_SSH_HOST)
        key = os.environ.get("DEPLOY_BUDGET_PREVIEW_SSH_KEY",
                             PREVIEW_SSH_KEY)
        ssh = (f"ssh -i {key} -o IdentitiesOnly=yes "
               f"-o StrictHostKeyChecking=accept-new "
               f"-o ProxyCommand=none -p 22")
        remote_dir = f"/srv/preview/{label}/dist"
        mkdir = subprocess.run(
            ssh.split() + [host, f"mkdir -p {remote_dir}"],
            capture_output=True, text=True)
        if mkdir.returncode != 0:
            return False, preview_url, None, (
                f"preview mkdir on box failed: {mkdir.stderr.strip()}")
        cmd = ["rsync", "-az", "--delete", "-e", ssh,
               f"{stage}/", f"{host}:{remote_dir}/"]
        note(f"preview rsync {project} -> {host}:{remote_dir}/")
        ok, _, _, error = _run(cmd, stage)
        return ok, preview_url, None, error
    finally:
        shutil.rmtree(stage_parent, ignore_errors=True)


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
    p.add_argument("--channel", choices=["prod", "preview"], default="prod",
                   help="prod = vercel deploy (budgeted, default for "
                        "backward compat); preview = rsync to "
                        "<label>.preview.casuconsulto.click (unbudgeted)")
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
    if args.channel == "preview" and (args.borrow_from or args.confirmed):
        raise UsageError("preview deploys are unbudgeted; borrow flags "
                         "apply to prod only")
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
        if args.channel == "preview":
            label = preview_label(entry, args.project)
            result.update(decision="approved", charge="unbudgeted",
                          preview_label=label,
                          preview_url=f"https://{label}.preview."
                                      f"casuconsulto.click/",
                          preview_mode=entry.get("preview_mode")
                          or "generic",
                          deploy_token=None)
            warnings.append("dry-run: no token minted, no request "
                            "created, nothing rsynced")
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
    result.update(deploy_token=token, preview_label=label,
                  canonical_host=canonical_host(entry))
    payload = {
        "project": args.project,
        "vercel_project": entry.get("vercel_project") or args.project,
        "environment": environment,
        "channel": "preview" if args.channel == "preview" else "vercel",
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
        if args.channel == "preview":
            ok, url, dep_id, error = run_preview_deploy(
                args.project, entry, warnings, token_info)
        else:
            ok, url, dep_id, error = run_deploy(
                args.project, entry, environment, warnings, token_info)
        outcome.update(deployment_url=url, deployment_id=dep_id)
        result.update(deployed=ok, deployment_url=url, deployment_id=dep_id)
        if ok:
            if args.channel == "preview":
                check_urls = entry.get("preview_verify_urls") or [
                    f"https://{label}.preview.casuconsulto.click/"]
                token_base = (f"https://{label}.preview."
                              f"casuconsulto.click")
            else:
                check_urls = entry.get("verify_urls")
                host = canonical_host(entry)
                token_base = f"https://{host}" if host else None
            checks = verify_urls(check_urls)
            result["verify"] = checks
            verified = bool(checks) and all(c["ok"] for c in checks)
            result["verified_live"] = verified
            if checks and not verified:
                warnings.append("deploy succeeded but verify checks did not all "
                                "return 200; verified_live=false")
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
