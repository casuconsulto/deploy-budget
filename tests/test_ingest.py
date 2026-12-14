"""ingest channel tests — validation, activation, rollback, auth.

run: python3 -m unittest discover -s tests -v
(stdlib only; in-process server on an ephemeral port, temp db +
temp bundle store. verify checks point back at this same server's
active-bundle route, which is exactly the api-origin proof shape.)
"""

import hashlib
import importlib.util
import io
import json
import os
import contextlib
import subprocess
import sys
import tarfile
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import ThreadingHTTPServer

ROOT = os.path.join(os.path.dirname(__file__), "..")
sys.path.insert(0, os.path.join(ROOT, "service"))
import app  # noqa: E402
import ingest  # noqa: E402

TOKEN = "test-token"


def load_driver(name):
    """Load a driver/ module under a unique name (driver/ingest.py
    would shadow service/ingest.py on sys.path)."""
    path = os.path.join(ROOT, "driver", f"{name}.py")
    spec = importlib.util.spec_from_file_location(
        f"driver_{name}", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def manifest_for(files, project="hub", **over):
    """A valid form-1 manifest over {path: bytes}; override fields."""
    manifest = {
        "form": 1,
        "project": project,
        "commit": "abc1234",
        "built_at": "2026-12-11T22:00:00-06:00",
        "kind": "data",
        "files": [{"path": path,
                   "sha256": hashlib.sha256(data).hexdigest(),
                   "bytes": len(data)}
                  for path, data in sorted(files.items())],
        "entrypoints": {},
        "verify": [],
        "provenance": {
            "requester": "test-chat",
            "reason_what": "registry card added",
            "reason_why_now": "hub stale since this morning",
            "tests": {"suite": "hub parity", "passed": 47,
                      "failed": 0},
        },
    }
    manifest.update(over)
    return manifest


def bundle_bytes(files, manifest=None, extra=None, project="hub",
                 **manifest_over):
    """tar.gz bundle bytes: manifest.json at root + files (+extra
    raw members for the rejection tests)."""
    manifest = manifest or manifest_for(files, project=project,
                                        **manifest_over)
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        members = {"manifest.json":
                   json.dumps(manifest).encode(), **files,
                   **(extra or {})}
        for name, data in members.items():
            info = tarfile.TarInfo(name)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue(), manifest


class IngestHttp(unittest.TestCase):
    """Base: one in-process server, fresh temp store per class."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        cls.saved_env = {k: os.environ.get(k) for k in (
            "BUDGET_DB", "BUDGET_TOKEN", "INGEST_ROOT",
            "INGEST_CI_SECRET", "VERCEL_TOKEN")}
        os.environ["BUDGET_DB"] = os.path.join(cls.tmp.name, "b.db")
        os.environ["INGEST_ROOT"] = os.path.join(cls.tmp.name,
                                                 "ingest")
        os.environ["BUDGET_TOKEN"] = TOKEN
        os.environ["INGEST_CI_SECRET"] = "ci-secret"
        os.environ.pop("VERCEL_TOKEN", None)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0),
                                         app.Handler)
        cls.port = cls.server.server_address[1]
        cls.base = f"http://127.0.0.1:{cls.port}"
        cls.thread = threading.Thread(
            target=cls.server.serve_forever, daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        for key, value in cls.saved_env.items():
            if value is None:
                os.environ.pop(key, None)
            else:
                os.environ[key] = value
        cls.tmp.cleanup()

    def call(self, method, path, body=None, token=TOKEN, raw=None,
             headers=None):
        data = raw
        hdrs = dict(headers or {})
        if body is not None:
            data = json.dumps(body).encode()
            hdrs.setdefault("Content-Type", "application/json")
        if raw is not None:
            hdrs.setdefault("Content-Type", "application/gzip")
        if token:
            hdrs["Authorization"] = f"Bearer {token}"
        request = urllib.request.Request(
            self.base + path, method=method, data=data,
            headers=hdrs)
        try:
            with urllib.request.urlopen(request) as response:
                payload = response.read()
                return response.status, payload, response.headers
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read(), exc.headers

    def call_json(self, *args, **kwargs):
        code, payload, _ = self.call(*args, **kwargs)
        return code, json.loads(payload)

    def submit(self, files, project="hub", **manifest_over):
        raw, manifest = bundle_bytes(files, project=project,
                                     **manifest_over)
        code, body = self.call_json("POST", f"/ingest/{project}",
                                    raw=raw)
        return code, body, manifest

    def submit_ok(self, files, project="hub", **manifest_over):
        code, body, _ = self.submit(files, project=project,
                                    **manifest_over)
        self.assertIn(code, (200, 201), body)
        return body["bundle_id"]

    def activate(self, project, bundle_id):
        return self.call_json(
            "POST", f"/ingest/{project}/activate",
            body={"bundle_id": bundle_id})


class TestValidation(IngestHttp):
    """every rejection names its reason; nothing half-stores."""

    def test_health_public_and_auth_401(self):
        code, body = self.call_json("GET", "/ingest/health",
                                    token=None)
        self.assertEqual(code, 200)
        self.assertTrue(body["ok"])
        raw, _ = bundle_bytes({"a.json": b"{}"})
        for method, path, kwargs in [
                ("GET", "/ingest", {}),
                ("GET", "/ingest/hub", {}),
                ("POST", "/ingest/hub", {"raw": raw}),
                ("POST", "/ingest/hub/activate",
                 {"body": {"bundle_id": "x"}}),
                ("POST", "/ingest/hub/rollback", {"body": {}}),
                ("POST", "/ingest/ci/webhook", {"body": {}})]:
            code, _ = self.call_json(method, path, token=None,
                                     **kwargs)
            self.assertEqual(code, 401, f"{method} {path}")
            code, _ = self.call_json(method, path, token="wrong",
                                     **kwargs)
            self.assertEqual(code, 401, f"{method} {path} wrong")

    def test_bad_form_rejected(self):
        code, body, _ = self.submit({"a.json": b"{}"}, form=2)
        self.assertEqual(code, 400)
        self.assertIn("form", body["error"])

    def test_project_mismatch_and_bad_kind(self):
        raw, _ = bundle_bytes({"a.json": b"{}"}, project="other")
        code, body = self.call_json("POST", "/ingest/hub", raw=raw)
        self.assertEqual(code, 400)
        self.assertIn("does not match", body["error"])
        code, body, _ = self.submit({"a.json": b"{}"}, kind="code")
        self.assertEqual(code, 400)
        self.assertIn("kind", body["error"])

    def test_hash_and_size_mismatch(self):
        files = {"a.json": b'{"x": 1}'}
        manifest = manifest_for(files)
        manifest["files"][0]["sha256"] = "0" * 64
        raw, _ = bundle_bytes(files, manifest=manifest)
        code, body = self.call_json("POST", "/ingest/hub", raw=raw)
        self.assertEqual(code, 400)
        self.assertIn("sha256 mismatch", body["error"])
        manifest = manifest_for(files)
        manifest["files"][0]["bytes"] = 999
        raw, _ = bundle_bytes(files, manifest=manifest)
        code, body = self.call_json("POST", "/ingest/hub", raw=raw)
        self.assertEqual(code, 400)
        self.assertIn("bytes", body["error"])

    def test_extra_and_missing_files(self):
        raw, _ = bundle_bytes({"a.json": b"{}"},
                              extra={"sneaky.json": b"{}"})
        code, body = self.call_json("POST", "/ingest/hub", raw=raw)
        self.assertEqual(code, 400)
        self.assertIn("not in manifest", body["error"])
        manifest = manifest_for({"a.json": b"{}", "b.json": b"{}"})
        raw, _ = bundle_bytes({"a.json": b"{}"}, manifest=manifest)
        code, body = self.call_json("POST", "/ingest/hub", raw=raw)
        self.assertEqual(code, 400)
        self.assertIn("absent", body["error"])

    def test_traversal_paths_rejected(self):
        for evil in ("../escape.json", "/abs.json", "a/../../b.json"):
            manifest = manifest_for({evil: b"{}"})
            raw, _ = bundle_bytes({evil: b"{}"}, manifest=manifest)
            code, body = self.call_json("POST", "/ingest/hub",
                                        raw=raw)
            self.assertEqual(code, 400, evil)
            self.assertIn("unsafe", body["error"])

    def test_missing_provenance_named(self):
        manifest = manifest_for({"a.json": b"{}"})
        del manifest["provenance"]["reason_why_now"]
        del manifest["provenance"]["tests"]["passed"]
        raw, _ = bundle_bytes({"a.json": b"{}"}, manifest=manifest)
        code, body = self.call_json("POST", "/ingest/hub", raw=raw)
        self.assertEqual(code, 400)
        self.assertIn("reason_why_now", body["missing"])
        self.assertIn("provenance.tests.passed", body["missing"])
        manifest = manifest_for({"a.json": b"{}"})
        del manifest["provenance"]
        raw, _ = bundle_bytes({"a.json": b"{}"}, manifest=manifest)
        code, body = self.call_json("POST", "/ingest/hub", raw=raw)
        self.assertEqual(code, 400)
        self.assertEqual(body["missing"], ["provenance"])

    def test_secret_rejected_naming_file_not_value(self):
        secret = "ghp_" + "A" * 36
        code, body, _ = self.submit(
            {"config.json": json.dumps({"t": secret}).encode()})
        self.assertEqual(code, 400)
        self.assertIn("config.json", body["error"])
        self.assertNotIn(secret, json.dumps(body))
        for payload in (b"key = sk-" + b"B" * 32,
                        b"AKIA" + b"C" * 16,
                        b"-----BEGIN RSA PRIVATE KEY-----",
                        b"Authorization: Bearer " + b"D" * 32):
            code, body, _ = self.submit({"x.txt": payload})
            self.assertEqual(code, 400, payload[:20])
            self.assertIn("secret-shaped", body["error"])

    def test_template_kind_requires_parity(self):
        code, body, _ = self.submit({"page.html": b"<p>hi</p>"},
                                    kind="template")
        self.assertEqual(code, 400)
        self.assertIn("parity", body["error"])
        manifest = manifest_for({"page.html": b"<p>hi</p>"},
                                kind="template")
        manifest["provenance"]["parity"] = {"passed": True}
        raw, _ = bundle_bytes({"page.html": b"<p>hi</p>"},
                              manifest=manifest)
        code, body = self.call_json("POST", "/ingest/hub", raw=raw)
        self.assertIn(code, (200, 201), body)
        manifest = manifest_for({"page2.html": b"<p>yo</p>"},
                                kinds=["template", "assets"])
        manifest["provenance"]["tests"]["parity_passed"] = True
        raw, _ = bundle_bytes({"page2.html": b"<p>yo</p>"},
                              manifest=manifest)
        code, body = self.call_json("POST", "/ingest/hub", raw=raw)
        self.assertIn(code, (200, 201), body)
        self.assertEqual(body["kinds"], ["assets", "template"])

    def test_not_a_tarball_and_no_manifest(self):
        code, body = self.call_json("POST", "/ingest/hub",
                                    raw=b"not gzip at all")
        self.assertEqual(code, 400)
        buf = io.BytesIO()
        with tarfile.open(fileobj=buf, mode="w:gz") as tar:
            data = b"{}"
            info = tarfile.TarInfo("a.json")
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
        code, body = self.call_json("POST", "/ingest/hub",
                                    raw=buf.getvalue())
        self.assertEqual(code, 400)
        self.assertIn("manifest.json", body["error"])


class TestContentType(unittest.TestCase):
    def test_md_served_text_plain_not_markdown(self):
        # gemini url_context rejects text/markdown (dec 14 drill);
        # canonical md is the foreign-agent surface.
        self.assertEqual(ingest.content_type_for("WELCOME.md"),
                         "text/plain; charset=utf-8")
        self.assertEqual(ingest.content_type_for("a/b.MD"),
                         "text/plain; charset=utf-8")
        self.assertEqual(ingest.content_type_for("x.markdown"),
                         "text/plain; charset=utf-8")

    def test_other_types_unchanged(self):
        self.assertEqual(ingest.content_type_for("index.html"),
                         "text/html; charset=utf-8")
        self.assertEqual(ingest.content_type_for("map.json"),
                         "application/json; charset=utf-8")
        self.assertEqual(ingest.content_type_for("x.bin"),
                         "application/octet-stream")


class TestActivation(IngestHttp):
    """submit -> activate -> serve -> verify-fail rollback -> back."""

    def test_submit_dedupe_activate_serve_ledger(self):
        files = {"registry.json": b'{"cards": ["docs"]}',
                 "sub/page.html": b"<p>hello hub</p>"}
        raw, manifest = bundle_bytes(files)
        code, first = self.call_json("POST", "/ingest/hub", raw=raw)
        self.assertEqual(code, 201)
        self.assertFalse(first["deduped"])
        self.assertFalse(first["activated"])
        self.assertEqual(first["bundle_id"],
                         ingest.bundle_id_for(manifest))
        code, second = self.call_json("POST", "/ingest/hub", raw=raw)
        self.assertEqual(code, 200)
        self.assertTrue(second["deduped"])
        self.assertEqual(second["bundle_id"], first["bundle_id"])

        # not active yet: public serving 404s
        code, _, _ = self.call(
            "GET", "/ingest/hub/active/registry.json", token=None)
        self.assertEqual(code, 404)

        code, result = self.activate("hub", first["bundle_id"])
        self.assertEqual(code, 200, result)
        self.assertTrue(result["ok"])
        self.assertFalse(result["rolled_back"])
        self.assertIsNone(result["previous"])
        self.assertTrue(result["ledger_id"])

        code, payload, headers = self.call(
            "GET", "/ingest/hub/active/sub/page.html", token=None)
        self.assertEqual(code, 200)
        self.assertEqual(payload, b"<p>hello hub</p>")
        self.assertIn("text/html", headers["Content-Type"])
        self.assertEqual(headers["X-Ingest-Bundle"],
                         first["bundle_id"])
        self.assertIn("must-revalidate", headers["Cache-Control"])
        # etag revalidation
        code, payload, _ = self.call(
            "GET", "/ingest/hub/active/sub/page.html", token=None,
            headers={"If-None-Match": headers["ETag"]})
        self.assertEqual(code, 304)
        self.assertEqual(payload, b"")
        # traversal spellings miss; unknown files 404
        for path in ("/ingest/hub/active/../registry.json",
                     "/ingest/hub/active/%2e%2e/registry.json",
                     "/ingest/hub/active/nope.json"):
            code, _, _ = self.call("GET", path, token=None)
            self.assertEqual(code, 404, path)

        # ledger: one ingest entry, unbudgeted, deployed, reasons
        code, ledger = self.call_json(
            "GET", "/budget/ledger?channel=ingest&project=hub")
        self.assertEqual(code, 200)
        entries = [e for e in ledger["entries"]
                   if e["id"] == result["ledger_id"]]
        self.assertEqual(len(entries), 1)
        entry = entries[0]
        self.assertEqual(entry["channel"], "ingest")
        self.assertEqual(entry["charge"], "unbudgeted")
        self.assertEqual(entry["status"], "deployed")
        self.assertEqual(entry["reason_what"],
                         "registry card added")
        self.assertEqual(entry["reason_why_prod"],
                         "hub stale since this morning")
        self.assertIn("hub parity: 47 passed", entry["reason_verified"])
        # ingest consumes no vercel slots
        code, state = self.call_json("GET", "/budget")
        self.assertEqual(state["rolling_count"], 0)

    def test_verify_success_against_active_route(self):
        verify = [{"url": f"{self.base}/ingest/verifyproj/active/"
                          "data.json",
                   "expect_status": 200,
                   "expect_contains": "fresh-content"}]
        bundle_id = self.submit_ok(
            {"data.json": b'{"v": "fresh-content"}'},
            project="verifyproj", verify=verify)
        code, result = self.activate("verifyproj", bundle_id)
        self.assertEqual(code, 200, result)
        self.assertTrue(result["verify"][0]["ok"])

    def test_verify_failure_auto_rollback(self):
        good = self.submit_ok({"data.json": b'{"v": 1}'},
                              project="flipproj")
        code, _ = self.activate("flipproj", good)
        self.assertEqual(code, 200)
        bad_verify = [{"url": f"{self.base}/ingest/flipproj/active/"
                              "data.json",
                       "expect_contains": "not-in-the-body"}]
        bad = self.submit_ok({"data.json": b'{"v": 2}'},
                             project="flipproj", verify=bad_verify)
        code, result = self.activate("flipproj", bad)
        self.assertEqual(code, 409)
        self.assertFalse(result["ok"])
        self.assertTrue(result["rolled_back"])
        self.assertEqual(result["active"], good)
        # old bundle still serves, byte-identical
        code, payload, _ = self.call(
            "GET", "/ingest/flipproj/active/data.json", token=None)
        self.assertEqual(payload, b'{"v": 1}')
        # history records the failed attempt
        code, state = self.call_json("GET", "/ingest/flipproj")
        self.assertEqual(state["active_bundle_id"], good)
        failed = [h for h in state["history"] if not h["ok"]]
        self.assertEqual(len(failed), 1)
        self.assertTrue(failed[0]["rolled_back"])
        self.assertIsNone(failed[0]["ledger_id"])

    def test_rollback_roundtrip(self):
        first = self.submit_ok({"data.json": b'{"v": 1}'},
                               project="rollproj")
        self.activate("rollproj", first)
        second = self.submit_ok({"data.json": b'{"v": 2}'},
                                project="rollproj")
        code, result = self.activate("rollproj", second)
        self.assertEqual(result["previous"], first)
        code, result = self.call_json(
            "POST", "/ingest/rollproj/rollback", body={})
        self.assertEqual(code, 200, result)
        self.assertEqual(result["active"], first)
        self.assertEqual(result["previous"], second)
        code, payload, _ = self.call(
            "GET", "/ingest/rollproj/active/data.json", token=None)
        self.assertEqual(payload, b'{"v": 1}')
        # rolling forward again is the same call
        code, result = self.call_json(
            "POST", "/ingest/rollproj/rollback", body={})
        self.assertEqual(result["active"], second)

    def test_rollback_without_previous_409(self):
        bundle_id = self.submit_ok({"data.json": b"{}"},
                                   project="lonelyproj")
        self.activate("lonelyproj", bundle_id)
        code, body = self.call_json(
            "POST", "/ingest/lonelyproj/rollback", body={})
        self.assertEqual(code, 409)
        self.assertIn("no previous", body["error"])

    def test_activate_unknown_bundle_404(self):
        code, body = self.activate("hub", "f" * 64)
        self.assertEqual(code, 404)
        code, body = self.call_json(
            "POST", "/ingest/hub/activate", body={})
        self.assertEqual(code, 400)
        self.assertEqual(body["missing"], ["bundle_id"])

    def test_project_and_all_reads(self):
        bundle_id = self.submit_ok({"data.json": b"{}"},
                                   project="readproj")
        self.activate("readproj", bundle_id)
        code, state = self.call_json("GET", "/ingest/readproj")
        self.assertEqual(code, 200)
        self.assertEqual(state["active"]["bundle_id"], bundle_id)
        self.assertEqual(
            state["active"]["provenance"]["requester"], "test-chat")
        self.assertEqual(len(state["bundles"]), 1)
        self.assertEqual(len(state["history"]), 1)
        code, everything = self.call_json("GET", "/ingest")
        self.assertIn("readproj", everything["projects"])
        readproj = everything["projects"]["readproj"]
        self.assertEqual(readproj["active_bundle_id"], bundle_id)
        self.assertTrue(readproj["last_ingest_at"])
        self.assertTrue(readproj["last_activated_at"])
        code, _ = self.call_json("GET", "/ingest/never-seen")
        self.assertEqual(code, 404)


class TestCiWebhook(IngestHttp):
    """the stub records and queues; it does not execute."""

    def test_webhook_bearer_and_secret(self):
        code, body = self.call_json(
            "POST", "/ingest/ci/webhook",
            body={"event": "push", "project": "hub"})
        self.assertEqual(code, 202)
        self.assertTrue(body["queued"])
        self.assertFalse(body["executed"])
        code, body = self.call_json(
            "POST", "/ingest/ci/webhook", token=None,
            body={"event": "push"},
            headers={"X-CI-Secret": "ci-secret"})
        self.assertEqual(code, 202)
        code, _ = self.call_json(
            "POST", "/ingest/ci/webhook", token=None,
            body={"event": "push"},
            headers={"X-CI-Secret": "wrong"})
        self.assertEqual(code, 401)


class TestDriver(IngestHttp):
    """driver/ingest.py: bundle building + ship against the api."""

    def make_dir(self, files):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for rel, data in files.items():
            path = os.path.join(tmp.name, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as fh:
                fh.write(data)
        return tmp.name

    def run_driver(self, argv):
        driver = load_driver("ingest")
        out = io.StringIO()
        saved = {k: os.environ.get(k)
                 for k in ("INGEST_API_URL", "BUDGET_TOKEN")}
        os.environ["INGEST_API_URL"] = self.base + "/ingest"
        os.environ["BUDGET_TOKEN"] = TOKEN
        try:
            with contextlib.redirect_stdout(out):
                code = driver.main(argv)
        finally:
            for key, value in saved.items():
                if value is None:
                    os.environ.pop(key, None)
                else:
                    os.environ[key] = value
        return code, json.loads(out.getvalue())

    def bundle_flags(self, directory, project="driverproj"):
        return ["--dir", directory, "--project", project,
                "--kind", "data", "--requester", "test-chat",
                "--what", "cards updated", "--why-now", "stale",
                "--tests-suite", "unit", "--tests-passed", "9",
                "--tests-failed", "0", "--commit", "def5678"]

    def test_client_bundle_building(self):
        directory = self.make_dir({
            "registry.json": b'{"cards": []}',
            "sub/page.html": b"<p>x</p>",
            ".git/config": b"ignored",
            "skip.tmp": b"ignored too",
        })
        driver = load_driver("ingest")
        summary, raw = driver.build_bundle(
            directory, excludes=["*.tmp"], project="driverproj",
            kinds=["data"], requester="test-chat", what="w",
            why_now="n", tests_suite="unit", tests_passed=9,
            tests_failed=0, commit="def5678")
        self.assertEqual(summary["file_count"], 3)  # + .deploy-token
        manifest = summary["manifest"]
        self.assertEqual(manifest["form"], 1)
        self.assertEqual(
            [f["path"] for f in manifest["files"]],
            [".deploy-token", "registry.json", "sub/page.html"])
        self.assertRegex(summary["deploy_token"],
                         r"^driverproj-[a-z2-7]{26}$")
        self.assertEqual(manifest["provenance"]["deploy_token"],
                         summary["deploy_token"])
        # the service accepts exactly what the client builds, and
        # both sides agree on the bundle id
        code, body = self.call_json("POST", "/ingest/driverproj",
                                    raw=raw)
        self.assertIn(code, (200, 201), body)
        self.assertEqual(body["bundle_id"], summary["bundle_id"])

    def test_bundle_refuses_root_manifest_and_symlink(self):
        driver = load_driver("ingest")
        directory = self.make_dir({"manifest.json": b"{}",
                                   "a.json": b"{}"})
        with self.assertRaises(driver.UsageError):
            driver.collect_files(directory)
        directory = self.make_dir({"a.json": b"{}"})
        os.symlink("/etc/hostname", os.path.join(directory, "link"))
        with self.assertRaises(driver.UsageError):
            driver.collect_files(directory)

    def test_ship_submit_status_rollback_cli(self):
        directory = self.make_dir({"data.json": b'{"v": 1}'})
        code, result = self.run_driver(
            ["ship"] + self.bundle_flags(directory))
        self.assertEqual(code, 0, result)
        self.assertTrue(result["ok"])
        first = result["bundle_id"]
        code, payload, _ = self.call(
            "GET", "/ingest/driverproj/active/data.json", token=None)
        self.assertEqual(payload, b'{"v": 1}')

        with open(os.path.join(directory, "data.json"), "wb") as fh:
            fh.write(b'{"v": 2}')
        code, result = self.run_driver(
            ["ship"] + self.bundle_flags(directory)
            + ["--verify-url",
               f"{self.base}/ingest/driverproj/active/data.json",
               "--verify-contains", '"v": 2'])
        self.assertEqual(code, 0, result)
        self.assertNotEqual(result["bundle_id"], first)

        code, result = self.run_driver(["status", "driverproj"])
        self.assertEqual(code, 0)
        self.assertEqual(result["active_bundle_id"],
                         result["active"]["bundle_id"])
        code, result = self.run_driver(["rollback", "driverproj"])
        self.assertEqual(code, 0, result)
        self.assertEqual(result["active"], first)
        code, result = self.run_driver(["status"])
        self.assertIn("driverproj", result["projects"])

    def test_submit_cli_infers_project(self):
        directory = self.make_dir({"data.json": b"{}"})
        out = os.path.join(directory, "out.tar.gz")
        code, result = self.run_driver(
            ["bundle"] + self.bundle_flags(directory,
                                           project="inferproj")
            + ["--out", out])
        self.assertEqual(code, 0, result)
        self.assertTrue(os.path.isfile(out))
        code, result = self.run_driver(["submit", out])
        self.assertEqual(code, 0, result)
        self.assertEqual(result["project"], "inferproj")
        self.assertFalse(result["activated"])


class TestCi(IngestHttp):
    """driver/ci.py: green bundles, red produces nothing."""

    def run_ci(self, argv, env_extra=None):
        env = {**os.environ,
               "INGEST_API_URL": self.base + "/ingest",
               "BUDGET_TOKEN": TOKEN, **(env_extra or {})}
        proc = subprocess.run(
            [sys.executable, os.path.join(ROOT, "driver", "ci.py"),
             *argv], capture_output=True, text=True, env=env)
        return proc.returncode, json.loads(proc.stdout)

    def make_dir(self, files):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        for rel, data in files.items():
            path = os.path.join(tmp.name, rel)
            os.makedirs(os.path.dirname(path), exist_ok=True)
            with open(path, "wb") as fh:
                fh.write(data)
        return tmp.name

    def test_green_bundles_with_exit_code_counts(self):
        directory = self.make_dir({"data.json": b"{}"})
        out = os.path.join(directory, "bundle.tar.gz")
        code, result = self.run_ci([
            "--project", "ciproj", "--dir", directory,
            "--test-cmd", "true", "--kind", "data",
            "--exclude", "bundle.tar.gz", "--out", out])
        self.assertEqual(code, 0, result)
        self.assertTrue(result["bundled"])
        self.assertFalse(result["shipped"])
        self.assertEqual(result["tests"]["passed"], 1)
        self.assertEqual(result["tests"]["suite"], "true")
        self.assertTrue(os.path.isfile(out))

    def test_red_exits_5_no_bundle(self):
        directory = self.make_dir({"data.json": b"{}"})
        out = os.path.join(directory, "bundle.tar.gz")
        code, result = self.run_ci([
            "--project", "ciproj", "--dir", directory,
            "--test-cmd", "false", "--kind", "data",
            "--out", out, "--ship"])
        self.assertEqual(code, 5)
        self.assertFalse(result["bundled"])
        self.assertFalse(os.path.exists(out))
        code, _ = self.call_json("GET", "/ingest/ciproj")
        # ciproj may exist from the green test; either way the red
        # run added no activation
        if code == 200:
            _, state = self.call_json("GET", "/ingest/ciproj")
            self.assertEqual(state["history"], [])

    def test_green_ship_activates_with_measured_counts(self):
        directory = self.make_dir({"data.json": b'{"ci": true}'})
        code, result = self.run_ci([
            "--project", "cishipproj", "--dir", directory,
            "--test-cmd", "python3 -c 'print(1)'", "--kind", "data",
            "--tests-suite", "unit", "--tests-passed", "12",
            "--tests-failed", "0", "--ship"])
        self.assertEqual(code, 0, result)
        self.assertTrue(result["shipped"])
        code, payload, _ = self.call(
            "GET", "/ingest/cishipproj/active/data.json", token=None)
        self.assertEqual(payload, b'{"ci": true}')
        code, state = self.call_json("GET", "/ingest/cishipproj")
        provenance = state["active"]["provenance"]
        self.assertEqual(provenance["requester"], "ci")
        self.assertEqual(provenance["tests"]["passed"], 12)


if __name__ == "__main__":
    unittest.main()
