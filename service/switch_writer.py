#!/usr/bin/env python3
"""switch writer: the deploy-budget lazy tenant (cap 25).

one-box wave 3 (specs/one-box-optimization-plan.md): the
switch writer is the only part of deploy-budget that belongs
in the lazy python host — heap inspection 2026-12-23 verdict
was writer-only <=25mb, ingest/backup/ssr stay in the
canonical budget unit (streamed there, rollback untouched).
this module is deliberately thin: toggle.py sibling + stdlib,
no ingest/backup/app imports, so its marginal footprint is
the switch table and one ledger insert.

routes (tenant-prefixed, as the lazy host dispatches
/<tenant>/...; canonical /budget/switch* stays in app.py):
    GET  /switch-writer/health            public liveness
    GET  /switch-writer/switch/<slug>/mode  public mode read
    GET  /switch-writer/switch            bearer: all switches
    GET  /switch-writer/switch/<slug>     bearer: one switch
    POST /switch-writer/switch/<slug>     bearer: flip, ledgered

env (per-instance, set by tenant-hosts/python-tenants.json):
BUDGET_DB (prod instance: the canonical ledger db — the
writer is real; preview instance: its own db under the host
root, flips there touch nothing canonical), BUDGET_TOKEN_FILE
(file to read the bearer from: prod points at the canonical
.env and only the BUDGET_TOKEN line is read — backup s3/r2
keys in that file never enter this tenant's environ; preview
points at its secret dir, absent = fail closed 401).

flip semantics mirror app.flip_switch exactly: mode + reason
+ updated_by required, ledger channel=switch, charge
unbudgeted, status deployed. the ledger insert is duplicated
here in miniature rather than importing app.py (which would
drag ingest/backup into the tenant); column list must stay in
step with app._insert_entry.
"""

import hmac
import json
import os
import re
import sqlite3
import uuid
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler
from urllib.parse import unquote, urlparse

import toggle  # sibling: switch table + slug/mode rules

HERE = os.path.dirname(os.path.abspath(__file__))
LEDGER_COLUMNS = [
    "id", "requested_at", "requester", "project",
    "vercel_project", "environment", "channel", "reason_what",
    "reason_why_prod", "reason_verified", "status", "charge",
    "justification", "confirmed_by", "deployment_id",
    "deployment_url", "outcome", "verified_live", "defect",
    "emergency", "deploy_token", "token_minted_at",
    "token_verified_at", "token_verify_url", "token_observed",
    "verification_note", "created_at", "updated_at",
]


def _iso_now():
    return datetime.now(timezone.utc).strftime(
        "%Y-%m-%dT%H:%M:%SZ")


def _clean(value):
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def db_path():
    return os.environ.get(
        "BUDGET_DB", os.path.join(HERE, "data", "budget.db"))


def bearer_token():
    """The configured bearer, or "" (fail closed).

    env BUDGET_TOKEN wins (tests, direct runs); else read only
    the BUDGET_TOKEN line of BUDGET_TOKEN_FILE — the canonical
    .env also holds backup keys, which this tenant must not
    load. a bare-token file (no KEY= shape) is accepted too."""
    token = os.environ.get("BUDGET_TOKEN", "")
    if token:
        return token
    path = os.environ.get("BUDGET_TOKEN_FILE", "")
    if not path:
        return ""
    try:
        with open(path) as fh:
            for line in fh:
                line = line.strip()
                if line.startswith("BUDGET_TOKEN="):
                    return line.split("=", 1)[1].strip().strip(
                        "\"'")
                if line and "=" not in line and \
                        not line.startswith("#"):
                    return line
    except OSError:
        return ""
    return ""


def connect(path=None):
    """Ledger db connection; switch table ensured. the ledger
    table itself is app.py's schema — created by the canonical
    service; a preview db gets a minimal ledger here so flips
    ledger identically in both envs."""
    path = path or db_path()
    os.makedirs(os.path.dirname(os.path.abspath(path)),
                exist_ok=True)
    conn = sqlite3.connect(path, timeout=10)
    conn.row_factory = sqlite3.Row
    toggle.init(conn)
    conn.execute(
        "CREATE TABLE IF NOT EXISTS ledger ("
        "id TEXT PRIMARY KEY, requested_at TEXT NOT NULL,"
        "requester TEXT, project TEXT NOT NULL,"
        "vercel_project TEXT,"
        "environment TEXT NOT NULL DEFAULT 'production',"
        "channel TEXT NOT NULL DEFAULT 'vercel',"
        "reason_what TEXT, reason_why_prod TEXT,"
        "reason_verified TEXT, status TEXT NOT NULL,"
        "charge TEXT, justification TEXT, confirmed_by TEXT,"
        "deployment_id TEXT, deployment_url TEXT, outcome TEXT,"
        "verified_live INTEGER,"
        "defect INTEGER NOT NULL DEFAULT 0,"
        "emergency INTEGER NOT NULL DEFAULT 0,"
        "created_at TEXT NOT NULL, updated_at TEXT NOT NULL,"
        "deploy_token TEXT, token_minted_at TEXT,"
        "token_verified_at TEXT, token_verify_url TEXT,"
        "token_observed TEXT, verification_note TEXT)")
    conn.commit()
    return conn


def flip_switch(conn, slug, payload, at_iso=None):
    """Flip a switch + ledger it. (result, error, missing):
    exactly one of result/error is set. mirrors app.flip_switch
    field-for-field so a flip through either surface reads the
    same in the ledger."""
    at_iso = at_iso or _iso_now()
    if not toggle.valid_slug(slug):
        return None, "invalid slug", []
    payload = payload if isinstance(payload, dict) else {}
    mode = _clean(payload.get("mode"))
    reason = _clean(payload.get("reason"))
    updated_by = _clean(payload.get("updated_by")) \
        or _clean(payload.get("requester"))
    missing = [n for n, v in (("mode", mode), ("reason", reason),
                              ("updated_by", updated_by))
               if not v]
    if missing:
        return None, "missing required fields", missing
    if mode not in toggle.MODES:
        return None, "mode must be prod or preview", []
    before, after = toggle.set_switch(
        conn, slug, mode, updated_by, reason, at_iso)
    fields = {
        "project": slug, "requester": updated_by,
        "vercel_project": slug, "channel": "switch",
        "environment": "preview" if mode == "preview"
                       else "production",
        "reason_what": f"switch {slug}: {before['mode']} -> {mode}",
        "reason_why_prod": reason,
        "reason_verified": "switch api flip; ssr router reads "
                           "the switch per request",
        "status": "deployed", "charge": "unbudgeted",
    }
    entry_id = str(uuid.uuid4())
    values = []
    for column in LEDGER_COLUMNS:
        if column == "id":
            values.append(entry_id)
        elif column in ("requested_at", "created_at",
                        "updated_at"):
            values.append(at_iso)
        elif column in ("defect", "emergency"):
            values.append(0)
        else:
            values.append(fields.get(column))
    conn.execute(
        f"INSERT INTO ledger ({', '.join(LEDGER_COLUMNS)}) "
        f"VALUES ({', '.join('?' * len(LEDGER_COLUMNS))})",
        values)
    conn.commit()
    return {"before": before, "after": after,
            "ledger_id": entry_id}, None, []


class Handler(BaseHTTPRequestHandler):
    """Lazy-tenant handler; see module docstring for routes."""

    server_version = "switch-writer/1.0"
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):
        pass

    def _send_json(self, code, obj):
        data = json.dumps(obj, ensure_ascii=False,
                          indent=1).encode()
        self.send_response(code)
        self.send_header("Content-Type",
                         "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(data)

    def _authed(self):
        token = bearer_token()
        if not token:
            return False
        auth = self.headers.get("Authorization", "")
        supplied = auth[7:] if auth.startswith("Bearer ") else ""
        return hmac.compare_digest(supplied, token)

    def _route(self):
        """Path after the tenant segment, normalized."""
        path = urlparse(self.path).path.rstrip("/") or "/"
        prefix = "/switch-writer"
        if path == prefix:
            return "/"
        if path.startswith(prefix + "/"):
            return path[len(prefix):]
        return path

    def do_GET(self):
        path = self._route()
        if path == "/health":
            return self._send_json(200, {
                "ok": True, "service": "switch-writer"})
        mode_match = re.fullmatch(r"/switch/([^/]+)/mode", path)
        if mode_match:
            slug = unquote(mode_match.group(1))
            if not toggle.valid_slug(slug):
                return self._send_json(
                    400, {"error": "invalid slug"})
            conn = connect()
            try:
                switch = toggle.get_switch(conn, slug)
            finally:
                conn.close()
            return self._send_json(200, {
                "slug": slug, "mode": switch["mode"]})
        if path != "/switch" and not re.fullmatch(
                r"/switch/[^/]+", path):
            return self._send_json(
                404, {"error": "no such route"})
        if not self._authed():
            return self._send_json(
                401, {"error": "bearer token required"})
        conn = connect()
        try:
            if path == "/switch":
                return self._send_json(200, {
                    "switches": toggle.list_switches(conn)})
            slug = unquote(path.split("/")[2])
            if not toggle.valid_slug(slug):
                return self._send_json(
                    400, {"error": "invalid slug"})
            return self._send_json(200, {
                "switch": toggle.get_switch(conn, slug)})
        finally:
            conn.close()

    do_HEAD = do_GET

    def do_POST(self):
        path = self._route()
        match = re.fullmatch(r"/switch/([^/]+)", path)
        if not match:
            return self._send_json(
                404, {"error": "no such route"})
        if not self._authed():
            return self._send_json(
                401, {"error": "bearer token required"})
        length = int(self.headers.get("Content-Length") or 0)
        if length > 64 * 1024:
            self.close_connection = True
            return self._send_json(
                413, {"error": "body over the 64k cap"})
        raw = self.rfile.read(length) if length else b""
        try:
            payload = json.loads(raw.decode()) if raw else {}
        except (ValueError, UnicodeDecodeError) as exc:
            return self._send_json(400, {"error": str(exc)})
        conn = connect()
        try:
            result, error, missing = flip_switch(
                conn, unquote(match.group(1)), payload)
        finally:
            conn.close()
        if error:
            return self._send_json(400, {
                "error": error, "missing": missing})
        return self._send_json(200, result)
