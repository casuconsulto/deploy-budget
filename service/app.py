#!/usr/bin/env python3
"""deployment budget api — phase 1 (shadow mode), dec 11 2026.

why this exists: vercel's free tier allows 100 deployments per
rolling 24h across every project, and dec 11 2026 we made 103.
the scarcity is real, shared, and invisible until it bites. this
service makes it legible: per-project allotments over an
allocatable pool of 90, borrowing only from unused allotment with
oz's confirmation + written justification, defect fixes drawing
the reserve, every deployment a tracked ledger request with a
three-field reason from the requesting agent, and reconciliation
against vercel's deployment list so a deployment with no ledger
request is a charged, flagged bypass — not a hope. contract:
../SPEC.md (defaults accepted by oz dec 11 2026: denominator =
distinct projects deployed in trailing 30d, allocatable 90 /
reserve 10+, shadow mode first).

unlimited mode (BUDGET_UNLIMITED, default on since oz's ruling
dec 16 2026: vercel is exiting, so there is no deploy budget;
the driver stays as the consistent deploy shape + accounting):
every channel is approved with charge `unbudgeted`, no allotment,
borrow, reserve, or hard gate ever applies, and the ledger,
manifests, deploy tokens, and reconciliation keep recording
exactly as before. BUDGET_UNLIMITED=0 restores the legacy
vercel-budget math below, kept for history/reversibility.

shadow mode (BUDGET_SHADOW, default on): the api records every
request and reports the gate decision it *would* make; it never
blocks. blocking is the driver's phase-2 behavior. an outcome
reported for a gated/requested entry (deployed anyway, shadow)
is accepted and charged allotment -> reserve (defect) ->
overdraft, so the ledger stays true while enforcement is off.

channels: `vercel` deployments are budgeted; `ingest` entries
(the companion ingest/ssr channel, INGEST-SPEC.md), `preview`
entries (rsync to <label>.preview.casuconsulto.click on the
cloudzy box), and `service` entries (systemd services deployed
by the driver from a declarative manifest, e.g. this service
itself) are recorded in the same ledger with charge
`unbudgeted` and never consume vercel slots. no per-project
deployment scripts anywhere: registry entries are manifests,
the driver is the only executor (oz, dec 11 2026 ~23:54 cst).

deploy tokens (oz, dec 11 2026 ~23:25 cst): the driver mints a
unique token per deployment (`<label>-<128-bit random>`),
records it here at request time, injects it into the artifact
as `/.deploy-token`, and a deployment is only successful when
that exact token is fetched back from the live surface. the
token is a proof-of-deployment nonce, publicly fetchable by
design — not a credential, grants no api access — so the ledger
stores it in full. bypass entries have no token; that absence
is exactly what keeps them distinguishable. outcome with
token_verified=false lands status `unverified`, not deployed.

phase 2 (same process, same port): the ingest
channel itself lives in ingest.py beside this file — bundle
submit/activate/rollback/status under /ingest, active-bundle
files served public under /ingest/<project>/active/<path>
(rendered output is the public site; metadata stays authed).

stdlib only, sqlite ledger, bearer auth on everything except
GET /budget/health (liveness only, no data) and
GET /budget/.deploy-token (the public proof-of-deployment nonce
for this service's own driver deployment; grants no access).
the ledger carries internal deliberation and is never public.
caddy terminates tls in front on api.casuconsulto.click; this
binds 127.0.0.1.

env: BUDGET_PORT (8008), BUDGET_DB (./data/budget.db),
BUDGET_TOKEN (bearer; unset = everything authed fails closed),
VERCEL_TOKEN (reconciliation reads; absent = reconciliation
reports labeled stale/error and manual import still works),
VERCEL_TEAM_ID (optional teamId on vercel api calls),
BUDGET_SHADOW (default "1"), BUDGET_UNLIMITED (default "1";
"0" = legacy vercel budget), DEPLOY_TOKEN_FILE (this service's
deploy-token file; default ../.deploy-token beside the service
dir, i.e. <remote_dir>/.deploy-token where the driver writes it),
INGEST_ROOT (bundle store; default
data/ingest beside the db), INGEST_CI_SECRET (optional shared
secret for the ci webhook stub), INGEST_PUBLIC_ORIGIN (origin
for relative verify urls).
"""

import hashlib
import hmac
import inspect
import json
import os
import re
import shutil
import sqlite3
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

import backup as backup_channel  # sibling: durable off-box backup
import ingest as ingest_channel  # sibling module: phase 2 channel
import toggle  # sibling module: prod/preview switch + ssr router

BASE = "/budget"
# wave 3 cap work: bounded request threads + one ingest at a
# time (the heavy spike), capped proxy fetches and json bodies
# — heap transients are bounded by construction, not by hope.
MAX_THREADS = int(os.environ.get("BUDGET_MAX_THREADS", "16"))
MAX_FETCH_BYTES = 32 * 1024 * 1024
MAX_JSON_BYTES = 2 * 1024 * 1024
INGEST_SEMAPHORE = threading.BoundedSemaphore(1)
LIMIT = 100            # vercel physics: deployments / rolling 24h
ALLOCATABLE = 90       # pool split into per-project allotments
WINDOW = timedelta(hours=24)
DENOM_WINDOW = timedelta(days=30)
RECONCILE_EVERY = 15 * 60  # seconds; timer + lazy-on-read staleness
REASON_FIELDS = ("reason_what", "reason_why_prod", "reason_verified")
CHARGED_STATUSES = ("approved", "deployed", "failed", "bypass",
                    "unverified")
STATUSES = ("requested", "gated", "approved", "deployed",
            "failed", "bypass", "unverified")
TOKEN_RE = re.compile(r"^[a-z0-9][a-z0-9-]*-[a-z2-7]{16,64}$")
# vercel has no endpoint to query rate-limit state (checked dec 11
# 2026: rest api errors doc gives limit numbers only inside a
# rate_limited error body, per endpoint). a community answer claims
# rate-limit headers ride api responses; capture is allowlisted to
# exactly those names so the claim gets tested on traffic we already
# make, and nothing else from the response is ever stored.
RATE_LIMIT_HEADER_PREFIXES = ("x-ratelimit-", "ratelimit-",
                              "x-rate-limit-", "rate-limit-")
RATE_LIMIT_HEADERS = frozenset({"retry-after"})
# columns added after first deploy; connect() migrates in place
# so the live ec2 ledger keeps its history.
TOKEN_COLUMNS = {
    "deploy_token": "TEXT",
    "token_minted_at": "TEXT",
    "token_verified_at": "TEXT",
    "token_verify_url": "TEXT",
    "token_observed": "TEXT",
    "verification_note": "TEXT",
}
HERE = os.path.dirname(os.path.abspath(__file__))

SCHEMA = """
CREATE TABLE IF NOT EXISTS ledger (
    id TEXT PRIMARY KEY,
    requested_at TEXT NOT NULL,
    requester TEXT,
    project TEXT NOT NULL,
    vercel_project TEXT,
    environment TEXT NOT NULL DEFAULT 'production',
    channel TEXT NOT NULL DEFAULT 'vercel',
    reason_what TEXT, reason_why_prod TEXT, reason_verified TEXT,
    status TEXT NOT NULL,
    charge TEXT,
    justification TEXT,
    confirmed_by TEXT,
    deployment_id TEXT,
    deployment_url TEXT,
    outcome TEXT,
    verified_live INTEGER,
    defect INTEGER NOT NULL DEFAULT 0,
    emergency INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL,
    updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ledger_requested ON ledger(requested_at);
CREATE INDEX IF NOT EXISTS ledger_project ON ledger(project);
CREATE UNIQUE INDEX IF NOT EXISTS ledger_deployment
    ON ledger(deployment_id) WHERE deployment_id IS NOT NULL;
CREATE TABLE IF NOT EXISTS deployments_seen (
    deployment_id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    created_at TEXT NOT NULL,
    url TEXT, state TEXT, target TEXT,
    source TEXT NOT NULL,
    first_seen_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS seen_created ON deployments_seen(created_at);
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);
"""


# ---------------------------------------------------------------- time

def now_utc():
    """Current time, tz-aware utc. all stored timestamps are utc iso."""
    return datetime.now(timezone.utc)


def iso(dt):
    """Serialize a datetime as utc iso with a Z suffix."""
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def parse_ts(value):
    """Parse iso / epoch-ms / epoch-s into an aware utc datetime.

    vercel's api speaks epoch milliseconds (`created`); humans and
    manual imports speak iso. both land here. raises ValueError on
    anything else — a deployment with no usable time cannot be
    windowed, so it cannot be silently accepted.
    """
    if isinstance(value, (int, float)) and not isinstance(value, bool):
        seconds = value / 1000.0 if value > 1e11 else float(value)
        return datetime.fromtimestamp(seconds, timezone.utc)
    if isinstance(value, str) and value.strip():
        text = value.strip()
        if re.fullmatch(r"\d+(\.\d+)?", text):
            return parse_ts(float(text))
        dt = datetime.fromisoformat(text.replace("Z", "+00:00"))
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        return dt.astimezone(timezone.utc)
    raise ValueError(f"unparseable timestamp: {value!r}")


# ---------------------------------------------------------------- store

def db_path():
    """Where the sqlite ledger lives (env BUDGET_DB)."""
    return os.environ.get("BUDGET_DB", os.path.join(HERE, "data",
                                                    "budget.db"))


def deploy_token_path():
    """This service's own deploy-token file.

    env DEPLOY_TOKEN_FILE, else ../.deploy-token beside the
    service dir — on the box that is
    /home/ubuntu/deploy-budget/.deploy-token, exactly where the
    driver's service channel writes it (remote_dir/.deploy-token).
    the token is a public proof-of-deployment nonce, so
    GET /budget/.deploy-token serves it unauthenticated, like
    health; absent file = 404, never an invented token.
    """
    return os.environ.get(
        "DEPLOY_TOKEN_FILE",
        os.path.join(os.path.dirname(HERE), ".deploy-token"))


def connect(path=None):
    """Open the ledger db, creating schema if needed."""
    path = path or db_path()
    os.makedirs(os.path.dirname(os.path.abspath(path)), exist_ok=True)
    conn = sqlite3.connect(path)
    conn.row_factory = sqlite3.Row
    conn.executescript(SCHEMA)
    existing = {r["name"] for r in
                conn.execute("PRAGMA table_info(ledger)")}
    for name, decl in TOKEN_COLUMNS.items():
        if name not in existing:
            conn.execute(f"ALTER TABLE ledger ADD COLUMN {name} {decl}")
    conn.commit()
    # ingest tables + store dirs ride the same db/process; root is
    # INGEST_ROOT or data/ingest beside this db file.
    ingest_channel.init(conn, ingest_channel.ingest_root(path))
    toggle.init(conn)
    return conn


def seed_projects():
    """The 28 known vercel projects (projects.json) — denominator
    fallback until reconciliation supplies trailing-30d data."""
    with open(os.path.join(HERE, "projects.json")) as fh:
        return list(json.load(fh)["projects"])


def meta_get(conn, key):
    """Read one meta value (reconciliation bookkeeping), or None."""
    row = conn.execute("SELECT value FROM meta WHERE key=?",
                       (key,)).fetchone()
    return row["value"] if row else None


def meta_set(conn, key, value):
    """Write one meta value."""
    conn.execute("INSERT INTO meta VALUES (?,?) "
                 "ON CONFLICT(key) DO UPDATE SET value=excluded.value",
                 (key, value))


def extract_rate_limit_headers(headers):
    """Allowlisted rate-limit headers from a response, name -> value.

    Accepts an http.client.HTTPMessage, a dict, or None. Names are
    lowercased; only RATE_LIMIT_HEADERS / RATE_LIMIT_HEADER_PREFIXES
    survive, so cookies, request ids, and anything credential-shaped
    are never captured. Empty dict means vercel sent none — that is
    itself the measurement.
    """
    if headers is None:
        return {}
    items = headers.items() if hasattr(headers, "items") else []
    out = {}
    for name, value in items:
        key = str(name).strip().lower()
        if key in RATE_LIMIT_HEADERS or \
                key.startswith(RATE_LIMIT_HEADER_PREFIXES):
            out[key] = str(value)
    return out


def rate_limit_observation(conn):
    """Last stored vercel rate-limit header observation, or None."""
    raw = meta_get(conn, "vercel_rate_limit")
    if not raw:
        return None
    try:
        return json.loads(raw)
    except ValueError:
        return None


def store_rate_limit_observation(conn, observation, at):
    """Persist one header observation (success or http failure)."""
    observation = dict(observation)
    observation["observed_at"] = iso(at)
    observation.setdefault("endpoint", "GET /v6/deployments")
    meta_set(conn, "vercel_rate_limit", json.dumps(observation))
    return observation


def entry_dict(row):
    """Shape one ledger row as the api's entry object."""
    out = dict(row)
    for flag in ("verified_live", "defect", "emergency"):
        out[flag] = None if out[flag] is None else bool(out[flag])
    return out


def get_entry(conn, entry_id):
    """One ledger entry by id, or None."""
    row = conn.execute("SELECT * FROM ledger WHERE id=?",
                       (entry_id,)).fetchone()
    return entry_dict(row) if row else None


# ---------------------------------------------------------------- math

def allotment_for(denominator):
    """floor(90 / denominator); 3 at the dec 11 denominator of 28."""
    return ALLOCATABLE // denominator if denominator > 0 else 0


def reserve_for(denominator):
    """100 - allotment*denominator (16 at 28: 6 remainder + 10 held)."""
    return LIMIT - allotment_for(denominator) * denominator


def denominator_at(conn, at):
    """(count, source, projects) for the trailing-30d denominator.

    only a full vercel sweep (source=vercel reconciliation, the
    trailing-30d deployment list) moves the denominator: it
    stores the distinct deployed projects in meta, and that list
    is the denominator until the next sweep. a manual import is
    partial by nature — letting it shrink the denominator to
    whatever projects happened to be in the import would hand
    out allotments of 90. before any sweep, the seed list of 28
    known projects stands in, labeled `seed`.
    """
    raw = meta_get(conn, "denominator_projects")
    if raw:
        projects = json.loads(raw)
        if projects:
            return len(projects), "deployments", projects
    seed = seed_projects()
    return len(seed), "seed", seed


def window_charges(conn, at):
    """Charge tallies over the rolling window ending at `at`.

    counts charged ledger entries (approved/deployed/failed/bypass,
    channel=vercel) with requested_at in (at-24h, at]. returns
    per-project used/borrowed/lent/reserve/overdraft plus the
    global reserve/overdraft totals. approved counts: the slot is
    spoken for from approval, not from vercel's say-so.
    """
    rows = conn.execute(
        "SELECT project, charge FROM ledger WHERE channel='vercel' "
        "AND status IN (%s) AND charge IS NOT NULL "
        "AND requested_at > ? AND requested_at <= ?"
        % ",".join("?" * len(CHARGED_STATUSES)),
        (*CHARGED_STATUSES, iso(at - WINDOW), iso(at))).fetchall()
    per = {}

    def slot(project):
        return per.setdefault(project, {"used": 0, "borrowed": 0,
                                        "lent": 0, "reserve": 0,
                                        "overdraft": 0})
    reserve_used = overdraft = 0
    for row in rows:
        charge, project = row["charge"], row["project"]
        if charge == "allotment":
            slot(project)["used"] += 1
        elif charge.startswith("borrowed:"):
            slot(project)["borrowed"] += 1
            slot(charge.split(":", 1)[1])["lent"] += 1
        elif charge == "reserve":
            slot(project)["reserve"] += 1
            reserve_used += 1
        elif charge == "overdraft":
            slot(project)["overdraft"] += 1
            overdraft += 1
    return per, reserve_used, overdraft


def rolling_count(conn, at):
    """(count, oldest_in_window) — vercel deployments in (at-24h, at].

    union of seen vercel deployments and charged ledger entries,
    deduped by deployment_id: an approved entry with no deployment
    yet still holds a slot (last-known + ledger charges since,
    per spec failure modes), and once its outcome lands with the
    deployment id the pair counts once. bypass entries carry
    their deployment id, so they dedupe against the seen row.
    """
    seen = conn.execute(
        "SELECT deployment_id, created_at FROM deployments_seen "
        "WHERE created_at > ? AND created_at <= ?",
        (iso(at - WINDOW), iso(at))).fetchall()
    keys = {r["deployment_id"]: r["created_at"] for r in seen}
    rows = conn.execute(
        "SELECT id, deployment_id, requested_at FROM ledger "
        "WHERE channel='vercel' AND status IN (%s) "
        "AND charge IS NOT NULL AND requested_at > ? "
        "AND requested_at <= ?"
        % ",".join("?" * len(CHARGED_STATUSES)),
        (*CHARGED_STATUSES, iso(at - WINDOW), iso(at))).fetchall()
    for row in rows:
        key = row["deployment_id"] or f"ledger:{row['id']}"
        keys.setdefault(key, row["requested_at"])
    oldest = min(keys.values()) if keys else None
    return len(keys), (parse_ts(oldest) if oldest else None)


def unused_allotment(per, allotment, project):
    """A project's giveable headroom: allotment - used - lent."""
    slot = per.get(project, {})
    return allotment - slot.get("used", 0) - slot.get("lent", 0)


def propose_donor(per, allotment, borrower, candidates):
    """Donor with the largest unused allotment, or None.

    only projects actually holding unused allotment can lend —
    the donor gives something up. ties break alphabetically so
    the proposal is deterministic and testable.
    """
    best = None
    for project in sorted(candidates):
        if project == borrower:
            continue
        unused = unused_allotment(per, allotment, project)
        if unused > 0 and (best is None or unused > best[1]):
            best = (project, unused)
    return best[0] if best else None


def budget_state(conn, at=None):
    """The GET /budget object: physics + policy + per-project bars."""
    at = at or now_utc()
    denom, source, denom_projects = denominator_at(conn, at)
    allotment = allotment_for(denom)
    reserve_total = reserve_for(denom)
    per, reserve_used, overdraft = window_charges(conn, at)
    rolling, oldest = rolling_count(conn, at)
    projects = {}
    for project in sorted(set(denom_projects) | set(per)):
        slot = per.get(project, {"used": 0, "borrowed": 0, "lent": 0,
                                 "reserve": 0, "overdraft": 0})
        projects[project] = {
            **slot,
            "allotment": None if unlimited_mode() else allotment,
            "headroom": (None if unlimited_mode()
                         else unused_allotment(per, allotment,
                                               project)),
            "total": (slot["used"] + slot["borrowed"]
                      + slot["reserve"] + slot["overdraft"]),
        }
    token_rows = conn.execute(
        "SELECT status, deploy_token, token_verified_at FROM ledger "
        "WHERE requested_at > ? AND requested_at <= ?",
        (iso(at - WINDOW), iso(at))).fetchall()
    tokens = {
        "verified": sum(1 for r in token_rows
                        if r["token_verified_at"]),
        "unverified": sum(1 for r in token_rows
                          if r["status"] == "unverified"),
        "bypass_without_token": sum(
            1 for r in token_rows
            if r["status"] == "bypass" and not r["deploy_token"]),
    }
    last_recon = meta_get(conn, "last_reconcile_at")
    recon_error = meta_get(conn, "last_reconcile_error")
    stale = True
    if last_recon:
        stale = (at - parse_ts(last_recon)).total_seconds() \
            > RECONCILE_EVERY
    unlimited = unlimited_mode()
    return {
        "generated_at": iso(at),
        "shadow": shadow_mode(),
        "unlimited": unlimited,
        "rolling_count": rolling,
        "limit": None if unlimited else LIMIT,
        "hard_gated": False if unlimited else rolling >= LIMIT,
        "next_slot_free_at": (None if unlimited else
                              iso(oldest + WINDOW)
                              if rolling >= LIMIT and oldest else None),
        "denominator": denom,
        "denominator_source": source,
        "allotment": None if unlimited else allotment,
        "allocatable": None if unlimited else ALLOCATABLE,
        "reserve_total": None if unlimited else reserve_total,
        "reserve_used": reserve_used,
        "reserve_remaining": (None if unlimited
                              else reserve_total - reserve_used),
        "overdraft_count": overdraft,
        "deploy_tokens": tokens,
        "projects": projects,
        "backup": backup_channel.backup_status(
            meta_get(conn, "backup_status"), at),
        "reconciliation": {
            "last_at": last_recon,
            "source": meta_get(conn, "last_reconcile_source"),
            "stale": stale,
            "error": recon_error,
            # actual vercel response headers from the last sweep,
            # allowlisted; headers={} is a real observation (vercel
            # sent none), None means no sweep has captured yet.
            "vercel_rate_limit": rate_limit_observation(conn),
        },
    }


def shadow_mode():
    """Shadow unless BUDGET_SHADOW says otherwise (default on)."""
    return os.environ.get("BUDGET_SHADOW", "1") not in ("0", "false", "")


def unlimited_mode():
    """Unlimited unless BUDGET_UNLIMITED=0 (default on, dec 16 2026).

    oz: vercel is exiting, no deploy budget needed; driver kept
    for consistent shape + accounting, budget effectively
    unlimited. accounting (ledger/tokens/reconcile) is unchanged.
    """
    return os.environ.get("BUDGET_UNLIMITED", "1") not in (
        "0", "false", "")


def charge_for(conn, project, at, defect=False):
    """Charge a deployment landing at `at` would take, in spec order.

    allotment -> reserve (defect/emergency only) -> overdraft.
    borrowing is never assigned here: it needs oz's confirmation,
    so it only happens through the borrow endpoint. used for
    bypass charging (window ending at the deployment's own time)
    and for shadow-mode outcomes on gated/requested entries.
    unlimited mode: always `unbudgeted` (accounting only).
    """
    if unlimited_mode():
        return "unbudgeted"
    denom, _, _ = denominator_at(conn, at)
    allotment = allotment_for(denom)
    per, reserve_used, _ = window_charges(conn, at)
    if unused_allotment(per, allotment, project) > 0:
        return "allotment"
    if defect and reserve_used < reserve_for(denom):
        return "reserve"
    return "overdraft"


# ---------------------------------------------------------------- requests

class BadRequest(Exception):
    """Validation failure carrying the missing-field list for 400s."""

    def __init__(self, message, missing=None):
        super().__init__(message)
        self.missing = missing or []


def _clean(value):
    """Strip a string field; empty/absent/non-string -> None."""
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def validate_request(payload):
    """Validate a POST /budget/requests body; return normalized fields.

    the three reason fields are mandatory for every channel: a
    request that cannot say what ships, why production now, and
    what was verified is a deploy that should not happen, and the
    400 names the empty fields so the requester sees which.
    """
    if not isinstance(payload, dict):
        raise BadRequest("body must be a json object")
    fields = {
        "project": _clean(payload.get("project")),
        "requester": _clean(payload.get("requester")),
        "vercel_project": _clean(payload.get("vercel_project")),
        "environment": _clean(payload.get("environment"))
                       or "production",
        "channel": _clean(payload.get("channel")) or "vercel",
        "justification": _clean(payload.get("justification")),
        "confirmed_by": _clean(payload.get("confirmed_by")),
        "defect": bool(payload.get("defect")),
        "emergency": bool(payload.get("emergency")),
        "deploy_token": _clean(payload.get("deploy_token")),
        "token_minted_at": _clean(payload.get("token_minted_at")),
    }
    if fields["deploy_token"] and not TOKEN_RE.match(
            fields["deploy_token"]):
        raise BadRequest("deploy_token must look like "
                         "<label>-<base32 random>")
    for name in REASON_FIELDS:
        fields[name] = _clean(payload.get(name))
    missing = [n for n in ("project", "requester", *REASON_FIELDS)
               if not fields[n]]
    if missing:
        raise BadRequest("missing required fields", missing)
    if fields["channel"] not in ("vercel", "ingest", "preview",
                                  "service", "dev"):
        raise BadRequest("channel must be vercel, ingest, "
                         "preview, service, or dev")
    if fields["environment"] not in ("production", "preview",
                                      "dev"):
        raise BadRequest("environment must be production, "
                         "preview, or dev")
    fields["vercel_project"] = fields["vercel_project"] \
        or fields["project"]
    return fields


def _insert_entry(conn, fields, status, charge, at,
                  requester=None, requested_at=None):
    """Insert one ledger row; return its id."""
    entry_id = str(uuid.uuid4())
    columns = [
        "id", "requested_at", "requester", "project",
        "vercel_project", "environment", "channel", "reason_what",
        "reason_why_prod", "reason_verified", "status", "charge",
        "justification", "confirmed_by", "deployment_id",
        "deployment_url", "outcome", "verified_live", "defect",
        "emergency", "deploy_token", "token_minted_at",
        "token_verified_at", "token_verify_url", "token_observed",
        "verification_note", "created_at", "updated_at",
    ]
    values = [
        entry_id, iso(requested_at or at),
        requester or fields.get("requester"), fields["project"],
        fields.get("vercel_project") or fields["project"],
        fields.get("environment") or "production",
        fields.get("channel") or "vercel",
        fields.get("reason_what"), fields.get("reason_why_prod"),
        fields.get("reason_verified"), status, charge,
        fields.get("justification"), fields.get("confirmed_by"),
        fields.get("deployment_id"), fields.get("deployment_url"),
        fields.get("outcome"), fields.get("verified_live"),
        1 if fields.get("defect") else 0,
        1 if fields.get("emergency") else 0,
        fields.get("deploy_token"), fields.get("token_minted_at"),
        fields.get("token_verified_at"),
        fields.get("token_verify_url"),
        fields.get("token_observed"),
        fields.get("verification_note"), iso(at), iso(at),
    ]
    conn.execute(
        f"INSERT INTO ledger ({', '.join(columns)}) "
        f"VALUES ({', '.join('?' * len(columns))})", values)
    return entry_id


def gate_decision(conn, fields, at):
    """(decision, status, charge, extra) for a fresh request.

    order: ingest/preview/service are unbudgeted -> hard gate
    (physics beats policy) -> own allotment -> reserve for defect/emergency
    with justification -> needs_borrow with a proposed donor.
    a defect fix without a justification is not silently
    reserve-charged; it comes back needs_justification so oz's
    words land in the ledger before the reserve is spent.
    """
    if unlimited_mode() or fields["channel"] in (
            "ingest", "preview", "service", "dev", "backup",
            "switch"):
        return "approved", "approved", "unbudgeted", {}
    state = budget_state(conn, at)
    if state["hard_gated"]:
        return "hard_gated", "gated", None, {
            "next_slot_free_at": state["next_slot_free_at"],
            "rolling_count": state["rolling_count"]}
    per, reserve_used, _ = window_charges(conn, at)
    allotment = state["allotment"]
    if unused_allotment(per, allotment, fields["project"]) > 0:
        return "approved", "approved", "allotment", {}
    if fields["defect"] or fields["emergency"]:
        if reserve_used >= state["reserve_total"]:
            return "needs_borrow", "requested", None, {
                "proposed_donor": propose_donor(
                    per, allotment, fields["project"],
                    state["projects"].keys()),
                "reserve_exhausted": True,
                "prompt": "reserve is exhausted; borrowing needs a "
                          "donor, oz's confirmation, and oz's "
                          "justification"}
        if not fields["justification"]:
            return "needs_justification", "requested", None, {
                "prompt": "defect/emergency reserve draw needs oz's "
                          "justification, verbatim"}
        return "approved", "approved", "reserve", {}
    donor = propose_donor(per, allotment, fields["project"],
                          state["projects"].keys())
    return "needs_borrow", "requested", None, {
        "proposed_donor": donor,
        "prompt": "allotment exhausted; borrowing needs oz's "
                  "confirmation naming the donor and oz's written "
                  "justification"}


def create_request(conn, payload, at=None):
    """Create a ledger request and return (entry, decision, extra).

    every request is retained, gated and denied included — how
    often the gate bites is a stat. in shadow mode the decision
    is reported, never enforced here.
    """
    at = at or now_utc()
    fields = validate_request(payload)
    decision, status, charge, extra = gate_decision(conn, fields, at)
    entry_id = _insert_entry(conn, fields, status, charge, at)
    conn.commit()
    return get_entry(conn, entry_id), decision, extra


def borrow(conn, entry_id, payload, at=None):
    """Attach donor + justification + confirmation; re-run the gate.

    borrowing is argued, not taken: justification (oz's words,
    verbatim) and confirmation are both required, the donor must
    actually hold unused allotment right now, and the hard gate
    still applies. a defect/emergency entry may instead draw
    reserve with justification and no donor. returns
    (entry, decision, extra); raises BadRequest / LookupError.
    """
    at = at or now_utc()
    entry = get_entry(conn, entry_id)
    if entry is None:
        raise LookupError("no such request")
    if entry["status"] not in ("requested", "gated"):
        raise BadRequest(f"request is {entry['status']}, "
                         "not awaiting a borrow")
    if unlimited_mode():
        # legacy gated/requested entry from the budgeted era:
        # no budget anymore, approve unbudgeted, keep the audit.
        conn.execute("UPDATE ledger SET status='approved',"
                     " charge='unbudgeted', updated_at=? WHERE id=?",
                     (iso(at), entry_id))
        conn.commit()
        return get_entry(conn, entry_id), "approved", {}
    if not isinstance(payload, dict):
        raise BadRequest("body must be a json object")
    justification = _clean(payload.get("justification"))
    donor = _clean(payload.get("donor")) \
        or _clean(payload.get("borrow_from"))
    confirmed_by = _clean(payload.get("confirmed_by")) \
        or ("oz" if payload.get("confirmed") else None)
    missing = [n for n, v in (("justification", justification),
                              ("confirmed_by", confirmed_by))
               if not v]
    if missing:
        raise BadRequest("borrow needs oz's justification and "
                         "confirmation", missing)
    state = budget_state(conn, at)
    if state["hard_gated"]:
        conn.execute("UPDATE ledger SET status='gated',"
                     " justification=?, confirmed_by=?,"
                     " updated_at=? WHERE id=?",
                     (justification, confirmed_by, iso(at), entry_id))
        conn.commit()
        return get_entry(conn, entry_id), "hard_gated", {
            "next_slot_free_at": state["next_slot_free_at"],
            "rolling_count": state["rolling_count"]}
    per, reserve_used, _ = window_charges(conn, at)
    allotment = state["allotment"]
    if donor is None and (entry["defect"] or entry["emergency"]):
        if reserve_used >= state["reserve_total"]:
            raise BadRequest("reserve is exhausted")
        charge = "reserve"
    elif donor is None:
        raise BadRequest("donor required", ["donor"])
    elif donor == entry["project"]:
        raise BadRequest("a project cannot borrow from itself")
    elif unused_allotment(per, allotment, donor) <= 0:
        proposal = propose_donor(per, allotment, entry["project"],
                                 state["projects"].keys())
        conn.execute("UPDATE ledger SET justification=?,"
                     " confirmed_by=?, updated_at=? WHERE id=?",
                     (justification, confirmed_by, iso(at), entry_id))
        conn.commit()
        return get_entry(conn, entry_id), "needs_borrow", {
            "proposed_donor": proposal,
            "prompt": f"{donor} has no unused allotment in this "
                      "window"}
    else:
        charge = f"borrowed:{donor}"
    conn.execute("UPDATE ledger SET status='approved', charge=?,"
                 " justification=?, confirmed_by=?, updated_at=? "
                 "WHERE id=?",
                 (charge, justification, confirmed_by, iso(at),
                  entry_id))
    conn.commit()
    return get_entry(conn, entry_id), "approved", {}


def record_outcome(conn, entry_id, payload, at=None):
    """Record deployment id/url, ready/error, verified-live, and
    deploy-token verification evidence.

    status becomes deployed (ready) or failed (error) — the
    attempt consumed the slot either way. an entry that was
    gated/requested and deployed anyway (shadow mode, or an
    emergency) gets charged here, allotment -> reserve (defect)
    -> overdraft, so the ledger never undercounts reality.
    """
    at = at or now_utc()
    entry = get_entry(conn, entry_id)
    if entry is None:
        raise LookupError("no such request")
    if not isinstance(payload, dict):
        raise BadRequest("body must be a json object")
    outcome = _clean(payload.get("outcome"))
    if outcome is not None and outcome not in ("ready", "error"):
        raise BadRequest("outcome must be ready or error")
    deployment_id = _clean(payload.get("deployment_id"))
    deployment_url = _clean(payload.get("deployment_url"))
    verified = payload.get("verified_live")
    # deploy-token verification evidence (oz dec 11 2026): the
    # driver fetches /.deploy-token from the live surface and
    # reports what it observed. token_verified=false, or an
    # observed token that is not the minted one, means the
    # deployment is NOT successful: status unverified, however
    # green the deploy command looked.
    token_verified = payload.get("token_verified")
    token_observed = _clean(payload.get("token_observed"))
    token_verify_url = _clean(payload.get("token_verify_url"))
    verification_note = _clean(payload.get("verification_note")) \
        or _clean(payload.get("note"))
    token_ok = token_verified is True and (
        token_observed is None
        or token_observed == entry["deploy_token"])
    token_bad = token_verified is False or (
        token_observed is not None
        and entry["deploy_token"]
        and token_observed != entry["deploy_token"])
    charge = entry["charge"]
    if entry["channel"] == "vercel" and charge is None:
        charge = charge_for(conn, entry["project"], at,
                            defect=bool(entry["defect"]
                                        or entry["emergency"]))
    if outcome == "error":
        status = "failed"
    elif token_bad:
        status = "unverified"
    else:
        status = "deployed"
    conn.execute(
        "UPDATE ledger SET status=?, charge=?,"
        " deployment_id=COALESCE(?, deployment_id),"
        " deployment_url=COALESCE(?, deployment_url),"
        " outcome=COALESCE(?, outcome),"
        " verified_live=COALESCE(?, verified_live),"
        " token_verified_at=COALESCE(?, token_verified_at),"
        " token_verify_url=COALESCE(?, token_verify_url),"
        " token_observed=COALESCE(?, token_observed),"
        " verification_note=COALESCE(?, verification_note),"
        " updated_at=? WHERE id=?",
        (status, charge, deployment_id, deployment_url, outcome,
         None if verified is None else (1 if verified else 0),
         iso(at) if token_ok else None,
         token_verify_url, token_observed, verification_note,
         iso(at), entry_id))
    if deployment_id and entry["channel"] == "vercel":
        _upsert_seen(conn, {
            "deployment_id": deployment_id,
            "project": entry["vercel_project"] or entry["project"],
            "created_at": at, "url": deployment_url,
            "state": outcome, "target": entry["environment"]},
            source="outcome", at=at)
    conn.commit()
    return get_entry(conn, entry_id)


def ledger_query(conn, filters):
    """Ledger entries, newest first, filterable per spec.

    filters: project, requester, status, channel, window
    (hours as a number, or `24h`/`7d`), since (iso), limit
    (default 200, cap 1000). reasons + justifications inline —
    this is the authed reporting surface.
    """
    clauses, params = [], []
    for key in ("project", "requester", "status", "channel"):
        if filters.get(key):
            clauses.append(f"{key}=?")
            params.append(filters[key])
    since = None
    if filters.get("since"):
        since = parse_ts(filters["since"])
    elif filters.get("window"):
        raw = str(filters["window"]).strip().lower()
        match = re.fullmatch(r"(\d+(?:\.\d+)?)([hd])?", raw)
        if not match:
            raise BadRequest("window must be hours, 24h, or 7d")
        hours = float(match.group(1)) \
            * (24 if match.group(2) == "d" else 1)
        since = now_utc() - timedelta(hours=hours)
    if since is not None:
        clauses.append("requested_at > ?")
        params.append(iso(since))
    try:
        limit = min(int(filters.get("limit") or 200), 1000)
    except (TypeError, ValueError):
        raise BadRequest("limit must be an integer")
    where = (" WHERE " + " AND ".join(clauses)) if clauses else ""
    rows = conn.execute(
        f"SELECT * FROM ledger{where} "
        "ORDER BY requested_at DESC, created_at DESC LIMIT ?",
        (*params, limit)).fetchall()
    return [entry_dict(r) for r in rows]


# ---------------------------------------------------------------- reconcile

def normalize_deployment(raw):
    """Normalize one vercel deployment object; None if unusable.

    accepts vercel api shape (uid, name, created epoch-ms, url,
    state/readyState, target) and the manual-import shape
    (id/deployment_id, project, created_at iso, ...). a record
    with no id, project, or time is skipped and counted, never
    guessed at.
    """
    if not isinstance(raw, dict):
        return None
    deployment_id = _clean(raw.get("uid")) or _clean(raw.get("id")) \
        or _clean(raw.get("deployment_id"))
    project = _clean(raw.get("name")) or _clean(raw.get("project")) \
        or _clean(raw.get("vercel_project"))
    created_raw = raw.get("created", raw.get("createdAt",
                                             raw.get("created_at")))
    if not deployment_id or not project or created_raw is None:
        return None
    try:
        created = parse_ts(created_raw)
    except (ValueError, OverflowError, OSError):
        return None
    url = _clean(raw.get("url")) or _clean(raw.get("deployment_url"))
    if url and not url.startswith("http"):
        url = "https://" + url
    return {
        "deployment_id": deployment_id, "project": project,
        "created_at": created, "url": url,
        "state": _clean(raw.get("state"))
                 or _clean(raw.get("readyState"))
                 or _clean(raw.get("outcome")),
        "target": _clean(raw.get("target"))
                  or _clean(raw.get("environment")),
    }


def _upsert_seen(conn, dep, source, at):
    """Record a seen deployment; True if it is newly seen."""
    cur = conn.execute(
        "INSERT OR IGNORE INTO deployments_seen (deployment_id,"
        " project, created_at, url, state, target, source,"
        " first_seen_at) VALUES (?,?,?,?,?,?,?,?)",
        (dep["deployment_id"], dep["project"], iso(dep["created_at"]),
         dep.get("url"), dep.get("state"), dep.get("target"),
         source, iso(at)))
    return cur.rowcount > 0


def reconcile(conn, deployments, source="manual", at=None):
    """Match a deployment list against the ledger; charge bypasses.

    unmatched deployments become bypass entries (requester
    `unaccounted`, no reason) charged allotment -> reserve ->
    overdraft in window order: processed oldest first, each
    charge computed against the 24h window ending at that
    deployment's own time, so a burst reconciled late charges
    the way it would have live. idempotent: seen deployments
    and ledger deployment_ids are unique, re-running creates
    nothing and reports the matches. matched entries get their
    url filled in if the outcome report never landed.
    """
    at = at or now_utc()
    normalized, skipped = [], 0
    for raw in deployments or []:
        dep = normalize_deployment(raw)
        if dep is None:
            skipped += 1
        else:
            normalized.append(dep)
    normalized.sort(key=lambda d: d["created_at"])
    matched = bypass_created = newly_seen = 0
    for dep in normalized:
        if _upsert_seen(conn, dep, source, at):
            newly_seen += 1
        row = conn.execute(
            "SELECT id, deployment_url FROM ledger "
            "WHERE deployment_id=?", (dep["deployment_id"],)).fetchone()
        if row:
            matched += 1
            if dep["url"] and not row["deployment_url"]:
                conn.execute(
                    "UPDATE ledger SET deployment_url=?, updated_at=? "
                    "WHERE id=?", (dep["url"], iso(at), row["id"]))
            continue
        # reserve-eligible: spec charges bypasses allotment ->
        # reserve -> overdraft (no donor hunt for the unaccounted)
        charge = charge_for(conn, dep["project"], dep["created_at"],
                            defect=True)
        _insert_entry(conn, {
            "project": dep["project"],
            "vercel_project": dep["project"],
            "environment": dep["target"]
                           if dep["target"] in ("production",
                                                 "preview")
                           else "production",
            "channel": "vercel",
            "deployment_id": dep["deployment_id"],
            "deployment_url": dep["url"],
            "outcome": ("error" if dep["state"] in ("ERROR", "error")
                        else "ready" if dep["state"] else None),
        }, status="bypass", charge=charge, at=at,
            requester="unaccounted", requested_at=dep["created_at"])
        bypass_created += 1
    if source == "vercel":
        # full trailing-30d sweep: this is the denominator basis.
        # manual imports never move it (partial by nature).
        projects = sorted({d["project"] for d in normalized
                           if at - DENOM_WINDOW < d["created_at"]
                           <= at})
        meta_set(conn, "denominator_projects", json.dumps(projects))
        meta_set(conn, "denominator_at", iso(at))
    meta_set(conn, "last_reconcile_at", iso(at))
    meta_set(conn, "last_reconcile_source", source)
    meta_set(conn, "last_reconcile_error", None)
    conn.commit()
    state = budget_state(conn, at)
    return {
        "ok": True, "source": source, "stale": False, "error": None,
        "received": len(deployments or []), "skipped": skipped,
        "newly_seen": newly_seen, "matched": matched,
        "bypass_created": bypass_created,
        "rolling_count": state["rolling_count"],
        "denominator": state["denominator"],
        "denominator_source": state["denominator_source"],
        "reconciled_at": iso(at),
    }


def fetch_vercel_deployments(since, cap_pages=10, token=None,
                             team_id=None, opener=None,
                             headers_out=None):
    """GET vercel's deployment list since `since`, paginated.

    GET https://api.vercel.com/v6/deployments?limit=100&since=<ms>
    (+teamId when configured), bearer VERCEL_TOKEN, following
    pagination.next up to `cap_pages` (10 for the 30d denominator
    sweep, 5 would cover the 24h window alone). read-only: this
    service never deploys in v1. raises on http/network failure;
    callers label the state stale rather than trusting silence.

    headers_out, when a dict is passed, is filled with the
    allowlisted rate-limit headers actually observed:
    {"headers": last page's, "pages": [per-page dicts],
     "status": last http status}. it is filled even when a later
    page raises, so a 429's headers are not lost with the error.
    """
    token = token if token is not None \
        else os.environ.get("VERCEL_TOKEN", "")
    if not token:
        raise RuntimeError("VERCEL_TOKEN not configured")
    team_id = team_id if team_id is not None \
        else os.environ.get("VERCEL_TEAM_ID", "")
    open_url = opener or urllib.request.urlopen
    deployments, next_cursor = [], None
    if headers_out is not None:
        headers_out.update({"headers": {}, "pages": [],
                            "status": None})
    for _ in range(cap_pages):
        params = {"limit": "100",
                  "since": str(int(since.timestamp() * 1000))}
        if team_id:
            params["teamId"] = team_id
        if next_cursor:
            params["until"] = str(next_cursor)
        url = "https://api.vercel.com/v6/deployments?" \
            + urllib.parse.urlencode(params)
        request = urllib.request.Request(
            url, headers={"Authorization": f"Bearer {token}"})
        try:
            with open_url(request, timeout=30) as response:
                if headers_out is not None:
                    page_headers = extract_rate_limit_headers(
                        getattr(response, "headers", None))
                    headers_out["headers"] = page_headers
                    headers_out["pages"].append(page_headers)
                    headers_out["status"] = getattr(
                        response, "status", None) or getattr(
                        response, "code", None)
                payload = json.loads(response.read().decode())
        except urllib.error.HTTPError as exc:
            if headers_out is not None:
                page_headers = extract_rate_limit_headers(
                    getattr(exc, "headers", None)
                    or getattr(exc, "hdrs", None))
                headers_out["headers"] = page_headers
                headers_out["pages"].append(page_headers)
                headers_out["status"] = exc.code
            raise
        deployments.extend(payload.get("deployments") or [])
        next_cursor = (payload.get("pagination") or {}).get("next")
        if not next_cursor:
            break
    return deployments


def reconcile_from_vercel(conn, at=None, fetcher=None):
    """Fetch trailing-30d deployments and reconcile; label failures.

    no token or a vercel api failure returns ok:false with the
    error named and stale:true — stale data is labeled, never
    silently trusted (spec failure modes). the last good
    reconciliation timestamp is preserved on failure.
    """
    at = at or now_utc()
    fetch = fetcher or fetch_vercel_deployments
    headers_out = {}
    try:
        if "headers_out" in inspect.signature(fetch).parameters:
            deployments = fetch(at - DENOM_WINDOW, cap_pages=10,
                                headers_out=headers_out)
        else:
            deployments = fetch(at - DENOM_WINDOW, cap_pages=10)
    except Exception as exc:  # labeled below, not swallowed
        meta_set(conn, "last_reconcile_error", str(exc))
        observation = None
        if headers_out.get("pages"):
            observation = store_rate_limit_observation(
                conn, headers_out, at)
        conn.commit()
        state = budget_state(conn, at)
        return {"ok": False, "source": "vercel", "stale": True,
                "error": str(exc),
                "rolling_count": state["rolling_count"],
                "denominator": state["denominator"],
                "denominator_source": state["denominator_source"],
                "vercel_rate_limit": observation,
                "last_reconcile_at":
                    meta_get(conn, "last_reconcile_at")}
    result = reconcile(conn, deployments, source="vercel", at=at)
    if headers_out.get("pages") is not None and \
            "headers" in headers_out:
        observation = store_rate_limit_observation(
            conn, headers_out, at)
        conn.commit()
        result["vercel_rate_limit"] = observation
    return result


def maybe_lazy_reconcile(conn, at=None):
    """Reconcile on read when stale (>15m) and a token is set.

    spec: reconciliation runs on a timer and lazily on
    GET /budget if stale. without a token there is nothing to
    fetch; the state already labels itself stale.
    """
    at = at or now_utc()
    if not os.environ.get("VERCEL_TOKEN"):
        return
    last = meta_get(conn, "last_reconcile_at")
    if last and (at - parse_ts(last)).total_seconds() \
            <= RECONCILE_EVERY:
        return
    reconcile_from_vercel(conn, at=at)


def reconcile_timer():
    """Background 15-minute reconciliation loop (token permitting)."""
    while True:
        time.sleep(RECONCILE_EVERY)
        try:
            conn = connect()
            try:
                reconcile_from_vercel(conn)
            finally:
                conn.close()
        except Exception as exc:  # keep the loop alive, say why
            import sys
            sys.stderr.write(f"reconcile timer: {exc}\n")


# ---------------------------------------------------------------- http

def flip_switch(conn, slug, payload, at=None):
    """Flip a project's prod/preview switch; ledger-record it.

    required: mode (prod|preview), reason, updated_by. the flip
    lands in the ledger as channel=switch, charge unbudgeted,
    status deployed — flips are deployments of a sort and get
    the same audit trail. returns {before, after, ledger_id}.
    """
    at = at or now_utc()
    if not toggle.valid_slug(slug):
        raise BadRequest("invalid slug")
    mode = _clean(payload.get("mode"))
    reason = _clean(payload.get("reason"))
    updated_by = _clean(payload.get("updated_by")) \
        or _clean(payload.get("requester"))
    missing = [n for n, v in (("mode", mode), ("reason", reason),
                              ("updated_by", updated_by)) if not v]
    if missing:
        raise BadRequest("missing required fields", missing)
    if mode not in toggle.MODES:
        raise BadRequest("mode must be prod or preview")
    before, after = toggle.set_switch(conn, slug, mode, updated_by,
                                      reason, iso(at))
    entry_id = _insert_entry(conn, {
        "project": slug, "requester": updated_by,
        "channel": "switch",
        "environment": "preview" if mode == "preview"
                       else "production",
        "reason_what": f"switch {slug}: {before['mode']} -> {mode}",
        "reason_why_prod": reason,
        "reason_verified": "switch api flip; ssr router reads "
                           "the switch per request",
    }, "deployed", "unbudgeted", at)
    conn.commit()
    return {"before": before, "after": after,
            "ledger_id": entry_id}



def run_backup_now(conn, payload=None, at=None):
    """Run off-box backup to every configured destination.

    oz dec 12 2026: boxes aren't permanent; ledger + bundles +
    pointers + switches back up to s3 and r2 (either sufficient
    to restore). the run lands in the ledger channel=backup and
    status in meta, so GET /budget flags stale > 2h per
    destination. a destination failing is reported, not hidden;
    ok = at least one destination succeeded.
    """
    at = at or now_utc()
    payload = payload or {}
    db = db_path()
    result = backup_channel.run_backup(
        db, ingest_channel.ingest_root(db), at=at)
    meta_set(conn, "backup_status", backup_channel.merge_status(
        meta_get(conn, "backup_status"), result))
    dests = result["destinations"]
    ok_dests = sorted(n for n, r in dests.items() if r["ok"])
    failed = sorted(n for n, r in dests.items() if not r["ok"])
    entry_id = _insert_entry(conn, {
        "project": "deploy-budget",
        "requester": _clean(payload.get("requester"))
                     or "backup",
        "channel": "backup",
        "reason_what": "off-box backup to "
                       + (", ".join(ok_dests) or "no destination")
                       + (f"; failed: {', '.join(failed)}"
                          if failed else ""),
        "reason_why_prod": _clean(payload.get("reason"))
                           or "durable storage outside the "
                              "cloud boxes (oz dec 12 2026)",
        "reason_verified": "manifest + ledger snapshot head-"
                           "verified per destination"
                           if ok_dests else "no destination "
                           "succeeded; see backup status",
        "outcome": "deployed" if result["ok"] else "failed",
    }, "deployed" if result["ok"] else "failed",
        "unbudgeted", at)
    conn.commit()
    summary = {"ok": result["ok"], "at": result["at"],
               "ledger_id": entry_id,
               "counts": result.get("counts"),
               "destinations": {
                   n: {k: v for k, v in r.items()
                       if k != "manifest"}
                   for n, r in dests.items()},
               "status": backup_channel.backup_status(
                   meta_get(conn, "backup_status"), at)}
    if result.get("error"):
        summary["error"] = result["error"]
    return summary


# ------------------------------------------------------------ caching
# egress audit dec 22 2026: /ssr assets shipped max-age=60 with no
# etag, so every repeat load refetched fonts/og/json in full
# (symbols font 1.2MB x14 in 10h, og png 554KB x13 facebook).
# tiers: content-hashed filenames immutable; fonts/wasm a week,
# images a day (og swaps stay visible); js/css/json stay 60s
# because unhashed names change under a stable path on deploy --
# the etag makes that revalidation a 304 instead of a body.
# preview-served assets cap at 60s+etag (freshness/token proof);
# hashed names are safe immutable even there (new build, new url).
_HASHED_ASSET = re.compile(
    r"[-.]([A-Za-z0-9_-]{8,})\.[A-Za-z0-9]+$")


def _is_hashed_asset(relpath):
    """Vite/webpack content-hash filename (index-B5uJnMn8.js).
    the hash segment must mix letters+digits so plain long words
    (symbols-regular.woff2, og-image.png) never match."""
    if not relpath:
        return False
    match = _HASHED_ASSET.search(relpath.rsplit("/", 1)[-1])
    if not match:
        return False
    seg = match.group(1)
    return any(c.isdigit() for c in seg) and \
        any(c.isalpha() for c in seg)


def cache_control_for(content_type, relpath=None,
                      served_from="prod"):
    """Cache-Control for one served file (see tiers above).
    html is no-cache, not no-store: revalidation hits the router
    every load (switch read per request, flip is instant) and
    the etag turns an unchanged shell into a 304."""
    ctype = (content_type or "").split(";")[0].strip().lower()
    if (relpath or "").rsplit("/", 1)[-1] == ".deploy-token":
        return "no-store"
    if ctype == "text/html":
        return "no-cache"
    if ctype.startswith("text/plain"):
        return "no-store"
    if _is_hashed_asset(relpath):
        return "public, max-age=31536000, immutable"
    if served_from == "preview":
        return "public, max-age=60, must-revalidate"
    if ctype.startswith("font/") or \
            ctype in ("application/wasm", "application/font-woff",
                      "application/font-woff2",
                      "application/vnd.ms-fontobject"):
        return "public, max-age=604800, must-revalidate"
    if ctype.startswith(("image/", "audio/", "video/")):
        return "public, max-age=86400, must-revalidate"
    return "public, max-age=60, must-revalidate"


def etag_for(data):
    return '"' + hashlib.sha256(data).hexdigest() + '"'


def if_none_match_matches(header, etag):
    """RFC 9110 weak comparison for If-None-Match on GET/HEAD.
    caddy encode suffixes the etag it forwards ("<sha>-gzip"),
    so browsers revalidate with the suffixed form; strip the
    encoding suffix or compressed bodies never 304 (verified
    live dec 22: shell INM returned the full 4.7MB)."""
    if not header:
        return False
    for candidate in header.split(","):
        candidate = candidate.strip()
        if candidate == "*":
            return True
        if candidate.startswith("W/"):
            candidate = candidate[2:]
        if candidate == etag:
            return True
        if len(candidate) > 2 and candidate[0] == '"' \
                and candidate[-1] == '"':
            inner = candidate[1:-1]
            for suffix in ("-gzip", "-zstd", "-br"):
                if inner.endswith(suffix) and \
                        '"' + inner[:-len(suffix)] + '"' == etag:
                    return True
    return False


def is_probe_path(relpath):
    """Scanner-probe shape: a dot-segment (.git/config, .env) or
    vite-dev segment (@vite/client, @id/...) anywhere in the
    path. exact bundle files still serve (.deploy-token,
    .well-known/security.txt); only the spa shell fallback is
    refused -- probes were pulling full shells (~39MB/day)."""
    return any(seg.startswith((".", "@"))
               for seg in (relpath or "").split("/") if seg)


class Handler(BaseHTTPRequestHandler):
    """HTTP routing. one handler, explicit routes, no magic.

    auth: bearer BUDGET_TOKEN on everything except the two health
    routes (public liveness only, no data), the public
    /budget/.deploy-token nonce, and active-bundle file serving
    (rendered output is the public site). no token configured =
    fail closed with 401, never open.
    """

    server_version = "deploy-budget/1.0"
    # HTTP/1.1 + explicit Content-Length: the vm egress proxy
    # truncates HTTP/1.0 close-delimited bodies (cads-api, dec 11).
    protocol_version = "HTTP/1.1"

    def log_message(self, fmt, *args):  # keep journald readable
        import sys
        sys.stderr.write("%s %s\n" % (self.command, self.path))

    def _send_json(self, code, obj):
        data = json.dumps(obj, ensure_ascii=False,
                          indent=1).encode()
        self.send_response(code)
        self.send_header("Content-Type",
                         "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(data)

    def _send_deploy_token(self, head_only=False):
        """Public: this service's deploy token, or 404 if absent.

        the driver writes remote_dir/.deploy-token on a service
        deploy and then fetches this route to prove the new code
        is the code answering. public nonce, grants no access.
        """
        try:
            with open(deploy_token_path(), "rb") as fh:
                data = fh.read(4096)
        except OSError:
            return self._send_json(
                404, {"error": "no deploy token file"})
        self.send_response(200)
        self.send_header("Content-Type",
                         "text/plain; charset=utf-8")
        self.send_header("Content-Length",
                         "0" if head_only else str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        if not head_only:
            self.wfile.write(data)

    def _authed(self):
        """Bearer check against env BUDGET_TOKEN (fail closed)."""
        token = os.environ.get("BUDGET_TOKEN", "")
        if not token:
            return False
        auth = self.headers.get("Authorization", "")
        supplied = auth[7:] if auth.startswith("Bearer ") else ""
        return hmac.compare_digest(supplied, token)

    def _body(self):
        """Parse the json request body; {} when empty."""
        length = int(self.headers.get("Content-Length") or 0)
        if length > MAX_JSON_BYTES:
            self.close_connection = True
            raise BadRequest(
                f"body over the {MAX_JSON_BYTES}-byte cap")
        raw = self.rfile.read(length) if length else b""
        if not raw:
            return {}
        payload = json.loads(raw.decode())
        if not isinstance(payload, dict):
            raise BadRequest("body must be a json object")
        return payload

    def _decision_response(self, entry, decision, extra, code=201):
        """Uniform gate-decision envelope for request/borrow."""
        return self._send_json(code, {
            "decision": decision, "shadow": shadow_mode(),
            "request": entry, **extra})

    # ---------------------------------------------------------- ingest

    def _ingest_root(self):
        """Bundle store root for this process (see ingest.py)."""
        return ingest_channel.ingest_root(db_path())

    def _ingest_ledger_insert(self, conn):
        """Ledger writer handed to ingest activation: channel
        ingest, charge unbudgeted, status deployed. the ledger
        schema keeps one owner (this file); ingest.py supplies
        the fields from bundle provenance."""
        def insert(fields, at):
            entry_id = _insert_entry(conn, fields, "deployed",
                                     "unbudgeted", at)
            conn.commit()
            return entry_id
        return insert

    def _send_ingest_error(self, exc):
        return self._send_json(exc.status, {
            "error": str(exc), "missing": exc.missing})

    def _send_file(self, info, served_from, source,
                   set_cookie=None, head_only=False,
                   extra_headers=None, slug=None, relpath=None,
                   ssr_headers=True):
        """Stream one bundle object from disk (sendfile).

        etag is the manifest sha: 304/HEAD cost no body read,
        and a 200 never materializes the file in heap — the
        wave 0 footprint was whole-file reads on unbounded
        threads. cache tiers match _send_bytes exactly."""
        cache = cache_control_for(info["content_type"],
                                  relpath or info["path"],
                                  served_from)
        etag = f'"{info["sha256"]}"'
        if cache != "no-store" and if_none_match_matches(
                self.headers.get("If-None-Match"), etag):
            self.send_response(304)
            self.send_header("ETag", etag)
            self.send_header("Cache-Control", cache)
            self.send_header("Content-Length", "0")
            if ssr_headers:
                self.send_header("X-Served-From", served_from)
                self.send_header("X-Env-Source", source)
            self.end_headers()
            return
        self.send_response(200)
        self.send_header("Content-Type", info["content_type"])
        self.send_header("Content-Length", str(info["size"]))
        self.send_header("Cache-Control", cache)
        if cache != "no-store":
            self.send_header("ETag", etag)
        if ssr_headers:
            self.send_header("X-Served-From", served_from)
            self.send_header("X-Env-Source", source)
        if set_cookie:
            self.send_header("Set-Cookie", set_cookie)
        if slug:
            badge_mode = ("preview" if served_from == "preview"
                          else "prod")
            self.send_header(
                "Set-Cookie",
                f"{slug}-env-mode={badge_mode}; Path=/; "
                "SameSite=Lax")
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if head_only or info["size"] == 0:
            return
        self.wfile.flush()
        with open(info["object_path"], "rb") as fh:
            sent = 0
            connection = getattr(self, "connection", None)
            if connection is not None and hasattr(os, "sendfile"):
                try:
                    while sent < info["size"]:
                        n = os.sendfile(
                            connection.fileno(), fh.fileno(),
                            sent, info["size"] - sent)
                        if n <= 0:
                            break
                        sent += n
                except (OSError, AttributeError):
                    sent = 0
                    fh.seek(0)
            if sent < info["size"]:
                fh.seek(sent)
                shutil.copyfileobj(fh, self.wfile, 64 * 1024)

    def _serve_active(self, project, relpath, head_only=False):
        """Public: one file from a project's active bundle,
        streamed. cache: tiered max-age + etag (the sha256)
        per cache_control_for; x-ingest-bundle names what
        actually served."""
        conn = connect()
        try:
            info = ingest_channel.active_file_info(
                conn, self._ingest_root(), project, relpath)
        finally:
            conn.close()
        if info is None:
            return self._send_json(
                404, {"error": "no such file in the active bundle"})
        self._send_file(
            info, "prod", "switch", head_only=head_only,
            relpath=relpath, ssr_headers=False,
            extra_headers={"X-Ingest-Bundle": info["bundle_id"]})

    def _do_ingest_get(self, raw_path, head_only=False):
        """GET/HEAD /ingest...; True when the route was handled."""
        path = raw_path.rstrip("/") or "/"
        if path == "/ingest/health":
            if head_only:
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return True
            self._send_json(200, {"ok": True,
                                  "service": "deploy-budget-ingest"})
            return True
        match = re.fullmatch(r"/ingest/([^/]+)/active/(.+)", raw_path)
        if match:
            self._serve_active(unquote(match.group(1)),
                               unquote(match.group(2)),
                               head_only=head_only)
            return True
        if head_only:
            return False
        if path != "/ingest" and not re.fullmatch(
                r"/ingest/[^/]+", path):
            return False
        if not self._authed():
            self._send_json(401, {"error": "bearer token required"})
            return True
        conn = connect()
        try:
            if path == "/ingest":
                self._send_json(200, ingest_channel.all_projects(
                    conn, self._ingest_root()))
            else:
                project = unquote(path.split("/")[2])
                self._send_json(200, ingest_channel.project_state(
                    conn, self._ingest_root(), project))
        except ingest_channel.IngestError as exc:
            self._send_ingest_error(exc)
        finally:
            conn.close()
        return True

    def _ci_authed(self):
        """CI webhook auth: bearer token, or the shared secret
        header X-CI-Secret when INGEST_CI_SECRET is configured.
        (github webhooks sign with hmac instead; that executor is
        not built — this endpoint is an honest recording stub.)"""
        if self._authed():
            return True
        secret = os.environ.get("INGEST_CI_SECRET", "")
        supplied = self.headers.get("X-CI-Secret", "")
        return bool(secret) and hmac.compare_digest(supplied, secret)

    def _do_ingest_post(self, raw_path):
        """POST /ingest...; True when the route was handled."""
        path = raw_path.rstrip("/") or "/"
        submit_match = re.fullmatch(r"/ingest/([^/]+)", path)
        action_match = re.fullmatch(
            r"/ingest/([^/]+)/(activate|rollback)", path)
        if path != "/ingest/ci/webhook" and not submit_match \
                and not action_match:
            return False
        if path == "/ingest/ci/webhook":
            if not self._ci_authed():
                self._send_json(401, {"error": "bearer token or "
                                               "X-CI-Secret required"})
                return True
        elif not self._authed():
            self._send_json(401, {"error": "bearer token required"})
            return True
        conn = connect()
        try:
            root = self._ingest_root()
            if path == "/ingest/ci/webhook":
                try:
                    payload = self._body()
                except (ValueError, UnicodeDecodeError) as exc:
                    self._send_json(400, {"error": str(exc)})
                    return True
                event = self.headers.get("X-GitHub-Event") \
                    or payload.get("event")
                event_id = ingest_channel.record_ci_event(
                    conn, payload, event=event)
                self._send_json(202, {
                    "ok": True, "queued": True, "executed": False,
                    "event_id": event_id,
                    "note": "stub: event recorded, no ci execution "
                            "yet (driver/ci.py is the runner; see "
                            "docs/ingest.md)"})
                return True
            if submit_match:
                project = unquote(submit_match.group(1))
                length = int(self.headers.get("Content-Length") or 0)
                if length > ingest_channel.MAX_BUNDLE_BYTES:
                    self.close_connection = True
                    self._send_json(413, {
                        "error": f"bundle over the "
                                 f"{ingest_channel.MAX_BUNDLE_BYTES}"
                                 "-byte cap"})
                    return True
                # one heavy ingest at a time; the body streams
                # from the socket to staging, never buffered.
                if not INGEST_SEMAPHORE.acquire(timeout=120):
                    self.close_connection = True
                    self._send_json(503, {
                        "error": "another ingest is in flight"})
                    return True
                try:
                    result = ingest_channel.submit_stream(
                        conn, root, project, self.rfile,
                        length=length)
                except ingest_channel.IngestError:
                    # body may be partially unread: do not let
                    # keep-alive desync on the remainder.
                    self.close_connection = True
                    raise
                finally:
                    INGEST_SEMAPHORE.release()
                self._send_json(200 if result["deduped"] else 201,
                                result)
                return True
            project = unquote(action_match.group(1))
            action = action_match.group(2)
            try:
                payload = self._body()
            except (ValueError, UnicodeDecodeError) as exc:
                self._send_json(400, {"error": str(exc)})
                return True
            insert = self._ingest_ledger_insert(conn)
            if action == "activate":
                result = ingest_channel.activate(
                    conn, root, project, payload.get("bundle_id"),
                    insert)
            else:
                result = ingest_channel.rollback(conn, root, project,
                                                 insert)
            # verify failure flipped the pointer back: the request
            # was understood, the shipment did not land -> 409 with
            # the full report, rolled_back named.
            self._send_json(200 if result["ok"] else 409, result)
            return True
        except ingest_channel.IngestError as exc:
            self._send_ingest_error(exc)
            return True
        finally:
            conn.close()

    # --------------------------------------------------- toggle/ssr

    def _send_bytes(self, code, data, content_type, served_from,
                    source, set_cookie=None, head_only=False,
                    extra_headers=None, slug=None, relpath=None):
        # cache tiers + etag: cache_control_for above. html
        # revalidates every load (no-cache), so a switch flip is
        # still instant; unchanged bodies answer 304. errors,
        # redirects and text/plain (deploy token) never cache.
        cache = cache_control_for(content_type, relpath,
                                  served_from) \
            if code == 200 else "no-store"
        etag = etag_for(data) if cache != "no-store" else None
        if etag and if_none_match_matches(
                self.headers.get("If-None-Match"), etag):
            code, data = 304, b""
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length",
                         "0" if head_only else str(len(data)))
        self.send_header("X-Served-From", served_from)
        self.send_header("X-Env-Source", source)
        self.send_header("Cache-Control", cache)
        if etag:
            self.send_header("ETag", etag)
        if set_cookie:
            self.send_header("Set-Cookie", set_cookie)
        if slug:
            # badge cookie (dec 18 2026): middleware shells set
            # <slug>-env-mode=<mode> on every canonical response
            # and page pills key on it (ai-or-nah shows its pill
            # unless env-mode=prod). the caddy->ssr canonical
            # shell never set it, so the pill showed on prod.
            badge_mode = ("preview" if served_from == "preview"
                          else "prod")
            self.send_header(
                "Set-Cookie",
                f"{slug}-env-mode={badge_mode}; Path=/; SameSite=Lax")
        for name, value in (extra_headers or {}).items():
            self.send_header(name, value)
        self.end_headers()
        if not head_only:
            self.wfile.write(data)

    def _fetch_url(self, url):
        """GET server-side. (status, ctype, body, headers) or
        None on transport failure/timeout (caller fails open).
        http error statuses return their real status/body — a
        404 is content truth, not an outage."""
        req = urllib.request.Request(url, headers={
            "User-Agent": "casu-ssr-router/1.0",
            "Accept-Encoding": "identity",
            "X-Canonical-Preview": "1"})
        try:
            with urllib.request.urlopen(req, timeout=6) as resp:
                body = resp.read(MAX_FETCH_BYTES + 1)
                if len(body) > MAX_FETCH_BYTES:
                    return None  # fail open, never buffer unbounded
                return (resp.status,
                        resp.headers.get("Content-Type",
                                         "application/octet-stream"),
                        body, resp.headers)
        except urllib.error.HTTPError as exc:
            return (exc.code,
                    exc.headers.get("Content-Type",
                                    "application/octet-stream")
                    if exc.headers else "text/html; charset=utf-8",
                    exc.read(MAX_FETCH_BYTES), exc.headers)
        except (urllib.error.URLError, TimeoutError, OSError):
            return None

    def _fetch_preview(self, origin, path, query):
        """GET preview origin server-side (see _fetch_url)."""
        params = {k: v for k, v in query.items() if k != "env"}
        qs = urllib.parse.urlencode(params, doseq=True)
        url = origin.rstrip("/") + path + ("?" + qs if qs else "")
        fetched = self._fetch_url(url)
        return fetched[:3] if fetched is not None else None

    def _fetch_runtime(self, config, mode, path):
        """Runtime-rendered paths (oz dec 13 17:12, hub first):
        config runtime {paths, preview_url, prod_url} — the
        renderer answers per request from live data (registry),
        mode picks the data variant. twins ride format=. any
        failure returns None and the caller fails open to the
        existing preview/bundle surface: never blank."""
        runtime = config.get("runtime") or {}
        if path not in (runtime.get("paths") or []):
            return None
        url = runtime.get("preview_url" if mode == "preview"
                          else "prod_url")
        if not url:
            return None
        if path.endswith(".json"):
            url += ("&" if "?" in url else "?") + "format=json"
        elif path.endswith(".txt"):
            url += ("&" if "?" in url else "?") + "format=txt"
        fetched = self._fetch_url(url)
        # dec 16 2026: vercel billing-disabled returned 402 from the
        # hub-runtime function and it passed through as the apex page.
        # any error status fails open to the bundle surface.
        if fetched is None or fetched[0] >= 400:
            return None
        return fetched

    @staticmethod
    def _bundle_candidates(config, relpath):
        """Prod-bundle candidate chain for one path.

        Extensionless paths serve <path>.html when the bundle
        has it (dashboard /view -> view.html), directory paths
        serve their own index.html, other extensionless paths
        fall back to the root index (spa shape) — unless the
        project opts out with not_found: <bundle path> in
        ssr-projects.json (tacitus corner, dec 29 2026: a
        multi-page site, unknown paths are honest 404s, not
        the front door). Opt-out drops only the root-index
        fallback; exact/.html/directory candidates unchanged.
        """
        candidates = [relpath] if relpath else ["index.html"]
        if relpath and not is_probe_path(relpath) and \
                "." not in relpath.rsplit("/", 1)[-1]:
            if not relpath.endswith("/"):
                candidates.append(relpath + ".html")
            # multi-page static bundles (hub): /hardchats/ is
            # hardchats/index.html, not the root page
            candidates.append(relpath.rstrip("/") + "/index.html")
            if not config.get("not_found"):
                candidates.append("index.html")
        return candidates

    def _serve_prod_bundle(self, conn, config, relpath):
        """(status, ctype, body, bundle_id) from the active ingest
        bundle; candidate chain per _bundle_candidates. A miss
        on a not_found project serves that bundle page with a
        real 404 status."""
        root = self._ingest_root()
        for candidate in self._bundle_candidates(config, relpath):
            found = ingest_channel.active_file(
                conn, root, config["prod_bundle"], candidate)
            if found is not None:
                data, ctype, bundle_id, _sha = found
                return 200, ctype, data, bundle_id
        not_found = config.get("not_found")
        if not_found:
            found = ingest_channel.active_file(
                conn, root, config["prod_bundle"], not_found)
            if found is not None:
                data, ctype, bundle_id, _sha = found
                return 404, ctype, data, bundle_id
        return 404, "text/html; charset=utf-8", (
            b"<!doctype html><title>not found</title>"
            b"<p>not found in the prod bundle.</p>"), None

    def _prod_bundle_info(self, conn, config, relpath):
        """active_file_info for the prod-bundle candidate chain
        (same candidates as _serve_prod_bundle), or None."""
        root = self._ingest_root()
        for candidate in self._bundle_candidates(config, relpath):
            info = ingest_channel.active_file_info(
                conn, root, config["prod_bundle"], candidate)
            if info is not None:
                return info
        return None

    def _serve_bundle_surface(self, conn, config, rest, mode,
                              source, set_cookie, head_only, slug):
        """Prod-bundle surface: song-og pages transform bytes;
        everything else streams from the object store."""
        og_result = self._serve_song_og(conn, config, rest)
        if og_result is not None:
            status, ctype, body, bundle_id = og_result
            return self._send_bytes(
                status, body, ctype, mode, source, relpath=rest,
                set_cookie=set_cookie, head_only=head_only,
                slug=slug,
                extra_headers={"X-Ingest-Bundle": bundle_id}
                if bundle_id else None)
        info = self._prod_bundle_info(conn, config, rest)
        if info is not None:
            return self._send_file(
                info, mode, source, set_cookie=set_cookie,
                head_only=head_only, slug=slug,
                relpath=info["path"],
                extra_headers={
                    "X-Ingest-Bundle": info["bundle_id"]})
        # miss: not_found projects answer with their own 404
        # page at a real 404; everyone else the generic page.
        # _serve_prod_bundle owns both shapes.
        status, ctype, body, bundle_id = self._serve_prod_bundle(
            conn, config, rest)
        return self._send_bytes(
            status, body, ctype, mode, source,
            relpath=rest, set_cookie=set_cookie,
            head_only=head_only, slug=slug,
            extra_headers={"X-Ingest-Bundle": bundle_id}
            if bundle_id else None)

    _og_data_cache = {}

    def _serve_song_og(self, conn, config, rest):
        """Per-song og injection for og-configured projects
        (trackist): /player/<id> serves player.html, /<id> and
        /tracker/<id> serve index.html, meta rewritten from the
        bundle's song-data.json. /player alone serves player.html
        (its own player og). None = not a song path, fall through.
        any failure falls through too — generic embed beats 500."""
        og = config.get("og")
        if not og or not config.get("prod_bundle"):
            return None
        m = re.fullmatch(r"(player|tracker)/([^/]+)/?", rest or "")
        root_id = re.fullmatch(
            r"([0-9A-Za-z]{8}|[a-z0-9]+(?:-[a-z0-9]+)+)/?",
            rest or "")
        if m:
            mode = "player" if m.group(1) == "player" else "editor"
            raw_id = m.group(2)
        elif root_id and "." not in rest:
            mode, raw_id = "editor", root_id.group(1)
        elif rest in ("player", "player/"):
            mode, raw_id = "player", None
        else:
            return None
        root = self._ingest_root()
        page_name = "player.html" if mode == "player" else "index.html"
        found = ingest_channel.active_file(
            conn, root, config["prod_bundle"], page_name)
        if found is None:
            return None
        data, ctype, bundle_id, _sha = found
        if raw_id:
            cache_key = (config["prod_bundle"], bundle_id)
            song_data = self._og_data_cache.get(cache_key)
            if song_data is None:
                data_info = ingest_channel.active_file_info(
                    conn, root, config["prod_bundle"],
                    og.get("data", "api/song-data.json"))
                if data_info is None or \
                        data_info["size"] > 8 * 1024 * 1024:
                    return None
                raw = ingest_channel.active_file(
                    conn, root, config["prod_bundle"],
                    og.get("data", "api/song-data.json"))
                if raw is None:
                    return None
                try:
                    song_data = json.loads(raw[0])
                except ValueError:
                    return None
                self._og_data_cache = {cache_key: song_data}
            origin = og.get("origin") or (
                "https://" + config.get("canonical_host", ""))
            data = toggle.inject_song_og(
                data, song_data, raw_id, mode, origin)
        return 200, ctype, data, bundle_id

    def _serve_ssr(self, slug, rest, query, head_only=False):
        """GET/HEAD /ssr/<slug>/<path> — the toggle router.

        public (rendered output is the public site). switch read
        per request (same process, sqlite — no cache to stale).
        preview mode fetches the preview origin, strips its
        noindex by never forwarding it, injects the badge into
        html; preview outage fails open to prod with
        x-served-from: prod-fallback. .deploy-token serves the
        token of whichever surface actually served.
        """
        config = toggle.ssr_projects().get(slug)
        if config is None:
            return self._send_bytes(
                404, b'{"error": "no ssr project for slug"}',
                "application/json", "prod", "switch",
                head_only=head_only, slug=slug)
        conn = connect()
        try:
            switch = toggle.get_switch(conn, slug)
            mode, set_cookie, source = toggle.resolve_mode(
                slug, switch["mode"], query,
                self.headers.get("Cookie", ""))
            path = "/" + rest if rest else "/"
            if is_probe_path(rest) and rest != ".deploy-token" \
                    and not rest.startswith(".well-known/") \
                    and (mode == "preview"
                         or not config.get("prod_bundle")):
                # scanner probe: preview origins and middleware
                # fallbacks would answer with a full shell.
                # prod-bundle projects fall through instead --
                # exact bundle files serve, the rest 404 there.
                return self._send_bytes(
                    404, b'{"error": "not found"}',
                    "application/json", mode, source,
                    head_only=head_only, slug=slug)
            runtime = self._fetch_runtime(config, mode, path)
            if runtime is not None:
                status, ctype, body, rheaders = runtime
                if mode == "preview" and "text/html" in ctype:
                    body = toggle.inject_badge(body)
                extra = {}
                if rheaders is not None and \
                        rheaders.get("X-Hub-Runtime"):
                    extra["X-Hub-Runtime"] = \
                        rheaders.get("X-Hub-Runtime")
                return self._send_bytes(
                    status, body, ctype, mode, source,
                    relpath=rest,
                    set_cookie=set_cookie, head_only=head_only, slug=slug,
                    extra_headers=extra or None)
            if mode == "preview":
                fetched = self._fetch_preview(
                    config["preview_origin"], path, query)
                if fetched is not None and fetched[0] < 500:
                    status, ctype, body = fetched
                    if "text/html" in ctype:
                        body = toggle.inject_badge(body)
                    return self._send_bytes(
                        status, body, ctype, "preview", source,
                        relpath=rest,
                        set_cookie=set_cookie, head_only=head_only, slug=slug)
                # fail open: preview origin down must never take
                # the canonical url down with it.
                if config.get("prod_fallback_url"):
                    # middleware project (function-rendered prod,
                    # no bundle): bounce to canonical with a prod
                    # override so middleware passes through
                    # instead of detouring back here in a loop.
                    return self._send_bytes(
                        302, b"", "text/html", "prod-fallback",
                        source, set_cookie=set_cookie,
                        extra_headers={"Location":
                            config["prod_fallback_url"]
                            + path + "?env=prod"}, slug=slug)
                return self._serve_bundle_surface(
                    conn, config, rest, "prod-fallback", source,
                    set_cookie, head_only, slug)
            if not config.get("prod_bundle") and \
                    config.get("prod_fallback_url"):
                # middleware project reached directly in prod
                # mode: prod lives at canonical, not here.
                return self._send_bytes(
                    302, b"", "text/html", "prod", source,
                    set_cookie=set_cookie,
                    extra_headers={"Location":
                        config["prod_fallback_url"] + path},
                    slug=slug)
            return self._serve_bundle_surface(
                conn, config, rest, "prod", source, set_cookie,
                head_only, slug)
        finally:
            conn.close()

    def do_GET(self):
        parsed = urlparse(self.path)
        ssr_match = re.fullmatch(r"/ssr/([^/]+)(?:/(.*))?",
                                 parsed.path)
        if ssr_match:
            return self._serve_ssr(
                unquote(ssr_match.group(1)),
                unquote(ssr_match.group(2) or ""),
                parse_qs(parsed.query))
        if parsed.path == "/ingest" or parsed.path.startswith(
                "/ingest/"):
            if self._do_ingest_get(parsed.path):
                return
            return self._send_json(404, {"error": "no such route"})
        path = parsed.path.rstrip("/") or "/"
        mode_match = re.fullmatch(
            rf"{BASE}/switch/([^/]+)/mode", path)
        if mode_match:
            # public mode read for vercel middleware (function-
            # rendered projects: tunes/docs). mode only — the
            # switch record + ledger stay bearer-gated.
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
        if path == f"{BASE}/health":
            return self._send_json(200, {"ok": True,
                                         "service": "deploy-budget"})
        if path == f"{BASE}/.deploy-token":
            return self._send_deploy_token()
        if not self._authed():
            return self._send_json(401, {"error": "bearer token "
                                                  "required"})
        conn = connect()
        try:
            if path == BASE:
                maybe_lazy_reconcile(conn)
                return self._send_json(200, budget_state(conn))
            if path == f"{BASE}/ledger":
                filters = {k: v[0] for k, v in
                           parse_qs(parsed.query).items()}
                return self._send_json(
                    200, {"entries": ledger_query(conn, filters)})
            if path == f"{BASE}/reconcile":
                state = budget_state(conn)
                return self._send_json(200, {
                    "reconciliation": state["reconciliation"],
                    "rolling_count": state["rolling_count"],
                    "denominator": state["denominator"],
                    "denominator_source":
                        state["denominator_source"]})
            if path == f"{BASE}/backup":
                return self._send_json(200, {
                    "backup": backup_channel.backup_status(
                        meta_get(conn, "backup_status"))})
            if path == f"{BASE}/switch":
                return self._send_json(200, {
                    "switches": toggle.list_switches(conn),
                    "ssr_projects": sorted(toggle.ssr_projects())})
            switch_match = re.fullmatch(
                rf"{BASE}/switch/([^/]+)", path)
            if switch_match:
                slug = unquote(switch_match.group(1))
                if not toggle.valid_slug(slug):
                    return self._send_json(
                        400, {"error": "invalid slug"})
                return self._send_json(
                    200, {"switch": toggle.get_switch(conn, slug)})
            match = re.fullmatch(rf"{BASE}/requests/([^/]+)", path)
            if match:
                entry = get_entry(conn, match.group(1))
                if entry is None:
                    return self._send_json(
                        404, {"error": "no such request"})
                return self._send_json(200, {"request": entry})
            return self._send_json(404, {"error": "no such route"})
        except BadRequest as exc:
            return self._send_json(400, {"error": str(exc),
                                         "missing": exc.missing})
        finally:
            conn.close()

    def do_POST(self):
        raw_path = urlparse(self.path).path
        if raw_path == "/ingest" or raw_path.startswith("/ingest/"):
            if self._do_ingest_post(raw_path):
                return
            return self._send_json(404, {"error": "no such route"})
        path = raw_path.rstrip("/") or "/"
        if not self._authed():
            return self._send_json(401, {"error": "bearer token "
                                                  "required"})
        conn = connect()
        try:
            try:
                payload = self._body()
            except (ValueError, UnicodeDecodeError) as exc:
                return self._send_json(400, {"error": str(exc)})
            if path == f"{BASE}/requests":
                entry, decision, extra = create_request(conn, payload)
                return self._decision_response(entry, decision, extra)
            switch_match = re.fullmatch(
                rf"{BASE}/switch/([^/]+)", path)
            if switch_match:
                result = flip_switch(
                    conn, unquote(switch_match.group(1)), payload)
                return self._send_json(200, result)
            match = re.fullmatch(
                rf"{BASE}/requests/([^/]+)/(borrow|outcome)", path)
            if match:
                entry_id, action = match.groups()
                if action == "borrow":
                    entry, decision, extra = borrow(
                        conn, entry_id, payload)
                    return self._decision_response(
                        entry, decision, extra, code=200)
                entry = record_outcome(conn, entry_id, payload)
                return self._send_json(200, {"request": entry})
            if path == f"{BASE}/backup":
                result = run_backup_now(conn, payload)
                return self._send_json(
                    200 if result["ok"] else 502, result)
            if path == f"{BASE}/reconcile":
                if isinstance(payload.get("deployments"), list):
                    result = reconcile(
                        conn, payload["deployments"], source="manual")
                else:
                    result = reconcile_from_vercel(conn)
                return self._send_json(200, result)
            return self._send_json(404, {"error": "no such route"})
        except BadRequest as exc:
            return self._send_json(400, {"error": str(exc),
                                         "missing": exc.missing})
        except LookupError as exc:
            return self._send_json(404, {"error": str(exc)})
        finally:
            conn.close()

    def do_HEAD(self):
        """HEAD = liveness headers only (health checks, curl -I);
        ingest health and active-bundle files answer HEAD too."""
        parsed = urlparse(self.path)
        raw_path = parsed.path
        ssr_match = re.fullmatch(r"/ssr/([^/]+)(?:/(.*))?", raw_path)
        if ssr_match:
            return self._serve_ssr(
                unquote(ssr_match.group(1)),
                unquote(ssr_match.group(2) or ""),
                parse_qs(parsed.query), head_only=True)
        if raw_path.startswith("/ingest/") and self._do_ingest_get(
                raw_path, head_only=True):
            return
        path = raw_path.rstrip("/") or "/"
        if path == f"{BASE}/.deploy-token":
            return self._send_deploy_token(head_only=True)
        code = 200 if path == f"{BASE}/health" else 404
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", "0")
        self.end_headers()


class BoundedThreadingHTTPServer(ThreadingHTTPServer):
    """ThreadingHTTPServer with a hard worker bound.

    unbounded threads were a wave 0 footprint multiplier (each
    thread its own arena + stack + whole-file buffer). excess
    connections wait in the listen backlog instead of spawning
    workers; BUDGET_MAX_THREADS sizes the pool."""
    daemon_threads = True
    request_queue_size = 64

    def __init__(self, address, handler, max_threads=None):
        self._slots = threading.BoundedSemaphore(
            max_threads or MAX_THREADS)
        super().__init__(address, handler)

    def process_request(self, request, client_address):
        self._slots.acquire()
        try:
            super().process_request(request, client_address)
        except Exception:
            self._slots.release()
            raise

    def process_request_thread(self, request, client_address):
        try:
            super().process_request_thread(
                request, client_address)
        finally:
            self._slots.release()


def main():
    """Serve on 127.0.0.1:BUDGET_PORT (caddy terminates tls)."""
    port = int(os.environ.get("BUDGET_PORT", "8008"))
    connect().close()  # create schema before first request
    if os.environ.get("VERCEL_TOKEN"):
        threading.Thread(target=reconcile_timer, daemon=True,
                         name="reconcile-timer").start()
    BoundedThreadingHTTPServer(
        ("127.0.0.1", port), Handler).serve_forever()


if __name__ == "__main__":
    main()
