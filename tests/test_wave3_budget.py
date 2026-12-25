"""one-box wave 3 deploy-budget cap work tests.

streaming ingest (tar stream, total decompressed cap,
incremental secret scan), sendfile/stream serve, bounded
threads, switch-writer lazy tenant cap 25, streamed backup.

run: python3 -m unittest tests.test_wave3_budget -v
"""

import hashlib
import io
import json
import os
import sqlite3
import sys
import tarfile
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from unittest import mock

ROOT = os.path.join(os.path.dirname(__file__), "..")
sys.path.insert(0, os.path.join(ROOT, "service"))
sys.path.insert(0, os.path.join(ROOT, "tenant-hosts"))
import app  # noqa: E402
import backup  # noqa: E402
import ingest  # noqa: E402
import python_host  # noqa: E402
import switch_writer  # noqa: E402

TOKEN = "wave3-test-token"


def manifest_for(files, project="hub", **over):
    manifest = {
        "form": 1, "project": project, "commit": "abc1234",
        "built_at": "2026-12-25T14:00:00-06:00", "kind": "data",
        "files": [{"path": path,
                   "sha256": hashlib.sha256(data).hexdigest(),
                   "bytes": len(data)}
                  for path, data in sorted(files.items())],
        "entrypoints": {}, "verify": [],
        "provenance": {
            "requester": "test-chat",
            "reason_what": "wave3 streaming proof",
            "reason_why_now": "cap work",
            "tests": {"suite": "wave3", "passed": 1,
                      "failed": 0},
        },
    }
    manifest.update(over)
    return manifest


def bundle_bytes(files, manifest=None, order=None, project="hub"):
    manifest = manifest or manifest_for(files, project=project)
    members = {"manifest.json": json.dumps(manifest).encode(),
               **files}
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for name in (order or sorted(members)):
            data = members[name]
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue(), manifest


class StreamingIngest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self.tmp.name, "ingest")
        self.conn = sqlite3.connect(":memory:")
        self.conn.row_factory = sqlite3.Row
        ingest.init(self.conn, self.root)

    def tearDown(self):
        self.conn.close()
        self.tmp.cleanup()

    def objects(self):
        found = []
        for base, _dirs, names in os.walk(
                os.path.join(self.root, "objects")):
            found.extend(names)
        return found

    def test_stream_submit_manifest_last_and_dedupe(self):
        # manifest anywhere in the tar: files spool first,
        # validate against it after.
        files = {"a.txt": b"alpha", "dir/b.bin": bytes(range(256))}
        raw, manifest = bundle_bytes(
            files, order=["dir/b.bin", "a.txt", "manifest.json"])
        result = ingest.submit_stream(
            self.conn, self.root, "hub", io.BytesIO(raw),
            length=len(raw))
        self.assertTrue(result["ok"])
        self.assertEqual(result["total_bytes"],
                         sum(len(d) for d in files.values()))
        self.assertEqual(len(self.objects()), 2)
        again = ingest.submit(self.conn, self.root, "hub", raw)
        self.assertTrue(again["deduped"])
        self.assertEqual(len(self.objects()), 2)
        # staging never leaks
        staging = os.path.join(self.root, ".staging")
        self.assertEqual(os.listdir(staging), [])

    def test_total_decompressed_cap_rejects_and_stores_nothing(self):
        files = {"a.bin": b"x" * 600, "b.bin": b"y" * 600}
        raw, _ = bundle_bytes(files)
        with mock.patch.object(ingest, "MAX_TOTAL_BYTES", 1000):
            with self.assertRaises(ingest.IngestError) as ctx:
                ingest.submit_stream(
                    self.conn, self.root, "hub", io.BytesIO(raw),
                    length=len(raw))
        self.assertEqual(ctx.exception.status, 413)
        self.assertIn("decompressed total", str(ctx.exception))
        self.assertEqual(self.objects(), [])

    def test_declared_total_over_cap_rejected(self):
        files = {"a.bin": b"x" * 10}
        manifest = manifest_for(files)
        manifest["files"][0]["bytes"] = ingest.MAX_TOTAL_BYTES + 1
        raw, _ = bundle_bytes(files, manifest=manifest)
        with self.assertRaises(ingest.IngestError) as ctx:
            ingest.submit(self.conn, self.root, "hub", raw)
        self.assertEqual(ctx.exception.status, 413)
        self.assertEqual(self.objects(), [])

    def test_secret_split_across_chunks_rejected(self):
        # credential straddling the 64k chunk boundary: the
        # incremental scanner's tail must still see it whole.
        secret = b"ghp_" + b"A" * 24
        pad = ingest.CHUNK_BYTES - 10
        files = {"big.txt": b"x" * pad + secret + b"y" * 100}
        raw, _ = bundle_bytes(files)
        with self.assertRaises(ingest.IngestError) as ctx:
            ingest.submit(self.conn, self.root, "hub", raw)
        self.assertIn("secret-shaped", str(ctx.exception))
        self.assertIn("big.txt", str(ctx.exception))
        self.assertNotIn("ghp_", str(ctx.exception))
        self.assertEqual(self.objects(), [])

    def test_compressed_cap_enforced_while_streaming(self):
        files = {"a.bin": os.urandom(4096)}
        raw, _ = bundle_bytes(files)
        with mock.patch.object(ingest, "MAX_BUNDLE_BYTES", 1024):
            with self.assertRaises(ingest.IngestError) as ctx:
                ingest.submit_stream(
                    self.conn, self.root, "hub", io.BytesIO(raw),
                    length=len(raw))
        self.assertEqual(ctx.exception.status, 413)
        self.assertEqual(self.objects(), [])

    def test_active_file_info_no_body_read(self):
        files = {"index.html": b"<p>hi</p>",
                 "asset.bin": b"z" * 100000}
        raw, _ = bundle_bytes(files)
        result = ingest.submit(self.conn, self.root, "hub", raw)
        ingest._write_pointer(self.root, "hub",
                              result["bundle_id"], None)
        info = ingest.active_file_info(
            self.conn, self.root, "hub", "asset.bin")
        self.assertEqual(info["size"], 100000)
        self.assertEqual(
            info["sha256"],
            hashlib.sha256(files["asset.bin"]).hexdigest())
        self.assertTrue(os.path.isfile(info["object_path"]))
        self.assertIsNone(ingest.active_file_info(
            self.conn, self.root, "hub", "../etc/passwd"))


class StreamServeHttp(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.saved = {k: os.environ.get(k) for k in
                     ("BUDGET_DB", "BUDGET_TOKEN", "INGEST_ROOT",
                      "VERCEL_TOKEN")}
        os.environ["BUDGET_DB"] = os.path.join(cls.tmp.name, "b.db")
        os.environ["INGEST_ROOT"] = os.path.join(
            cls.tmp.name, "ingest")
        os.environ["BUDGET_TOKEN"] = TOKEN
        os.environ.pop("VERCEL_TOKEN", None)
        cls.server = app.BoundedThreadingHTTPServer(
            ("127.0.0.1", 0), app.Handler, max_threads=4)
        cls.port = cls.server.server_address[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(
            target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        for key, value in cls.saved.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        cls.tmp.cleanup()

    def call(self, method, path, raw=None, headers=None,
             token=TOKEN):
        hdrs = dict(headers or {})
        if token:
            hdrs["Authorization"] = f"Bearer {token}"
        request = urllib.request.Request(
            self.base + path, method=method, data=raw,
            headers=hdrs)
        try:
            with urllib.request.urlopen(request) as response:
                return (response.status, response.read(),
                        response.headers)
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read(), exc.headers

    def test_large_bundle_submit_activate_stream_304_head(self):
        # ~3mb across files: submit streams, serve streams,
        # revalidation 304s off the manifest sha, HEAD carries
        # the real length with no body.
        blob = (b"0123456789abcdef" * 65536)  # 1mb
        files = {"index.html": b"<p>wave3</p>",
                 "a.bin": blob, "b.bin": blob[::-1],
                 "c.bin": blob}
        raw, _ = bundle_bytes(files, project="wave3proof")
        code, body, _ = self.call(
            "POST", "/ingest/wave3proof", raw=raw)
        self.assertIn(code, (200, 201), body)
        bundle_id = json.loads(body)["bundle_id"]
        code, body, _ = self.call(
            "POST", "/ingest/wave3proof/activate",
            raw=json.dumps({"bundle_id": bundle_id}).encode(),
            headers={"Content-Type": "application/json"})
        self.assertEqual(code, 200, body)
        code, body, headers = self.call(
            "GET", "/ingest/wave3proof/active/a.bin", token=None)
        self.assertEqual(code, 200)
        self.assertEqual(body, blob)
        etag = headers.get("ETag")
        self.assertEqual(
            etag,
            '"' + hashlib.sha256(blob).hexdigest() + '"')
        code, body, _ = self.call(
            "GET", "/ingest/wave3proof/active/a.bin", token=None,
            headers={"If-None-Match": etag})
        self.assertEqual(code, 304)
        self.assertEqual(body, b"")
        code, body, headers = self.call(
            "HEAD", "/ingest/wave3proof/active/a.bin", token=None)
        self.assertEqual(code, 200)
        self.assertEqual(body, b"")
        self.assertEqual(headers.get("Content-Length"),
                         str(len(blob)))

    def test_bounded_threads_pool(self):
        self.assertEqual(
            self.server._slots._value, 4)  # all slots free


class SwitchWriterTenant(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = self.tmp.name
        tenants = {}
        for env in ("prod", "preview"):
            data = os.path.join(root, "data", env)
            secret = os.path.join(root, "secrets", env)
            os.makedirs(data)
            os.makedirs(secret)
            # prod shape: canonical .env with backup keys beside
            # the token — only the token line may be read.
            with open(os.path.join(secret, ".env"), "w") as fh:
                fh.write("BACKUP_S3_SECRET_ACCESS_KEY=nope\n")
                fh.write(f"BUDGET_TOKEN={TOKEN}-{env}\n")
            tenants.setdefault("switch-writer", {
                "cap_mb": 25, "envs": {},
                "handler": "Handler",
                "module": os.path.join(
                    ROOT, "service", "switch_writer.py"),
                "siblings": [os.path.join(
                    ROOT, "service", "toggle.py")]})
            tenants["switch-writer"]["envs"][env] = {
                "data_dir": data, "secret_dir": secret,
                "vars": {
                    "BUDGET_DB": "{data_dir}/budget.db",
                    "BUDGET_TOKEN_FILE":
                        "{secret_dir}/.env"}}
        self.host = python_host.LazyHost({
            "host": "test", "port": 0, "hot_cap_mb": 75,
            "idle_ttl_s": 720, "root_dir": root,
            "tenants": tenants})

    def tearDown(self):
        self.tmp.cleanup()

    def hit(self, method, path, env="prod", token=None,
            body=b""):
        headers = {"x-casu-tenant": "switch-writer",
                   "x-casu-env": env}
        if token:
            headers["authorization"] = f"Bearer {token}"
        return self.host.dispatch(method, path, headers, body)

    def test_health_mode_and_auth(self):
        status, _, body = self.hit(
            "GET", "/switch-writer/health")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body)["service"],
                         "switch-writer")
        status, _, body = self.hit(
            "GET", "/switch-writer/switch/rng/mode")
        self.assertEqual(json.loads(body)["mode"], "prod")
        status, _, _ = self.hit("GET", "/switch-writer/switch")
        self.assertEqual(status, 401)
        # preview token does not open prod (env partition)
        status, _, _ = self.hit(
            "GET", "/switch-writer/switch",
            token=f"{TOKEN}-preview")
        self.assertEqual(status, 401)
        status, _, body = self.hit(
            "GET", "/switch-writer/switch",
            token=f"{TOKEN}-prod")
        self.assertEqual(status, 200)

    def test_flip_ledgers_and_envs_partition(self):
        payload = json.dumps({
            "mode": "preview", "reason": "wave3 proof",
            "updated_by": "test"}).encode()
        status, _, body = self.hit(
            "POST", "/switch-writer/switch/rng",
            env="preview", token=f"{TOKEN}-preview",
            body=payload)
        self.assertEqual(status, 200, body)
        result = json.loads(body)
        self.assertEqual(result["after"]["mode"], "preview")
        self.assertTrue(result["ledger_id"])
        # prod instance untouched by the preview flip
        status, _, body = self.hit(
            "GET", "/switch-writer/switch/rng/mode", env="prod")
        self.assertEqual(json.loads(body)["mode"], "prod")
        # ledger row shape matches app.flip_switch
        db = os.path.join(self.tmp.name, "data", "preview",
                          "budget.db")
        conn = sqlite3.connect(db)
        conn.row_factory = sqlite3.Row
        row = conn.execute(
            "SELECT * FROM ledger WHERE channel='switch'"
        ).fetchone()
        self.assertEqual(row["project"], "rng")
        self.assertEqual(row["charge"], "unbudgeted")
        self.assertEqual(row["status"], "deployed")
        self.assertEqual(row["environment"], "preview")
        conn.close()
        # accounting charges the cap-25 tenant
        acct = self.host.accounting()
        caps = {(t["tenant"], t["env"]): t["cap_mb"]
                for t in acct["tenants"]}
        self.assertEqual(caps[("switch-writer", "prod")], 25)

    def test_flip_validation(self):
        status, _, body = self.hit(
            "POST", "/switch-writer/switch/rng",
            token=f"{TOKEN}-prod",
            body=json.dumps({"mode": "preview"}).encode())
        self.assertEqual(status, 400)
        self.assertEqual(sorted(json.loads(body)["missing"]),
                         ["reason", "updated_by"])


class BackupStreaming(unittest.TestCase):
    def test_put_file_streams_and_signs_payload_hash(self):
        client = backup.S3Client(
            "bucket", "https://bucket.s3.us-east-1.amazonaws.com",
            "us-east-1", "ak", "sk")
        seen = {}

        def opener(req, timeout=None):
            seen["headers"] = dict(req.headers)
            seen["body"] = req.data.read()

            class Resp:
                status = 200
                headers = {}

                def __enter__(self):
                    return self

                def __exit__(self, *a):
                    return False

                def read(self, n=-1):
                    return b""
            return Resp()

        client._opener = opener
        with tempfile.NamedTemporaryFile(delete=False) as fh:
            fh.write(b"x" * 200000)
            path = fh.name
        try:
            sha = backup.sha256_file(path)
            client.put_file("k", path, sha256=sha)
        finally:
            os.unlink(path)
        self.assertEqual(seen["body"], b"x" * 200000)
        headers = {k.lower(): v for k, v in seen["headers"].items()}
        self.assertEqual(headers["x-amz-content-sha256"], sha)
        self.assertEqual(headers["content-length"], "200000")


class Wave3Config(unittest.TestCase):
    def test_switch_writer_tenant_cap25_and_router(self):
        with open(os.path.join(
                ROOT, "tenant-hosts", "python-tenants.json")) as fh:
            tenants = json.load(fh)["tenants"]
        writer = tenants["switch-writer"]
        self.assertEqual(writer["cap_mb"], 25)
        self.assertTrue(writer["module"].endswith(
            "service/switch_writer.py"))
        # prod writes the canonical db; preview is partitioned
        self.assertEqual(
            writer["envs"]["prod"]["vars"]["BUDGET_DB"],
            "/home/ubuntu/deploy-budget/data/budget.db")
        self.assertIn("{data_dir}",
                      writer["envs"]["preview"]["vars"]["BUDGET_DB"])
        with open(os.path.join(ROOT, "router", "router.json")) as fh:
            routes = json.load(fh)["lazy_routes"]
        lazy_py = [r for r in routes
                   if r["prefix"] == "/lazy-py"][0]
        self.assertIn("switch-writer", lazy_py["tenants"])

    def test_budget_unit_arena_and_memory_caps(self):
        with open(os.path.join(ROOT, "budget.service")) as fh:
            unit = fh.read()
        self.assertIn("MALLOC_ARENA_MAX=2", unit)
        self.assertIn("MemoryMax=64M", unit)
        self.assertIn("MemoryHigh=40M", unit)


if __name__ == "__main__":
    unittest.main()
