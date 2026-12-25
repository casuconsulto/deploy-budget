#!/usr/bin/env python3
"""durable off-box backup + restore for the deployment system.

oz, dec 12 2026: cloud boxes aren't guaranteed permanent, so the
state that only lives on ec2 — ledger sqlite, ingest bundle store
(content-addressed objects + activation pointers), env switches —
backs up to object storage outside the boxes. dual destination
(oz, same day: "can we have both"): s3 + cloudflare r2, same
content-addressed layout, either one sufficient to restore. both
are s3-compatible; a destination is endpoint + bucket + region +
credentials. backup writes to every configured destination; a
destination that fails is reported, never silently skipped, and
the run still succeeds on the others (status shows per-
destination freshness; stale > 2h is flagged in GET /budget).

layout in each bucket (prefix deploy-backup/v1/):
    objects/<aa>/<sha256>     bundle file contents, incremental
    pointers/<project>.json   activation pointers (current)
    config/ssr-projects.json  ssr router config snapshot
    config/registry.json      deployment registry snapshot
    config/switches.json      env switch state export
    ledger/<ts>.db            consistent sqlite snapshot
    ledger/latest.json        pointer to newest snapshot + hash
    manifests/<ts>.json       per-run manifest (hashes, counts)
    manifests/latest.json     pointer to newest manifest

retention: ledger snapshots + manifests are small; lifecycle
rule expires ledger/*.db and manifests/*.json after 35 days
(hourly runs => ~48 hourly + daily history inside that window
is really "all of the last 35 days"; versioning keeps overwritten
pointers recoverable). objects are content-addressed and never
deleted by backup — they are the bundles.

credentials: env only, never git/logs. per destination:
    BACKUP_S3_BUCKET, BACKUP_S3_REGION (us-east-1),
    BACKUP_S3_ENDPOINT (default https://<bucket>.s3.<region>.amazonaws.com),
    BACKUP_S3_ACCESS_KEY_ID / BACKUP_S3_SECRET_ACCESS_KEY
    (fallback AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY)
    BACKUP_R2_BUCKET, BACKUP_R2_ENDPOINT
    (https://<account-id>.r2.cloudflarestorage.com),
    BACKUP_R2_ACCESS_KEY_ID / BACKUP_R2_SECRET_ACCESS_KEY
r2 region is "auto". a destination with no bucket configured is
simply absent; configured-but-failing is an error in status.

stdlib only, like the rest of the service: sigv4 signing by hand
so the boxes need no new dependencies.

cli:
    backup.py backup [--db PATH] [--ingest-root PATH]
    backup.py restore --dest s3|r2 --target DIR
    backup.py status
"""

import hashlib
import http.client
import hmac
import json
import os
import shutil
import socket
import sqlite3
import sys
import tempfile
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import datetime, timezone

PREFIX = "deploy-backup/v1/"
STALE_AFTER_SECONDS = 2 * 3600
# local snapshot scratch dirs (/tmp/deploy-backup-*): each run
# deletes its own; this cap prunes leftovers from crashed runs
# so they cannot regrow unbounded (148 dirs / 649M on ec2,
# dec 22 2026).
TMP_SNAPSHOT_KEEP = 10
HERE = os.path.dirname(os.path.abspath(__file__))


def now_utc():
    return datetime.now(timezone.utc)


def iso(dt):
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def stamp(dt):
    return dt.astimezone(timezone.utc).strftime("%Y%m%dT%H%M%SZ")


def sha256_hex(data):
    return hashlib.sha256(data).hexdigest()


def sha256_file(path):
    """Streaming file hash — backup never holds an object or
    the ledger snapshot whole in heap (wave 3 cap work)."""
    digest = hashlib.sha256()
    with open(path, "rb") as fh:
        while True:
            chunk = fh.read(64 * 1024)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


# ---------------------------------------------------------------- s3 client

class S3Error(Exception):
    def __init__(self, message, status=None):
        super().__init__(message)
        self.status = status


class S3Client:
    """Minimal sigv4 s3 client: put/head/get/list. path-style when
    endpoint has a path or host is not bucket-prefixed; we always
    build virtual-hosted urls for aws and path-style for r2
    (r2 accepts both; path-style keeps one code path honest)."""

    def __init__(self, bucket, endpoint, region, access_key,
                 secret_key, session_token=None, opener=None):
        self.bucket = bucket
        self.endpoint = endpoint.rstrip("/")
        self.region = region
        self.access_key = access_key
        self.secret_key = secret_key
        self.session_token = session_token
        self._opener = opener or urllib.request.urlopen

    def _url(self, key="", query=""):
        # virtual-hosted if endpoint already contains the bucket
        # (aws default we construct), else path-style (r2).
        if self.bucket in urllib.parse.urlparse(self.endpoint).netloc:
            url = f"{self.endpoint}/{urllib.parse.quote(key)}"
        else:
            url = (f"{self.endpoint}/{self.bucket}/"
                   f"{urllib.parse.quote(key)}")
        return url + (f"?{query}" if query else "")

    def _request(self, method, key="", body=b"", query="",
                 headers=None, retries=10, body_file=None,
                 body_sha256=None, body_size=None):
        url = self._url(key, query)
        last = None
        for attempt in range(retries):
            try:
                return self._request_once(
                    method, url, body, headers,
                    body_file=body_file, body_sha256=body_sha256,
                    body_size=body_size)
            except (urllib.error.URLError, ConnectionError,
                    TimeoutError, http.client.IncompleteRead,
                    http.client.RemoteDisconnected) as exc:
                last = exc
                if attempt == retries - 1:
                    raise S3Error(f"{method} {key}: {exc}")
                import time
                time.sleep(1 + attempt * 2)
        raise S3Error(f"{method} {key}: {last}")

    def _request_once(self, method, url, body, headers,
                      body_file=None, body_sha256=None,
                      body_size=None):
        parsed = urllib.parse.urlparse(url)
        now = now_utc()
        amz = now.strftime("%Y%m%dT%H%M%SZ")
        date = now.strftime("%Y%m%d")
        payload_hash = body_sha256 or sha256_hex(body)
        hdrs = {"host": parsed.netloc, "x-amz-date": amz,
                "x-amz-content-sha256": payload_hash}
        if self.session_token:
            hdrs["x-amz-security-token"] = self.session_token
        if headers:
            hdrs.update({k.lower(): v for k, v in headers.items()})
        signed = ";".join(sorted(hdrs))
        canonical_headers = "".join(
            f"{k}:{hdrs[k].strip()}\n" for k in sorted(hdrs))
        qs = urllib.parse.parse_qsl(parsed.query,
                                     keep_blank_values=True)
        canonical_query = "&".join(
            f"{urllib.parse.quote(k, safe='~')}="
            f"{urllib.parse.quote(v, safe='~')}"
            for k, v in sorted(qs))
        canonical = "\n".join([
            method, parsed.path or "/", canonical_query,
            canonical_headers, signed, payload_hash])
        scope = f"{date}/{self.region}/s3/aws4_request"
        to_sign = "\n".join([
            "AWS4-HMAC-SHA256", amz, scope,
            sha256_hex(canonical.encode())])
        key = hmac.new(("AWS4" + self.secret_key).encode(),
                       date.encode(), hashlib.sha256).digest()
        for part in (self.region, "s3", "aws4_request"):
            key = hmac.new(key, part.encode(),
                           hashlib.sha256).digest()
        signature = hmac.new(key, to_sign.encode(),
                             hashlib.sha256).hexdigest()
        hdrs["Authorization"] = (
            f"AWS4-HMAC-SHA256 Credential={self.access_key}/{scope}, "
            f"SignedHeaders={signed}, Signature={signature}")
        if method in ("GET", "HEAD"):
            data = None
        elif body_file is not None:
            # file object: http.client streams it in blocks;
            # content-length must be explicit for sigv4 hosts.
            hdrs["content-length"] = str(body_size)
            data = open(body_file, "rb")
        else:
            data = body
        req = urllib.request.Request(
            url, data=data, headers=hdrs, method=method)
        try:
            with self._opener(req, timeout=60) as resp:
                return resp.status, dict(resp.headers), \
                    resp.read(8 * 1024 * 1024)
        except urllib.error.HTTPError as exc:
            data = exc.read(64 * 1024)
            raise S3Error(
                f"{method} {url} -> {exc.code}: "
                f"{data[:300].decode('utf-8', 'replace')}",
                status=exc.code)
        finally:
            if body_file is not None and data is not None \
                    and hasattr(data, "close"):
                data.close()

    def put(self, key, body, content_type="application/octet-stream",
            sha256=None):
        headers = {"content-type": content_type}
        if sha256:
            headers["x-amz-meta-sha256"] = sha256
        status, _, _ = self._request("PUT", key, body,
                                     headers=headers)
        return status

    def put_file(self, key, path, content_type=
                 "application/octet-stream", sha256=None):
        """Streamed put from disk; sha256 is the sigv4 payload
        hash (caller computed it streaming) and rides as the
        meta header too, same as put()."""
        headers = {"content-type": content_type}
        if sha256:
            headers["x-amz-meta-sha256"] = sha256
        status, _, _ = self._request(
            "PUT", key, headers=headers, body_file=path,
            body_sha256=sha256, body_size=os.path.getsize(path))
        return status

    def head(self, key):
        try:
            _, headers, _ = self._request("HEAD", key)
            return {k.lower(): v for k, v in headers.items()}
        except S3Error as exc:
            if exc.status == 404:
                return None
            raise

    def get(self, key):
        """Fetch an object, in 64k range chunks when large. the
        vm egress proxy truncates larger bodies (IncompleteRead
        on a 286k ledger snapshot, dec 12 2026); ranged gets
        stay under whatever it chokes on, and hash verification
        upstream catches any silent short read."""
        headers = self.head(key)
        if headers is None:
            raise S3Error(f"GET {key} -> 404", status=404)
        size = int(headers.get("content-length") or 0)
        if size <= 32768:
            _, _, data = self._request("GET", key)
            return data
        chunks = []
        offset = 0
        while offset < size:
            end = min(offset + 32767, size - 1)
            _, _, data = self._request(
                "GET", key,
                headers={"range": f"bytes={offset}-{end}"})
            if len(data) != end - offset + 1:
                raise S3Error(
                    f"GET {key} range {offset}-{end} returned "
                    f"{len(data)} bytes")
            chunks.append(data)
            offset = end + 1
        return b"".join(chunks)

    def list_keys(self, prefix):
        """All keys under prefix (paginated list-objects-v2)."""
        keys = {}
        token = None
        ns = {"s3": "http://s3.amazonaws.com/doc/2006-03-01/"}
        while True:
            params = {"list-type": "2", "prefix": prefix}
            if token:
                params["continuation-token"] = token
            query = urllib.parse.urlencode(params)
            _, _, data = self._request("GET", "", query=query)
            root = ET.fromstring(data)
            for item in root.findall("s3:Contents", ns):
                k = item.findtext("s3:Key", namespaces=ns)
                size = item.findtext("s3:Size", namespaces=ns)
                keys[k] = int(size or 0)
            truncated = root.findtext("s3:IsTruncated",
                                      namespaces=ns)
            if truncated != "true":
                return keys
            token = root.findtext("s3:NextContinuationToken",
                                  namespaces=ns)


def destinations_from_env(env=None):
    """Configured destinations: name -> S3Client. absent bucket =
    absent destination (not an error); r2 lights up when oz
    supplies account endpoint + token."""
    env = env if env is not None else os.environ
    dests = {}
    bucket = env.get("BACKUP_S3_BUCKET")
    if bucket:
        region = env.get("BACKUP_S3_REGION", "us-east-1")
        endpoint = env.get(
            "BACKUP_S3_ENDPOINT",
            f"https://{bucket}.s3.{region}.amazonaws.com")
        dests["s3"] = S3Client(
            bucket, endpoint, region,
            env.get("BACKUP_S3_ACCESS_KEY_ID")
            or env.get("AWS_ACCESS_KEY_ID", ""),
            env.get("BACKUP_S3_SECRET_ACCESS_KEY")
            or env.get("AWS_SECRET_ACCESS_KEY", ""),
            env.get("AWS_SESSION_TOKEN"))
    bucket = env.get("BACKUP_R2_BUCKET")
    if bucket and env.get("BACKUP_R2_ENDPOINT"):
        dests["r2"] = S3Client(
            bucket, env["BACKUP_R2_ENDPOINT"], "auto",
            env.get("BACKUP_R2_ACCESS_KEY_ID", ""),
            env.get("BACKUP_R2_SECRET_ACCESS_KEY", ""))
    return dests


# ---------------------------------------------------------------- collect

def snapshot_db(db_path, dest_path):
    """Consistent sqlite snapshot via the backup api."""
    src = sqlite3.connect(f"file:{db_path}?mode=ro", uri=True)
    try:
        dst = sqlite3.connect(dest_path)
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()


def prune_tmp_snapshots(keep=TMP_SNAPSHOT_KEEP, parent=None):
    """Delete oldest /tmp/deploy-backup-* scratch dirs beyond
    the newest `keep`. returns count removed; failures ignored
    (a dir another run is using must not fail this backup)."""
    parent = parent or tempfile.gettempdir()
    try:
        names = [n for n in os.listdir(parent)
                 if n.startswith("deploy-backup-")]
    except OSError:
        return 0
    dirs = []
    for name in names:
        path = os.path.join(parent, name)
        try:
            if os.path.isdir(path):
                dirs.append((os.path.getmtime(path), path))
        except OSError:
            continue
    dirs.sort(reverse=True)
    removed = 0
    for _, path in dirs[max(keep, 0):]:
        try:
            shutil.rmtree(path)
            removed += 1
        except OSError:
            pass
    return removed


def collect(db_path, ingest_root, config_files=None):
    """Gather everything a restore needs.

    small config/pointer items ride as {key: (bytes, sha)};
    the ledger snapshot and bundle objects stay files on disk
    (paths + streamed hashes) — wave 3: backup holds no whole
    object in heap. caller owns collected["tmp"] cleanup
    (run_backup removes it after every destination)."""
    items = {}
    tmp = tempfile.mkdtemp(prefix="deploy-backup-")
    snap = os.path.join(tmp, "budget.db")
    snapshot_db(db_path, snap)
    snap_sha = sha256_file(snap)
    snap_size = os.path.getsize(snap)
    conn = sqlite3.connect(f"file:{snap}?mode=ro", uri=True)
    conn.row_factory = sqlite3.Row
    counts = {}
    for table in ("ledger", "ingest_bundles", "ingest_activations",
                  "deployments_seen"):
        try:
            counts[table] = conn.execute(
                f"SELECT COUNT(*) FROM {table}").fetchone()[0]
        except sqlite3.Error:
            counts[table] = None
    switches = []
    try:
        switches = [dict(r) for r in conn.execute(
            "SELECT * FROM env_switches ORDER BY slug")]
    except sqlite3.Error:
        pass
    conn.close()
    items["config/switches.json"] = _json_item(
        {"switches": switches})
    pointers = {}
    pointer_dir = os.path.join(ingest_root, "pointers")
    if os.path.isdir(pointer_dir):
        for name in sorted(os.listdir(pointer_dir)):
            if name.endswith(".json"):
                with open(os.path.join(pointer_dir, name),
                          "rb") as fh:
                    raw = fh.read()
                items[f"pointers/{name}"] = (raw, sha256_hex(raw))
                pointers[name[:-5]] = json.loads(raw)
    objects = {}
    objects_dir = os.path.join(ingest_root, "objects")
    if os.path.isdir(objects_dir):
        for aa in sorted(os.listdir(objects_dir)):
            sub = os.path.join(objects_dir, aa)
            if not os.path.isdir(sub):
                continue
            for name in sorted(os.listdir(sub)):
                path = os.path.join(sub, name)
                if os.path.isfile(path):
                    objects[name] = path
    for label, path in (config_files or {}).items():
        if path and os.path.isfile(path):
            with open(path, "rb") as fh:
                raw = fh.read()
            items[f"config/{label}"] = (raw, sha256_hex(raw))
    return {"items": items, "objects": objects, "counts": counts,
            "pointers": pointers, "switches": switches,
            "snapshot": {"path": snap, "sha256": snap_sha,
                         "size": snap_size},
            "tmp": tmp}


def _json_item(obj):
    raw = json.dumps(obj, indent=1, sort_keys=True).encode()
    return raw, sha256_hex(raw)


def default_config_files():
    """ssr config beside this module; registry one level up on the
    box (remote_dir/registry.json) or in the repo root on the vm."""
    files = {"ssr-projects.json": os.path.join(
        HERE, "ssr-projects.json")}
    for cand in (os.path.join(os.path.dirname(HERE),
                              "registry.json"),
                 os.environ.get("BACKUP_REGISTRY", "")):
        if cand and os.path.isfile(cand):
            files["registry.json"] = cand
            break
    return files


# ---------------------------------------------------------------- backup

def backup_to(client, collected, at, host):
    """Write one destination; return its manifest section."""
    ts = stamp(at)
    existing = client.list_keys(PREFIX + "objects/")
    uploaded = skipped = 0
    object_hashes = {}
    for sha, path in sorted(collected["objects"].items()):
        key = f"{PREFIX}objects/{sha[:2]}/{sha}"
        object_hashes[sha] = os.path.getsize(path)
        if key in existing:
            skipped += 1
            continue
        actual = sha256_file(path)
        if actual != sha:
            raise S3Error(f"object {sha} on disk hashes to "
                          f"{actual} — store corrupt, "
                          "refusing to back up corruption")
        if hasattr(client, "put_file"):
            client.put_file(key, path, sha256=sha)
        else:
            with open(path, "rb") as fh:
                client.put(key, fh.read(), sha256=sha)
        uploaded += 1
    written = {}
    snapshot = collected["snapshot"]
    snap_sha = snapshot["sha256"]
    ledger_key = f"{PREFIX}ledger/{ts}.db"
    if hasattr(client, "put_file"):
        client.put_file(ledger_key, snapshot["path"],
                        sha256=snap_sha)
    else:
        with open(snapshot["path"], "rb") as fh:
            client.put(ledger_key, fh.read(), sha256=snap_sha)
    written[ledger_key] = snap_sha
    for key, (data, sha) in sorted(collected["items"].items()):
        full = PREFIX + key
        client.put(full, data,
                   content_type="application/json", sha256=sha)
        written[full] = sha
    manifest = {
        "form": 1,
        "created_at": iso(at),
        "source_host": host,
        "ledger_key": ledger_key,
        "ledger_sha256": snap_sha,
        "ledger_bytes": snapshot["size"],
        "counts": collected["counts"],
        "pointers": collected["pointers"],
        "switches": collected["switches"],
        "objects_total": len(collected["objects"]),
        "objects_uploaded": uploaded,
        "objects_skipped": skipped,
        "object_bytes": sum(object_hashes.values()),
        "written": written,
    }
    raw, manifest_sha = _json_item(manifest)
    manifest_key = f"{PREFIX}manifests/{ts}.json"
    client.put(manifest_key, raw, content_type="application/json",
               sha256=manifest_sha)
    latest, _ = _json_item({
        "manifest_key": manifest_key,
        "manifest_sha256": manifest_sha,
        "ledger_key": ledger_key,
        "ledger_sha256": snap_sha,
        "created_at": iso(at),
    })
    client.put(f"{PREFIX}manifests/latest.json", latest,
               content_type="application/json")
    client.put(f"{PREFIX}ledger/latest.json", latest,
               content_type="application/json")
    # verify: head the manifest + ledger snapshot, hash metadata
    for key, sha in ((manifest_key, manifest_sha),
                     (ledger_key, snap_sha)):
        headers = client.head(key)
        if not headers:
            raise S3Error(f"verify failed: {key} missing after put")
        meta_sha = headers.get("x-amz-meta-sha256")
        if meta_sha and meta_sha != sha:
            raise S3Error(f"verify failed: {key} sha metadata "
                          f"{meta_sha} != {sha}")
    manifest["manifest_key"] = manifest_key
    manifest["manifest_sha256"] = manifest_sha
    return manifest


def run_backup(db_path, ingest_root, destinations=None, at=None,
               config_files=None):
    """Back up to every configured destination. one destination
    failing does not stop the others; result reports each."""
    at = at or now_utc()
    destinations = (destinations if destinations is not None
                    else destinations_from_env())
    if not destinations:
        return {"ok": False, "error": "no backup destination "
                "configured (BACKUP_S3_BUCKET / BACKUP_R2_BUCKET)",
                "destinations": {}}
    prune_tmp_snapshots()
    collected = collect(db_path, ingest_root,
                        config_files or default_config_files())
    try:
        host = socket.gethostname()
        results = {}
        for name, client in sorted(destinations.items()):
            try:
                manifest = backup_to(client, collected, at, host)
                results[name] = {"ok": True,
                                 "bucket": client.bucket,
                                 "manifest": manifest}
            except Exception as exc:  # per-destination isolation
                results[name] = {
                    "ok": False, "bucket": client.bucket,
                    "error": f"{type(exc).__name__}: {exc}"}
        return {"ok": any(r["ok"] for r in results.values()),
                "at": iso(at), "destinations": results,
                "counts": collected["counts"]}
    finally:
        # snapshot scratch must not outlive the run (it leaked
        # 5.4M/run before dec 22 2026)
        if collected.get("tmp"):
            shutil.rmtree(collected["tmp"], ignore_errors=True)


# ---------------------------------------------------------------- restore

def restore_from(client, target_dir):
    """Restore latest backup into target_dir layout:
    data/budget.db, data/ingest/{objects,pointers}, config/.
    verifies every hash it can. returns evidence dict."""
    latest = json.loads(client.get(f"{PREFIX}manifests/latest.json"))
    manifest_raw = client.get(latest["manifest_key"])
    if sha256_hex(manifest_raw) != latest["manifest_sha256"]:
        raise S3Error("manifest hash mismatch on restore")
    manifest = json.loads(manifest_raw)
    data_dir = os.path.join(target_dir, "data")
    ingest_dir = os.path.join(data_dir, "ingest")
    os.makedirs(os.path.join(ingest_dir, "objects"), exist_ok=True)
    os.makedirs(os.path.join(ingest_dir, "pointers"),
                exist_ok=True)
    os.makedirs(os.path.join(target_dir, "config"), exist_ok=True)
    ledger = client.get(manifest["ledger_key"])
    if sha256_hex(ledger) != manifest["ledger_sha256"]:
        raise S3Error("ledger snapshot hash mismatch on restore")
    with open(os.path.join(data_dir, "budget.db"), "wb") as fh:
        fh.write(ledger)
    objects = client.list_keys(PREFIX + "objects/")
    restored_objects = 0
    for key in sorted(objects):
        sha = key.rsplit("/", 1)[-1]
        data = client.get(key)
        if sha256_hex(data) != sha:
            raise S3Error(f"object {sha} hash mismatch on restore")
        sub = os.path.join(ingest_dir, "objects", sha[:2])
        os.makedirs(sub, exist_ok=True)
        with open(os.path.join(sub, sha), "wb") as fh:
            fh.write(data)
        restored_objects += 1
    restored_files = []
    for key, sha in sorted(manifest["written"].items()):
        if key == manifest["ledger_key"]:
            continue
        rel = key[len(PREFIX):]
        data = client.get(key)
        if sha256_hex(data) != sha:
            raise S3Error(f"{key} hash mismatch on restore")
        if rel.startswith("pointers/"):
            dest = os.path.join(ingest_dir, rel)
        else:
            dest = os.path.join(target_dir, rel)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as fh:
            fh.write(data)
        restored_files.append(rel)
    manifest["manifest_sha256"] = latest["manifest_sha256"]
    return {"manifest": manifest, "objects_restored":
            restored_objects, "files_restored": restored_files,
            "target": target_dir}


# ---------------------------------------------------------------- status

def backup_status(meta_value, at=None):
    """Shape stored backup status for GET /budget. meta_value is
    the json string the service stores after each run."""
    at = at or now_utc()
    if not meta_value:
        return {"configured": bool(destinations_from_env()),
                "last_run_at": None, "stale": True,
                "destinations": {},
                "note": "no backup has run yet"}
    try:
        stored = json.loads(meta_value)
    except ValueError:
        return {"configured": True, "last_run_at": None,
                "stale": True, "destinations": {},
                "error": "stored backup status unreadable"}
    dests = {}
    for name, result in stored.get("destinations", {}).items():
        entry = {"ok": result.get("ok"),
                 "bucket": result.get("bucket"),
                 "last_success_at": result.get("last_success_at")}
        if result.get("error"):
            entry["error"] = result["error"]
        last = result.get("last_success_at")
        entry["stale"] = (not last or
                          (at - _parse(last)).total_seconds()
                          > STALE_AFTER_SECONDS)
        dests[name] = entry
    return {"configured": True,
            "last_run_at": stored.get("at"),
            "stale": all(d["stale"] for d in dests.values())
                     if dests else True,
            "destinations": dests}


def _parse(text):
    return datetime.fromisoformat(
        text.replace("Z", "+00:00"))


def merge_status(previous_json, run_result):
    """Fold a run result into stored status, preserving each
    destination's last_success_at across later failures."""
    previous = {}
    if previous_json:
        try:
            previous = json.loads(previous_json)
        except ValueError:
            previous = {}
    dests = {}
    for name, result in run_result["destinations"].items():
        prev = previous.get("destinations", {}).get(name, {})
        dests[name] = {
            "ok": result["ok"],
            "bucket": result.get("bucket"),
            "error": result.get("error"),
            "last_success_at": (run_result["at"] if result["ok"]
                                else prev.get("last_success_at")),
        }
    return json.dumps({"at": run_result["at"],
                       "destinations": dests})


# ---------------------------------------------------------------- cli

def _default_db():
    return os.environ.get("BUDGET_DB", os.path.join(
        HERE, "data", "budget.db"))


def _default_ingest(db_path):
    return os.environ.get("INGEST_ROOT", os.path.join(
        os.path.dirname(os.path.abspath(db_path)), "ingest"))


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv or argv[0] not in ("backup", "restore", "status"):
        print(__doc__.split("cli:")[-1].strip(), file=sys.stderr)
        return 6
    cmd = argv[0]
    dests = destinations_from_env()
    if cmd == "status":
        print(json.dumps(
            {"destinations": {n: c.bucket
                              for n, c in dests.items()}},
            indent=1))
        return 0 if dests else 4
    if cmd == "backup":
        db = _default_db()
        result = run_backup(db, _default_ingest(db), dests)
        summary = {"ok": result["ok"], "at": result.get("at"),
                   "counts": result.get("counts"),
                   "destinations": {
                       n: {k: v for k, v in r.items()
                           if k != "manifest"}
                       for n, r in
                       result["destinations"].items()}}
        print(json.dumps(summary, indent=1))
        return 0 if result["ok"] else 5
    # restore
    dest_name = target = None
    args = argv[1:]
    while args:
        flag = args.pop(0)
        if flag == "--dest":
            dest_name = args.pop(0)
        elif flag == "--target":
            target = args.pop(0)
    if dest_name not in dests or not target:
        print("restore needs --dest <configured> --target DIR",
              file=sys.stderr)
        return 6
    evidence = restore_from(dests[dest_name], target)
    manifest = evidence.pop("manifest")
    evidence["manifest_created_at"] = manifest["created_at"]
    evidence["counts"] = manifest["counts"]
    print(json.dumps(evidence, indent=1))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
