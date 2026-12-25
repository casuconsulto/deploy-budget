#!/usr/bin/env python3
"""ingest channel: bundle store, validation, activation, serving.

phase 2 of the deployment system (../INGEST-SPEC.md, built dec 11
2026 on oz's "both, budget first then ingest"). a deployment on
this channel is a standard-form bundle: a tar.gz carrying
manifest.json at its root plus the files the manifest describes.
this module validates the form, stores files content-addressed by
sha256, flips a per-project active pointer atomically, runs the
bundle's own verify checks against live urls, flips back on
failure, and records the shipment in the budget ledger with
channel `ingest`, charge `unbudgeted` — one ledger for every
channel, no quota but our own disk.

shape of the store (root: env INGEST_ROOT, default data/ingest
beside the budget db):

    objects/<aa>/<sha256>        file contents, content-addressed
    pointers/<project>.json      {"active": id, "previous": id}
    (sqlite, same db as the ledger)
    ingest_bundles               one row per distinct bundle
    ingest_activations           activation/rollback history
    ingest_ci_events             ci webhook stub events

the pointer file is authoritative for what serves; the tables are
the history and provenance record. activation writes the pointer
to a temp file in the same directory and os.replace()s it over
the old one, so no request observes a half-flipped project.
verify runs *after* the flip (the checks read the live urls,
which must already serve the new bundle); on failure the pointer
flips back and the report says rolled_back. the previous bundle
is retained and rollback is one pointer flip, no rebuild.

bundle id is the sha256 of the canonical manifest (json, sorted
keys, compact separators, utf-8). resubmitting an identical
bundle dedupes to the same id and stores nothing new.

no secrets in bundles: file contents (manifest included) are
scanned for credential-shaped strings and rejected naming the
file, never the value. configuration lives in the service
environment, never in the artifact.

this module is transport-free: app.py owns http routing and auth
and calls in here with an open sqlite connection (the budget db)
plus, for ledger writes, app.py's entry inserter. stdlib only.
"""

import ctypes
import gc
import hashlib
import io
import json
import mimetypes
import os
import re
import shutil
import tarfile
import tempfile
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone

# .md served text/plain, not text/markdown: gemini's url_context
# fetcher rejects text/markdown (agent-onboarding cold-agent drill
# dec 14 2026), and canonical-by-switch md is the foreign-agent
# surface. matches preview-host + github raw. bundle md is raw
# agent/doc text; browsers render both types as text.
CONTENT_TYPE_OVERRIDES = {".md": "text/plain",
                          ".markdown": "text/plain"}


def content_type_for(path):
    ext = os.path.splitext(path)[1].lower()
    content_type = CONTENT_TYPE_OVERRIDES.get(ext) \
        or mimetypes.guess_type(path)[0] \
        or "application/octet-stream"
    if content_type.startswith("text/") \
            or content_type in ("application/json",
                                "application/javascript",
                                "image/svg+xml"):
        content_type += "; charset=utf-8"
    return content_type


FORM_VERSION = 1
KINDS = ("data", "template", "assets", "fragment")
MAX_BUNDLE_BYTES = 50 * 1024 * 1024   # compressed tar.gz body
MAX_FILE_BYTES = 20 * 1024 * 1024     # any single file in it
# wave 3 cap work (one-box plan, budget cap 25): ingest streams,
# so decompressed bytes land on disk, never in heap. the total
# cap is the zip-bomb wall the old parse_bundle lacked (heap
# inspection 2026-12-23: live bundles max 40.0mb total, 676
# files — caps sit above observed legit shape, below abuse).
MAX_TOTAL_BYTES = 64 * 1024 * 1024    # decompressed, all files
MAX_MANIFEST_BYTES = 4 * 1024 * 1024  # manifest.json itself
MAX_FILES = 10000
CHUNK_BYTES = 64 * 1024
SCAN_TAIL_BYTES = 8192
VERIFY_TIMEOUT = 10                   # seconds per verify check
PROJECT_RE = re.compile(r"[a-z0-9][a-z0-9._-]*\Z")
SHA256_RE = re.compile(r"[0-9a-f]{64}\Z")

# credential-shaped content. deliberately shape-based, not
# entropy-based: a false positive costs a rename/reword, a false
# negative costs a leaked credential in a public-served bundle.
# the rejection names the file and the pattern label, never the
# matched value.
SECRET_PATTERNS = (
    ("github token", re.compile(rb"gh[pousr]_[A-Za-z0-9]{20,}")),
    ("github fine-grained token",
     re.compile(rb"github_pat_[A-Za-z0-9_]{20,}")),
    ("api key (sk-)",
     re.compile(rb"sk-[A-Za-z0-9][A-Za-z0-9_-]{19,}")),
    ("aws access key id", re.compile(rb"AKIA[0-9A-Z]{16}")),
    ("private key", re.compile(
        rb"-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----")),
    ("bearer token", re.compile(
        rb"(?i)bearer\s+[A-Za-z0-9._~+/=-]{20,}")),
    ("slack token", re.compile(rb"xox[baprs]-[A-Za-z0-9-]{10,}")),
    ("gitlab token", re.compile(rb"glpat-[A-Za-z0-9_-]{20,}")),
)

SCHEMA = """
CREATE TABLE IF NOT EXISTS ingest_bundles (
    bundle_id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    kinds TEXT NOT NULL,
    commit_ref TEXT,
    manifest_json TEXT NOT NULL,
    provenance_json TEXT NOT NULL,
    file_count INTEGER NOT NULL,
    total_bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ingest_bundles_project
    ON ingest_bundles(project, created_at);
CREATE TABLE IF NOT EXISTS ingest_activations (
    id TEXT PRIMARY KEY,
    project TEXT NOT NULL,
    bundle_id TEXT NOT NULL,
    previous_bundle_id TEXT,
    action TEXT NOT NULL,
    ok INTEGER NOT NULL,
    rolled_back INTEGER NOT NULL DEFAULT 0,
    verify_json TEXT,
    ledger_id TEXT,
    created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS ingest_activations_project
    ON ingest_activations(project, created_at);
CREATE TABLE IF NOT EXISTS ingest_ci_events (
    id TEXT PRIMARY KEY,
    received_at TEXT NOT NULL,
    event TEXT,
    payload_json TEXT NOT NULL
);
"""


class IngestError(Exception):
    """Validation/lookup failure carrying an http status + extras."""

    def __init__(self, message, status=400, missing=None):
        super().__init__(message)
        self.status = status
        self.missing = missing or []


# ------------------------------------------------------------------ util

def now_utc():
    """Current time, tz-aware utc (stored timestamps are utc iso)."""
    return datetime.now(timezone.utc)


def iso(dt):
    """Serialize a datetime as utc iso with a Z suffix."""
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _clean(value):
    """Strip a string field; empty/absent/non-string -> None."""
    if isinstance(value, str) and value.strip():
        return value.strip()
    return None


def ingest_root(db_file=None):
    """Bundle store root: env INGEST_ROOT, else data/ingest beside
    the budget db (db_file, or env BUDGET_DB, or ./data/budget.db
    relative to this file)."""
    root = os.environ.get("INGEST_ROOT")
    if root:
        return root
    db = db_file or os.environ.get("BUDGET_DB") or os.path.join(
        os.path.dirname(os.path.abspath(__file__)), "data",
        "budget.db")
    return os.path.join(os.path.dirname(os.path.abspath(db)),
                        "ingest")


def init(conn, root=None):
    """Create ingest tables + store directories. idempotent."""
    conn.executescript(SCHEMA)
    conn.commit()
    root = root or ingest_root()
    os.makedirs(os.path.join(root, "objects"), exist_ok=True)
    os.makedirs(os.path.join(root, "pointers"), exist_ok=True)
    return root


def canonical_manifest_bytes(manifest):
    """The canonical manifest encoding bundle ids hash over."""
    return json.dumps(manifest, sort_keys=True,
                      separators=(",", ":"),
                      ensure_ascii=False).encode("utf-8")


def bundle_id_for(manifest):
    """sha256 of the canonical manifest — the bundle's identity."""
    return hashlib.sha256(
        canonical_manifest_bytes(manifest)).hexdigest()


def valid_project(project):
    """Project slug shape: lowercase, no slash, no traversal."""
    return bool(project) and bool(PROJECT_RE.fullmatch(project)) \
        and ".." not in project


# -------------------------------------------------------------- validation

def _safe_relpath(path):
    """True for a bundle-internal relative path: no absolute, no
    `..`/`.`/empty components, no backslashes, no nul. bundle
    paths are posix-style regardless of who built the tarball."""
    if not isinstance(path, str) or not path or "\x00" in path \
            or "\\" in path or path.startswith("/"):
        return False
    parts = path.split("/")
    return all(part not in ("", ".", "..") for part in parts)


def _scan_secrets(path, data):
    """Reject credential-shaped content, naming file + label only."""
    for label, pattern in SECRET_PATTERNS:
        if pattern.search(data):
            raise IngestError(
                f"secret-shaped content ({label}) in {path}; "
                "credentials live in the service environment, "
                "never in a bundle")


class _SecretScanner:
    """Incremental _scan_secrets over streamed chunks.

    each feed scans tail+chunk and keeps the last
    SCAN_TAIL_BYTES, so a credential split across a chunk
    boundary is still seen whole: every pattern's shortest
    match is far under the tail, and a match that starts in an
    earlier chunk satisfies its {20,} run inside the window
    that first contains enough of it."""

    def __init__(self, path):
        self.path = path
        self.tail = b""

    def feed(self, chunk):
        window = self.tail + chunk
        _scan_secrets(self.path, window)
        self.tail = window[-SCAN_TAIL_BYTES:]


def trim_memory():
    """gc + malloc_trim: hand arena pages back after a spike
    (ingest), so footprint tracks live data, not the historical
    peak (wave 0 heap verdict). no-op where libc trim absent."""
    gc.collect()
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except Exception:
        pass


def _validate_manifest(manifest, project):
    """Validate manifest structure/provenance; return normalized
    (kinds, files-by-path). raises IngestError naming the problem;
    missing provenance fields are listed like budget reasons."""
    if not isinstance(manifest, dict):
        raise IngestError("manifest.json must be a json object")
    if manifest.get("form") != FORM_VERSION:
        raise IngestError(
            f"manifest form must be {FORM_VERSION}, got "
            f"{manifest.get('form')!r}; unknown form versions are "
            "rejected, not guessed at")
    if manifest.get("project") != project:
        raise IngestError(
            f"manifest project {manifest.get('project')!r} does "
            f"not match path project {project!r}")
    kinds = manifest.get("kinds")
    if kinds is None and manifest.get("kind") is not None:
        kinds = [manifest["kind"]]
    if not isinstance(kinds, list) or not kinds \
            or any(k not in KINDS for k in kinds):
        raise IngestError(
            f"manifest kind/kinds must name one or more of "
            f"{', '.join(KINDS)}")
    kinds = sorted(set(kinds))

    files = manifest.get("files")
    if not isinstance(files, list) or not files:
        raise IngestError("manifest files must be a non-empty list")
    if len(files) > MAX_FILES:
        raise IngestError(
            f"manifest lists {len(files)} files, over the "
            f"{MAX_FILES}-file cap", status=413)
    by_path = {}
    for entry in files:
        if not isinstance(entry, dict):
            raise IngestError("manifest files entries must be objects")
        path = entry.get("path")
        if not _safe_relpath(path):
            raise IngestError(f"unsafe file path in manifest: {path!r}")
        if path == "manifest.json":
            raise IngestError(
                "manifest.json is reserved and cannot also be a "
                "bundle file")
        if path in by_path:
            raise IngestError(f"duplicate file path in manifest: {path}")
        sha = entry.get("sha256")
        size = entry.get("bytes")
        if not isinstance(sha, str) or not SHA256_RE.fullmatch(sha):
            raise IngestError(f"file {path}: sha256 must be 64 hex")
        if not isinstance(size, int) or isinstance(size, bool) \
                or size < 0:
            raise IngestError(f"file {path}: bytes must be an int >= 0")
        if size > MAX_FILE_BYTES:
            raise IngestError(
                f"file {path} is {size} bytes, over the "
                f"{MAX_FILE_BYTES}-byte per-file cap", status=413)
        by_path[path] = {"path": path, "sha256": sha, "bytes": size}
    declared_total = sum(e["bytes"] for e in by_path.values())
    if declared_total > MAX_TOTAL_BYTES:
        raise IngestError(
            f"manifest declares {declared_total} decompressed "
            f"bytes, over the {MAX_TOTAL_BYTES}-byte total cap",
            status=413)

    entrypoints = manifest.get("entrypoints") or {}
    if not isinstance(entrypoints, dict) or any(
            not isinstance(v, str) or v not in by_path
            for v in entrypoints.values()):
        raise IngestError(
            "manifest entrypoints must map names to bundle files")

    verify = manifest.get("verify") or []
    if not isinstance(verify, list):
        raise IngestError("manifest verify must be a list")
    for check in verify:
        if not isinstance(check, dict) or not _clean(check.get("url")):
            raise IngestError("each verify check needs a url")
        url = check["url"].strip()
        if not (url.startswith("http://")
                or url.startswith("https://")
                or url.startswith("/")):
            raise IngestError(
                f"verify url must be http(s) or origin-relative: {url}")
        status = check.get("expect_status", 200)
        if not isinstance(status, int) or isinstance(status, bool) \
                or not 100 <= status <= 599:
            raise IngestError("verify expect_status must be an "
                              "http status int")
        if check.get("expect_contains") is not None and not \
                isinstance(check["expect_contains"], str):
            raise IngestError("verify expect_contains must be a string")

    provenance = manifest.get("provenance")
    if not isinstance(provenance, dict):
        raise IngestError("manifest provenance is required",
                          missing=["provenance"])
    missing = [name for name in
               ("requester", "reason_what", "reason_why_now")
               if not _clean(provenance.get(name))]
    tests = provenance.get("tests")
    if not isinstance(tests, dict):
        missing.append("provenance.tests")
    else:
        if not _clean(tests.get("suite")):
            missing.append("provenance.tests.suite")
        for name in ("passed", "failed"):
            value = tests.get(name)
            if not isinstance(value, int) \
                    or isinstance(value, bool) or value < 0:
                missing.append(f"provenance.tests.{name}")
    if missing:
        raise IngestError(
            "provenance is part of the form: requester, reason "
            "fields, and test results are required", missing=missing)
    token = _clean(provenance.get("deploy_token"))
    if token and not re.fullmatch(
            r"[a-z0-9][a-z0-9-]*-[a-z2-7]{16,64}", token):
        raise IngestError("provenance.deploy_token must look like "
                          "<label>-<base32 random>")
    if "template" in kinds:
        parity = provenance.get("parity")
        parity_ok = (isinstance(parity, dict)
                     and parity.get("passed") is True) \
            or tests.get("parity_passed") is True
        if not parity_ok:
            raise IngestError(
                "template-kind bundles are code arriving by the "
                "unbudgeted channel: they additionally require a "
                "green parity diff (provenance.parity.passed or "
                "provenance.tests.parity_passed)")
    return kinds, by_path


class _CountingReader:
    """Bounded view of the request body stream: reads at most
    `length` bytes (the Content-Length; keep-alive must not
    swallow the next request) and refuses past the compressed
    cap while streaming, not after buffering."""

    def __init__(self, stream, length=None):
        self.stream = stream
        self.remaining = length
        self.total = 0

    def read(self, size=-1):
        if self.remaining is not None:
            if self.remaining <= 0:
                return b""
            size = self.remaining if size < 0 else min(
                size, self.remaining)
        data = self.stream.read(size)
        if data:
            self.total += len(data)
            if self.remaining is not None:
                self.remaining -= len(data)
            if self.total > MAX_BUNDLE_BYTES:
                raise IngestError(
                    f"bundle over the {MAX_BUNDLE_BYTES}-byte "
                    "compressed cap", status=413)
        return data

    def drain(self):
        """Consume any unread body bytes (tar padding / gzip
        trailer) so a keep-alive connection stays in sync."""
        while self.read(CHUNK_BYTES):
            pass


def _stage_bundle(stream, project, staging_dir, length=None):
    """Stream-validate a tar.gz bundle, spooling files to disk.

    tar stream mode (r|gz): one member at a time, chunked
    sha256 + secret scan, contents written to staging files —
    heap holds one chunk, the manifest (capped), and per-file
    metadata, regardless of bundle size. caps enforced as
    bytes arrive: compressed, per-file, total decompressed,
    manifest, file count. manifest may sit anywhere in the
    tar; files spool before it is read and are checked against
    it after (exact set, size, sha256, deploy-token serving).

    returns (manifest, kinds, staged, total) where staged maps
    path -> {sha256, bytes, staged_path}. raises IngestError;
    the caller owns staging_dir cleanup either way, so a
    rejected bundle leaves no objects behind.
    """
    if not valid_project(project):
        raise IngestError(f"invalid project slug: {project!r}")
    reader = _CountingReader(stream, length)
    staged = {}
    manifest_raw = None
    total = 0
    try:
        archive = tarfile.open(fileobj=reader, mode="r|gz")
        for member in archive:
            name = member.name
            # tar writers commonly prefix ./ — normalize that
            # one spelling, reject everything else unsafe.
            if name.startswith("./"):
                name = name[2:]
            if member.isdir():
                if name and not _safe_relpath(name.rstrip("/")):
                    raise IngestError(
                        f"unsafe directory in bundle: "
                        f"{member.name!r}")
                continue
            if not member.isfile():
                raise IngestError(
                    f"bundle member {member.name!r} is not a "
                    "regular file (links/devices are not part "
                    "of the form)")
            if not _safe_relpath(name):
                raise IngestError(
                    f"unsafe path in bundle: {member.name!r}")
            if name == "manifest.json":
                if manifest_raw is not None:
                    raise IngestError(
                        "duplicate file in bundle: manifest.json")
                if member.size > MAX_MANIFEST_BYTES:
                    raise IngestError(
                        f"manifest.json is {member.size} bytes, "
                        f"over the {MAX_MANIFEST_BYTES}-byte cap",
                        status=413)
                scanner = _SecretScanner(name)
                chunks, seen = [], 0
                source = archive.extractfile(member)
                while True:
                    chunk = source.read(CHUNK_BYTES) \
                        if source else b""
                    if not chunk:
                        break
                    seen += len(chunk)
                    if seen > MAX_MANIFEST_BYTES:
                        raise IngestError(
                            "manifest.json over the "
                            f"{MAX_MANIFEST_BYTES}-byte cap",
                            status=413)
                    scanner.feed(chunk)
                    chunks.append(chunk)
                if seen != member.size:
                    raise IngestError(
                        "file manifest.json: truncated in tarball")
                manifest_raw = b"".join(chunks)
                continue
            if name in staged:
                raise IngestError(f"duplicate file in bundle: {name}")
            if len(staged) >= MAX_FILES:
                raise IngestError(
                    f"bundle over the {MAX_FILES}-file cap",
                    status=413)
            if member.size > MAX_FILE_BYTES:
                raise IngestError(
                    f"file {name} is {member.size} bytes, over "
                    f"the {MAX_FILE_BYTES}-byte per-file cap",
                    status=413)
            total += member.size
            if total > MAX_TOTAL_BYTES:
                raise IngestError(
                    f"bundle decompressed total over the "
                    f"{MAX_TOTAL_BYTES}-byte cap", status=413)
            staged_path = os.path.join(
                staging_dir, str(len(staged)))
            digest = hashlib.sha256()
            scanner = _SecretScanner(name)
            seen = 0
            source = archive.extractfile(member)
            with open(staged_path, "wb") as out:
                while True:
                    chunk = source.read(CHUNK_BYTES) \
                        if source else b""
                    if not chunk:
                        break
                    seen += len(chunk)
                    if seen > MAX_FILE_BYTES or \
                            total - member.size + seen \
                            > MAX_TOTAL_BYTES:
                        raise IngestError(
                            f"file {name}: streamed size over "
                            "cap", status=413)
                    digest.update(chunk)
                    scanner.feed(chunk)
                    out.write(chunk)
            if seen != member.size:
                raise IngestError(
                    f"file {name}: truncated in tarball")
            staged[name] = {"path": name,
                            "sha256": digest.hexdigest(),
                            "bytes": seen,
                            "staged_path": staged_path}
        reader.drain()
    except IngestError:
        raise
    except (tarfile.TarError, EOFError, OSError) as exc:
        raise IngestError(f"not a readable tar.gz bundle: {exc}")
    if manifest_raw is None:
        raise IngestError("bundle has no manifest.json at its root")
    try:
        manifest = json.loads(manifest_raw.decode())
    except (ValueError, UnicodeDecodeError) as exc:
        raise IngestError(f"manifest.json is not valid json: {exc}")
    kinds, declared = _validate_manifest(manifest, project)
    if set(staged) != set(declared):
        extra = sorted(set(staged) - set(declared))
        missing_files = sorted(set(declared) - set(staged))
        detail = []
        if extra:
            detail.append(f"not in manifest: {', '.join(extra)}")
        if missing_files:
            detail.append(
                f"in manifest but absent: {', '.join(missing_files)}")
        raise IngestError(
            "tar contents must match the manifest exactly ("
            + "; ".join(detail) + ")")
    for path, spec in declared.items():
        got = staged[path]
        if got["bytes"] != spec["bytes"]:
            raise IngestError(
                f"file {path}: manifest says {spec['bytes']} "
                f"bytes, tarball carries {got['bytes']}")
        if got["sha256"] != spec["sha256"]:
            raise IngestError(
                f"file {path}: sha256 mismatch (manifest "
                f"{spec['sha256'][:12]}…, actual "
                f"{got['sha256'][:12]}…)")
    token = _clean(manifest["provenance"].get("deploy_token"))
    if token:
        entry = staged.get(".deploy-token")
        served = ""
        if entry is not None and entry["bytes"] <= CHUNK_BYTES:
            with open(entry["staged_path"], "rb") as fh:
                served = fh.read().decode(errors="replace")
        if f"token={token}" not in served:
            raise IngestError(
                "provenance carries a deploy_token but the bundle "
                "has no .deploy-token file serving it; a shipment "
                "is only successful when its token is observable")
    return manifest, kinds, staged, total


def parse_bundle(raw, project):
    """Validate tar.gz bundle bytes; (manifest, kinds, files).

    compatibility shape for in-process callers that want the
    bytes back — the http path uses submit_stream and never
    materializes files in heap. validation itself streams to
    a temp staging dir either way."""
    if len(raw) > MAX_BUNDLE_BYTES:
        raise IngestError(
            f"bundle is {len(raw)} bytes, over the "
            f"{MAX_BUNDLE_BYTES}-byte cap", status=413)
    staging = tempfile.mkdtemp(prefix="ingest-stage-")
    try:
        manifest, kinds, staged, _total = _stage_bundle(
            io.BytesIO(raw), project, staging, length=len(raw))
        files = {}
        for path, entry in staged.items():
            with open(entry["staged_path"], "rb") as fh:
                files[path] = fh.read()
        return manifest, kinds, files
    finally:
        shutil.rmtree(staging, ignore_errors=True)


# ------------------------------------------------------------------ store

def _object_path(root, sha):
    return os.path.join(root, "objects", sha[:2], sha)


def _promote_object(root, sha, staged_path):
    """Move one staged file into the content-addressed store
    (atomic same-filesystem replace; existing object wins and
    the staged copy is dropped — identical hash, identical
    bytes)."""
    path = _object_path(root, sha)
    if os.path.exists(path):
        os.unlink(staged_path)
        return
    os.makedirs(os.path.dirname(path), exist_ok=True)
    os.replace(staged_path, path)


def submit_stream(conn, root, project, stream, length=None,
                  at=None):
    """Stream-validate + store a bundle; does not activate.

    the wave 3 shape: body never buffered whole, files spool
    to root/.staging and promote only after the whole bundle
    validates, so rejection leaves no objects. identical
    bundle dedupes by canonical-manifest id as before."""
    at = at or now_utc()
    init(conn, root)
    staging_root = os.path.join(root, ".staging")
    os.makedirs(staging_root, exist_ok=True)
    staging = tempfile.mkdtemp(prefix="bundle-", dir=staging_root)
    try:
        manifest, kinds, staged, total = _stage_bundle(
            stream, project, staging, length=length)
        bundle_id = bundle_id_for(manifest)
        for entry in manifest["files"]:
            _promote_object(
                root, entry["sha256"],
                staged[entry["path"]]["staged_path"])
    finally:
        shutil.rmtree(staging, ignore_errors=True)
        trim_memory()
    cur = conn.execute(
        "INSERT OR IGNORE INTO ingest_bundles (bundle_id, project,"
        " kinds, commit_ref, manifest_json, provenance_json,"
        " file_count, total_bytes, created_at)"
        " VALUES (?,?,?,?,?,?,?,?,?)",
        (bundle_id, project, json.dumps(kinds),
         _clean(manifest.get("commit")),
         json.dumps(manifest, ensure_ascii=False),
         json.dumps(manifest["provenance"], ensure_ascii=False),
         len(staged), total, iso(at)))
    conn.commit()
    row = _bundle_row(conn, bundle_id)
    return {
        "ok": True,
        "bundle_id": bundle_id,
        "project": project,
        "kinds": kinds,
        "commit": row["commit_ref"],
        "file_count": len(staged),
        "total_bytes": total,
        "deduped": cur.rowcount == 0,
        "activated": False,
        "created_at": row["created_at"],
        "provenance": manifest["provenance"],
    }


def submit(conn, root, project, raw, at=None):
    """submit_stream over in-memory bytes (tests, small callers)."""
    return submit_stream(conn, root, project, io.BytesIO(raw),
                         length=len(raw), at=at)


def _bundle_row(conn, bundle_id):
    return conn.execute(
        "SELECT * FROM ingest_bundles WHERE bundle_id=?",
        (bundle_id,)).fetchone()


def bundle_summary(row):
    """Shape one bundle row for api responses (provenance inline;
    metadata reads are authed, reasons are internal)."""
    manifest = json.loads(row["manifest_json"])
    return {
        "bundle_id": row["bundle_id"],
        "project": row["project"],
        "kinds": json.loads(row["kinds"]),
        "commit": row["commit_ref"],
        "built_at": manifest.get("built_at"),
        "entrypoints": manifest.get("entrypoints") or {},
        "verify": manifest.get("verify") or [],
        "files": manifest.get("files") or [],
        "file_count": row["file_count"],
        "total_bytes": row["total_bytes"],
        "created_at": row["created_at"],
        "provenance": json.loads(row["provenance_json"]),
    }


# ---------------------------------------------------------------- pointer

def _pointer_path(root, project):
    return os.path.join(root, "pointers", f"{project}.json")


def read_pointer(root, project):
    """{"active": id|None, "previous": id|None} for a project."""
    try:
        with open(_pointer_path(root, project)) as fh:
            data = json.load(fh)
        return {"active": data.get("active"),
                "previous": data.get("previous")}
    except (OSError, ValueError):
        return {"active": None, "previous": None}


def _write_pointer(root, project, active, previous):
    """Atomic pointer flip: temp file in-dir + os.replace."""
    path = _pointer_path(root, project)
    os.makedirs(os.path.dirname(path), exist_ok=True)
    tmp = f"{path}.tmp-{os.getpid()}-{uuid.uuid4().hex[:8]}"
    with open(tmp, "w") as fh:
        json.dump({"active": active, "previous": previous,
                   "updated_at": iso(now_utc())}, fh)
        fh.write("\n")
    os.replace(tmp, path)


# ----------------------------------------------------------------- verify

def run_verify(manifest, opener=None):
    """Run the bundle's verify checks; return per-check results.

    each check: GET url (origin-relative urls resolve against env
    INGEST_PUBLIC_ORIGIN, default https://api.casuconsulto.click —
    the bundle-serving route lives there, so a bundle can verify
    against its own freshly-flipped active files), expect_status
    (default 200), expect_contains substring. timeout 10s each.
    a check that cannot complete is a failed check, named, never
    a silent pass.
    """
    origin = os.environ.get("INGEST_PUBLIC_ORIGIN",
                            "https://api.casuconsulto.click") \
        .rstrip("/")
    open_url = opener or urllib.request.urlopen
    results = []
    for check in manifest.get("verify") or []:
        url = check["url"].strip()
        if url.startswith("/"):
            url = origin + url
        expect_status = check.get("expect_status", 200)
        expect_contains = check.get("expect_contains")
        result = {"url": url, "expect_status": expect_status,
                  "expect_contains": expect_contains,
                  "status": None, "ok": False, "error": None}
        request = urllib.request.Request(
            url, headers={"User-Agent": "deploy-budget ingest verify"})
        try:
            with open_url(request, timeout=VERIFY_TIMEOUT) as resp:
                result["status"] = resp.status
                body = resp.read(8 * 1024 * 1024).decode(
                    "utf-8", "replace")
        except urllib.error.HTTPError as exc:
            result["status"] = exc.code
            body = exc.read(8 * 1024 * 1024).decode("utf-8", "replace")
        except Exception as exc:  # named below, not swallowed
            result["error"] = str(exc)
            body = ""
        result["ok"] = result["status"] == expect_status and (
            expect_contains is None or expect_contains in body)
        if not result["ok"] and result["error"] is None:
            if result["status"] != expect_status:
                result["error"] = (f"status {result['status']}, "
                                   f"expected {expect_status}")
            else:
                result["error"] = (f"body does not contain "
                                   f"{expect_contains!r}")
        results.append(result)
    return results


# ------------------------------------------------------------- activation

def _tests_summary(provenance):
    """One-line test provenance for the ledger's reason_verified."""
    tests = provenance.get("tests") or {}
    text = (f"{tests.get('suite')}: {tests.get('passed')} passed, "
            f"{tests.get('failed')} failed")
    parity = provenance.get("parity")
    if tests.get("parity_passed") is True or (
            isinstance(parity, dict) and parity.get("passed")):
        text += "; parity passed"
    return text


def _record_activation(conn, project, bundle_id, previous, action,
                       ok, rolled_back, verify_results, ledger_id,
                       at):
    conn.execute(
        "INSERT INTO ingest_activations (id, project, bundle_id,"
        " previous_bundle_id, action, ok, rolled_back, verify_json,"
        " ledger_id, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)",
        (str(uuid.uuid4()), project, bundle_id, previous, action,
         1 if ok else 0, 1 if rolled_back else 0,
         json.dumps(verify_results), ledger_id, iso(at)))
    conn.commit()


def _activate(conn, root, project, bundle_id, action, ledger_insert,
              at=None, opener=None):
    """Shared flip+verify+record for activate and rollback.

    flips the pointer (previous = whatever was active), runs the
    target bundle's verify checks against the now-live urls, and
    on failure flips back exactly. success writes the ledger
    entry (channel ingest, charge unbudgeted, status deployed,
    reason fields from provenance) via ledger_insert(fields, at)
    -> ledger id, supplied by app.py so the ledger schema has one
    owner. failure writes activation history only — a bundle that
    did not stay active is not a deployment.
    """
    at = at or now_utc()
    init(conn, root)
    if not valid_project(project):
        raise IngestError(f"invalid project slug: {project!r}")
    row = _bundle_row(conn, bundle_id) if bundle_id else None
    if row is None or row["project"] != project:
        raise IngestError(
            f"no bundle {bundle_id!r} for project {project}",
            status=404)
    manifest = json.loads(row["manifest_json"])
    provenance = manifest["provenance"]
    before = read_pointer(root, project)
    previous = before["active"] if before["active"] != bundle_id \
        else before["previous"]
    _write_pointer(root, project, bundle_id, previous)
    verify_results = run_verify(manifest, opener=opener)
    ok = all(r["ok"] for r in verify_results)
    if not ok:
        _write_pointer(root, project, before["active"],
                       before["previous"])
        _record_activation(conn, project, bundle_id,
                           before["active"], action, ok=False,
                           rolled_back=True,
                           verify_results=verify_results,
                           ledger_id=None, at=at)
        return {
            "ok": False, "project": project, "bundle_id": bundle_id,
            "action": action, "rolled_back": True,
            "active": before["active"],
            "previous": before["previous"],
            "verify": verify_results,
            "error": "verify failed; pointer flipped back",
        }
    ledger_id = None
    if ledger_insert is not None:
        what = provenance["reason_what"]
        if action == "rollback":
            what = f"rollback to bundle {bundle_id[:12]}: {what}"
        ledger_id = ledger_insert({
            "project": project,
            "requester": provenance["requester"],
            "environment": "production",
            "channel": "ingest",
            "reason_what": what,
            "reason_why_prod": provenance["reason_why_now"],
            "reason_verified": _tests_summary(provenance)
                + (f"; verify {len(verify_results)}/"
                   f"{len(verify_results)} checks passed"
                   if verify_results else "; no verify checks"),
            "deployment_id": None,
            "deployment_url": None,
            "outcome": "ready",
            "verified_live": 1 if verify_results else 0,
            "deploy_token": provenance.get("deploy_token"),
            "token_minted_at": provenance.get("token_minted_at"),
            # activation flipped the pointer and verify passed:
            # the bundle's .deploy-token is now the live one at
            # the active-file surface.
            "token_verified_at": iso(at)
                if provenance.get("deploy_token") else None,
            "token_verify_url":
                f"/ingest/{project}/active/.deploy-token"
                if provenance.get("deploy_token") else None,
            "token_observed": provenance.get("deploy_token"),
        }, at)
    _record_activation(conn, project, bundle_id, previous, action,
                       ok=True, rolled_back=False,
                       verify_results=verify_results,
                       ledger_id=ledger_id, at=at)
    return {
        "ok": True, "project": project, "bundle_id": bundle_id,
        "action": action, "rolled_back": False,
        "active": bundle_id, "previous": previous,
        "verify": verify_results, "ledger_id": ledger_id,
        "deploy_token": provenance.get("deploy_token"),
        "token_verified": bool(provenance.get("deploy_token")),
    }


def activate(conn, root, project, bundle_id, ledger_insert,
             at=None, opener=None):
    """Activate a submitted bundle (flip, verify, record)."""
    if not _clean(bundle_id):
        raise IngestError("bundle_id is required", missing=["bundle_id"])
    return _activate(conn, root, project, bundle_id.strip(),
                     "activate", ledger_insert, at=at, opener=opener)


def rollback(conn, root, project, ledger_insert, at=None,
             opener=None):
    """Flip to the previous bundle, verify, report. the bundle
    rolled away from becomes `previous`, so rolling forward again
    is the same one call. no previous -> 409, nothing flips."""
    init(conn, root)
    if not valid_project(project):
        raise IngestError(f"invalid project slug: {project!r}")
    pointer = read_pointer(root, project)
    if not pointer["previous"]:
        raise IngestError(
            f"project {project} has no previous bundle to roll "
            "back to", status=409)
    return _activate(conn, root, project, pointer["previous"],
                     "rollback", ledger_insert, at=at, opener=opener)


# ------------------------------------------------------------------- reads

def project_state(conn, root, project, history_limit=50):
    """Active/previous bundles + history with provenance."""
    init(conn, root)
    if not valid_project(project):
        raise IngestError(f"invalid project slug: {project!r}")
    pointer = read_pointer(root, project)
    bundles = conn.execute(
        "SELECT * FROM ingest_bundles WHERE project=? "
        "ORDER BY created_at DESC, bundle_id DESC LIMIT ?",
        (project, history_limit)).fetchall()
    if not bundles and not pointer["active"]:
        raise IngestError(f"no ingests for project {project}",
                          status=404)
    by_id = {r["bundle_id"]: r for r in conn.execute(
        "SELECT * FROM ingest_bundles WHERE project=?",
        (project,)).fetchall()}

    def summary(bundle_id):
        row = by_id.get(bundle_id) if bundle_id else None
        return bundle_summary(row) if row else None

    activations = conn.execute(
        "SELECT * FROM ingest_activations WHERE project=? "
        "ORDER BY created_at DESC, id DESC LIMIT ?",
        (project, history_limit)).fetchall()
    return {
        "project": project,
        "active": summary(pointer["active"]),
        "previous": summary(pointer["previous"]),
        "active_bundle_id": pointer["active"],
        "previous_bundle_id": pointer["previous"],
        "bundles": [bundle_summary(r) for r in bundles],
        "history": [{
            "id": r["id"], "action": r["action"],
            "bundle_id": r["bundle_id"],
            "previous_bundle_id": r["previous_bundle_id"],
            "ok": bool(r["ok"]),
            "rolled_back": bool(r["rolled_back"]),
            "verify": json.loads(r["verify_json"] or "[]"),
            "ledger_id": r["ledger_id"],
            "created_at": r["created_at"],
        } for r in activations],
    }


def all_projects(conn, root):
    """Every project's active bundle + last ingest time."""
    init(conn, root)
    projects = {}
    for row in conn.execute(
            "SELECT project, MAX(created_at) AS last_ingest_at,"
            " COUNT(*) AS bundle_count FROM ingest_bundles"
            " GROUP BY project").fetchall():
        pointer = read_pointer(root, row["project"])
        active = None
        if pointer["active"]:
            active_row = _bundle_row(conn, pointer["active"])
            if active_row:
                active = bundle_summary(active_row)
        last_activation = conn.execute(
            "SELECT MAX(created_at) AS at FROM ingest_activations"
            " WHERE project=? AND ok=1",
            (row["project"],)).fetchone()["at"]
        projects[row["project"]] = {
            "project": row["project"],
            "active": active,
            "active_bundle_id": pointer["active"],
            "previous_bundle_id": pointer["previous"],
            "bundle_count": row["bundle_count"],
            "last_ingest_at": row["last_ingest_at"],
            "last_activated_at": last_activation,
        }
    return {"projects": projects}


def active_file_info(conn, root, project, path):
    """Active-bundle file metadata without reading the body:
    {path, size, content_type, bundle_id, sha256, object_path}
    or None. lookup is by exact manifest path, so traversal
    spellings simply miss — there is no filesystem path to
    escape to; objects are addressed by hash, never by bundle
    path. etag is the manifest sha, so a 304 costs no read;
    serving streams from object_path (sendfile in app.py)."""
    init(conn, root)
    if not valid_project(project) or not _safe_relpath(path):
        return None
    pointer = read_pointer(root, project)
    if not pointer["active"]:
        return None
    row = _bundle_row(conn, pointer["active"])
    if row is None or row["project"] != project:
        return None
    manifest = json.loads(row["manifest_json"])
    for entry in manifest.get("files") or []:
        if entry["path"] == path:
            object_path = _object_path(root, entry["sha256"])
            try:
                size = os.path.getsize(object_path)
            except OSError:
                return None
            return {"path": path, "size": size,
                    "content_type": content_type_for(path),
                    "bundle_id": pointer["active"],
                    "sha256": entry["sha256"],
                    "object_path": object_path}
    return None


def active_file(conn, root, project, path):
    """(bytes, content_type, bundle_id, sha256) from the active
    bundle, or None. whole-body shape for callers that must
    transform the bytes (og injection); plain serving uses
    active_file_info + stream."""
    info = active_file_info(conn, root, project, path)
    if info is None:
        return None
    try:
        with open(info["object_path"], "rb") as fh:
            data = fh.read()
    except OSError:
        return None
    return data, info["content_type"], info["bundle_id"], \
        info["sha256"]


# ---------------------------------------------------------------- ci stub

def record_ci_event(conn, payload, event=None, at=None):
    """Record a ci webhook event; return its id. honest stub: the
    event is queued in the table and nothing executes yet — the
    runner (driver/ci.py) is invoked manually or by poll until the
    webhook executor lands. see docs/ingest.md."""
    at = at or now_utc()
    conn.executescript(SCHEMA)
    event_id = str(uuid.uuid4())
    conn.execute(
        "INSERT INTO ingest_ci_events (id, received_at, event,"
        " payload_json) VALUES (?,?,?,?)",
        (event_id, iso(at), event,
         json.dumps(payload, ensure_ascii=False)))
    conn.commit()
    return event_id
