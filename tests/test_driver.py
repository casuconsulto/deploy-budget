#!/usr/bin/env python3
"""driver tests: fake budget api (local http stub), driver run
as a subprocess exactly as chats and crons will run it.
manifest-only: no per-project deployment scripts. vercel prod
channel retired dec 18 2026: bare deploy defaults preview
(service when service-only), --channel prod/borrow/hotfix
hard-refuse naming the box channel, no vercel cli is ever run
(the fake cli marker must stay absent).
covers exit codes 0/2/3/4/5/6/7 in gate and shadow, dry-run
purity, missing reasons, emergency local log + sync, unknown
project, --no-deploy, manifest validation rejections,
forbidden_items, build argv, preview generic/service,
service channel + bootstrap retry.

run: python3 -m unittest discover -s tests -v
"""

import json
import os
import subprocess
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

DRIVER = Path(__file__).resolve().parent.parent / "driver" / "deploy.py"
REASONS = ["--what", "test feature abc123", "--why-prod", "batched, previewed",
           "--verified", "unit tests + preview curl"]

REGISTRY_META = {"schema": "casu.registry", "version": 2}


def v2_entry(name="testproj", *, source_dir=None, deploy_set=None,
             canonical_host=None, preview_label=None,
             preview_mode="generic", preview_service=None,
             preview_verify_urls=None, verify_urls=None,
             service=None, label=None, channels=None,
             dev_host=None, dev_mode=None, dev_service=None,
             dev_verify_urls=None, build=None, root_directory=None,
             forbidden_items=None, **extra):
    """registry v2 fixture: one component named after the project,
    environments prod/preview/dev. channels kwarg is accepted only
    to shape which environments exist in the fixture."""
    comp = {"name": name, "kind": "frontend"}
    if source_dir is not None:
        comp["source_dir"] = source_dir
    if deploy_set is not None:
        comp["deploy_set"] = deploy_set
    if build is not None:
        comp["build"] = build
    if root_directory is not None:
        comp["root_directory"] = root_directory
    if forbidden_items is not None:
        comp["forbidden_items"] = forbidden_items
    envs = {}
    want = set(channels) if channels else None
    if canonical_host or service or verify_urls or want is None \
            or "service" in (want or set()):
        prod = {"host": canonical_host, "tenancy": "resident",
                "placement": {"pool": "shared-services", "host": "ec2"}}
        if service is not None:
            prod["service"] = service
        if verify_urls is not None:
            prod["verify_urls"] = verify_urls
        envs["prod"] = prod
    if want == {"service"} and service is None:
        preview_mode = "manual"  # service-only, no spec: no box path
    if preview_mode != "manual" or preview_service is not None:
        prev = {"host": f"{preview_label or name}.preview.casuconsulto.click",
                "tenancy": "on-demand", "mode": preview_mode,
                "label": preview_label or name,
                "placement": {"pool": "shared-services", "host": "ec2",
                              "dir": f"/srv/preview/{preview_label or name}"}}
        if preview_service is not None:
            prev["service"] = preview_service
        if preview_verify_urls is not None:
            prev["verify_urls"] = preview_verify_urls
        envs["preview"] = prev
    if dev_mode is not None or dev_host or dev_service is not None \
            or (want and "dev" in want):
        dev = {"host": dev_host or f"{name}.dev.casuconsulto.click",
               "tenancy": "on-demand", "mode": dev_mode or "generic",
               "label": name,
               "placement": {"pool": "shared-services", "host": "ec2",
                             "dir": f"/srv/dev/{name}"}}
        if dev_service is not None:
            dev["service"] = dev_service
        if dev_verify_urls is not None:
            dev["verify_urls"] = dev_verify_urls
        envs["dev"] = dev
    comp["environments"] = envs
    entry = {"components": [comp]}
    if channels and not set(channels) <= {"dev", "preview", "service"}:
        entry["channels"] = channels  # invalid fixture: unknown key
    if label is not None:
        entry["label"] = label
    if source_dir is not None:
        entry["source_dir"] = source_dir
    entry.update(extra)
    return entry



class FakeApi:
    """configurable stub: set .decision / .borrow_decision / .state,
    inspect .requests [(method, path, payload)]."""

    def __init__(self):
        self.decision = "approved"
        self.borrow_decision = "approved"
        self.state = {"rolling_count": 10, "hard_limit": 100, "allotment": 3,
                      "reserve_remaining": 16,
                      "projects": {"testproj": {"used": 1, "allotment": 3, "headroom": 2},
                                   "donorproj": {"used": 0, "allotment": 3, "headroom": 3}}}
        self.requests = []
        self.counter = 0
        self.minted_token = None
        self.serve_token = True  # False -> /.deploy-token 404s
        self.token_file_serve = None  # serve token= from this file
        self.reject_service_once = False  # old-api bootstrap sim
        self.drop_first_request = False  # flaky api: close conn
        self.ledger_entries = []
        self.token_capture = None  # file fake deploy writes token to
        outer = self

        class Handler(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, code, obj):
                body = json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("content-type", "application/json")
                self.send_header("content-length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

            def do_GET(self):
                outer.requests.append(("GET", self.path, None))
                if self.path.startswith("/.deploy-token") or \
                        self.path.startswith(
                            "/budget/.deploy-token"):
                    token = outer.minted_token
                    if outer.token_file_serve and Path(
                            outer.token_file_serve).is_file():
                        for line in Path(
                                outer.token_file_serve
                        ).read_text().splitlines():
                            if line.startswith("token="):
                                token = line.split("=", 1)[1]
                    if not token and outer.token_capture and \
                            Path(outer.token_capture).is_file():
                        token = Path(outer.token_capture) \
                            .read_text().strip() or None
                    if outer.serve_token and token:
                        body = f"token={token}\n".encode()
                        self.send_response(200)
                        self.send_header("content-type", "text/plain")
                        self.send_header("content-length", str(len(body)))
                        self.end_headers()
                        self.wfile.write(body)
                        return
                    return self._send(404, {"error": "no token file"})
                if self.path == "/ok":
                    return self._send(200, {"ok": True})
                if self.path == "/budget":
                    return self._send(200, outer.state)
                if self.path.startswith("/budget/ledger"):
                    from urllib.parse import parse_qs, urlparse
                    q = parse_qs(urlparse(self.path).query)
                    rows = outer.ledger_entries
                    for key in ("project", "channel"):
                        if key in q:
                            rows = [r for r in rows
                                    if r.get(key) == q[key][0]]
                    return self._send(200, {"entries": rows})
                return self._send(404, {"error": "nope"})

            def do_POST(self):
                length = int(self.headers.get("content-length") or 0)
                payload = json.loads(self.rfile.read(length) or b"{}")
                outer.requests.append(("POST", self.path, payload))
                if self.path == "/budget/requests":
                    if outer.drop_first_request:
                        outer.drop_first_request = False
                        self.connection.close()
                        return
                    if outer.reject_service_once and \
                            payload.get("channel") == "service":
                        outer.reject_service_once = False
                        return self._send(400, {
                            "error": "channel must be vercel, "
                                     "ingest, or preview"})
                    outer.counter += 1
                    outer.ledger_entries.append({
                        "id": f"req-{outer.counter}",
                        "project": payload.get("project"),
                        "channel": payload.get("channel"),
                        "status": "deployed",
                        "requested_at":
                            "2999-01-01T00:00:00Z",
                        "deploy_token":
                            payload.get("deploy_token")})
                    outer.minted_token = payload.get("deploy_token")
                    return self._send(201, outer._decision_body(outer.decision,
                                                                f"req-{outer.counter}"))
                if self.path.startswith("/budget/requests/") and self.path.endswith("/borrow"):
                    rid = self.path.split("/")[3]
                    return self._send(200, outer._decision_body(outer.borrow_decision, rid))
                if self.path.startswith("/budget/requests/") and self.path.endswith("/outcome"):
                    return self._send(200, {"ok": True})
                return self._send(404, {"error": "nope"})

        self.server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(
            target=lambda: self.server.serve_forever(poll_interval=0.05), daemon=True)
        self.thread.start()

    @staticmethod
    def _decision_body(decision, rid):
        body = {"id": rid, "decision": decision}
        if decision == "approved":
            body["charge"] = "allotment"
        elif decision == "needs_borrow":
            body["proposed_donor"] = "donorproj"
        elif decision == "hard_gated":
            body["next_slot_free"] = "2026-12-12T00:00:00Z"
        return body

    @property
    def base(self):
        return f"http://127.0.0.1:{self.port}/budget"

    def posts(self, suffix):
        return [p for m, path, p in self.requests if m == "POST" and path.endswith(suffix)]

    def stop(self):
        self.server.shutdown()
        self.server.server_close()


class DriverTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.api = FakeApi()
        self.api.token_capture = root / "token-capture.txt"
        self.marker = root / "deployed.marker"
        src = root / "src"
        src.mkdir()
        (src / "index.html").write_text("<h1>hi</h1>")
        (src / "assets").mkdir()
        (src / "assets" / "site.css").write_text("body{}")
        (src / "tools").mkdir()
        (src / "tools" / "preview-server.py").write_text(
            "# preview shim server\n")
        (src / "secret-notes.txt").write_text("not for preview")
        (src / ".vercel").mkdir()
        (src / ".vercel" / "project.json").write_text('{"projectName":"testproj"}')
        # fake vercel cli: retired prod path must never run it;
        # marker existence = regression
        self.cli_listing = root / "cli-listing.txt"
        fake_cli = root / "vercel"
        fake_cli.write_text(
            "#!/usr/bin/env bash\n"
            f'echo ran >> "{self.marker}"\n'
            f'pwd > "{self.cli_listing}"\n'
            f'ls -a >> "{self.cli_listing}"\n'
            f'echo "$@" >> "{self.cli_listing}"\n'
            f"grep '^token=' .deploy-token | cut -d= -f2 > "
            f'"{self.api.token_capture}"\n'
            'if [ -n "${FAKE_DEPLOY_UPLOAD_LIMIT:-}" ] && '
            '[[ "$*" != *"--archive=tgz"* ]]; then\n'
            '  echo "Error: Too many requests - try again in '
            '24 hours (more than 5000, code: api-upload-free)"\n'
            '  exit 1\n'
            'fi\n'
            'echo "Production: https://testproj-abc123.vercel.app"\n'
            'echo "inspect https://vercel.com/ozmos/testproj/dpl_test123"\n'
            'exit "${FAKE_DEPLOY_EXIT:-0}"\n')
        fake_cli.chmod(0o755)
        self.registry = root / "registry.json"
        ok = f"http://127.0.0.1:{self.api.port}/ok"
        self.registry.write_text(json.dumps({
            "_meta": REGISTRY_META,
            "projects": {
                "testproj": v2_entry(
                    "testproj", source_dir=str(src),
                    deploy_set=["index.html", "assets"],
                    canonical_host="testproj.casuconsulto.click",
                    preview_label="testproj", preview_mode="generic",
                    preview_verify_urls=[ok], verify_urls=[ok]),
                "setproj": v2_entry(
                    "setproj", source_dir=str(src),
                    deploy_set=["index.html", "assets"],
                    canonical_host="setproj.casuconsulto.click",
                    preview_label="setproj", preview_mode="generic",
                    preview_verify_urls=[ok], verify_urls=[ok]),
                "shimproj": v2_entry(
                    "shimproj", source_dir=str(src),
                    deploy_set=["index.html"],
                    canonical_host="shimproj.casuconsulto.click",
                    preview_label="shimproj", preview_mode="shim",
                    verify_urls=[ok]),
            }}))
        self.pending = root / "pending.jsonl"
        self.env = {**os.environ,
                    "BUDGET_API_URL": self.api.base,
                    "BUDGET_TOKEN": "test-token",
                    "DEPLOY_BUDGET_REGISTRY": str(self.registry),
                    "DEPLOY_BUDGET_PENDING_FILE": str(self.pending),
                    "DEPLOY_BUDGET_TMPDIR": str(root / "stage"),
                    "DEPLOY_BUDGET_VERIFY_DELAY": "0",
                    "DEPLOY_BUDGET_TOKEN_VERIFY_BASE":
                        f"http://127.0.0.1:{self.api.port}",
                    "DEPLOY_BUDGET_PREVIEW_TARGET":
                        str(root / "preview-dist"),
                    "VERCEL_CLI": str(fake_cli)}
        self.preview_target = root / "preview-dist"
        # token verify reads the staged preview token file,
        # like the live preview surface serves /.deploy-token
        self.api.token_file_serve = self.preview_target / ".deploy-token"
        self.env.pop("DEPLOY_BUDGET_MODE", None)
        self.env.pop("FAKE_DEPLOY_EXIT", None)

    def tearDown(self):
        self.api.stop()
        self.tmp.cleanup()

    def run_driver(self, *args, env_extra=None):
        env = {**self.env, **(env_extra or {})}
        proc = subprocess.run([sys.executable, str(DRIVER), *args],
                              capture_output=True, text=True, env=env, timeout=60)
        try:
            out = json.loads(proc.stdout)
        except ValueError:
            self.fail(f"stdout is not json (exit {proc.returncode}):\n"
                      f"{proc.stdout}\n--- stderr ---\n{proc.stderr}")
        return proc.returncode, out, proc.stderr

    def deployed_preview(self):
        return (self.preview_target / "index.html").is_file()

    # ---------------------------------------------------------- happy paths
    def test_approved_gate_deploys_and_records_outcome(self):
        # bare deploy defaults to preview, never vercel prod
        code, out, _ = self.run_driver("testproj", *REASONS, "--gate")
        self.assertEqual(code, 0, out)
        self.assertEqual(out["channel"], "preview")
        self.assertTrue(out["deployed"])
        self.assertTrue(out["verified_live"])
        self.assertEqual(out["deployment_url"],
                         "https://testproj.preview.casuconsulto.click/")
        self.assertIsNone(out["deployment_id"])
        self.assertTrue(self.deployed_preview())
        self.assertFalse(self.marker.exists())  # vercel cli never ran
        req = self.api.posts("/requests")[0]
        self.assertEqual(req["reason_what"], "test feature abc123")
        outcome = self.api.posts("/outcome")[0]
        self.assertEqual(outcome["status"], "deployed")
        self.assertTrue(outcome["verified_live"])
        # deploy token: minted, in the request, verified live
        self.assertRegex(req["deploy_token"],
                         r"^testproj-[a-z2-7]{26}$")
        self.assertEqual(out["deploy_token"], req["deploy_token"])
        self.assertTrue(out["token_verified"])
        self.assertEqual(outcome["token_observed"],
                         req["deploy_token"])

    def test_deploy_subcommand_word_is_optional(self):
        code, out, _ = self.run_driver("deploy", "testproj", *REASONS, "--no-deploy")
        self.assertEqual(code, 0)
        self.assertFalse(self.marker.exists())

    def test_no_deploy_records_request_only(self):
        code, out, _ = self.run_driver("testproj", *REASONS, "--no-deploy")
        self.assertEqual(code, 0)
        self.assertFalse(out["deployed"])
        self.assertFalse(self.marker.exists())
        outcome = self.api.posts("/outcome")[0]
        self.assertEqual(outcome["status"], "requested-only")

    def test_deploy_set_staged_clean_for_preview(self):
        code, out, _ = self.run_driver("setproj", *REASONS, "--gate")
        self.assertEqual(code, 0, out)
        self.assertEqual(out["channel"], "preview")
        staged = sorted(p.name for p in self.preview_target.iterdir())
        self.assertIn("index.html", staged)
        self.assertIn("assets", staged)
        self.assertIn(".deploy-token", staged)
        self.assertNotIn(".vercel", staged)  # linkage never staged
        self.assertFalse(self.marker.exists())

    def test_prod_channel_hard_refused_naming_box_channel(self):
        for extra in (["--channel", "prod"],
                      ["--channel", "prod", "--dry-run"],
                      ["--environment", "production"]):
            code, out, _ = self.run_driver("testproj", *REASONS, *extra)
            self.assertEqual(code, 6, extra)
            self.assertIn("retired", out["error"])
            self.assertIn("--channel preview", out["error"])
        self.assertEqual(self.api.posts("/requests"), [])
        self.assertFalse(self.marker.exists())
        self.assertFalse(self.deployed_preview())

    def test_bare_deploy_service_only_defaults_service(self):
        self.write_registry({"testproj": self.service_entry()})
        code, out, _ = self.run_driver("testproj", *REASONS, "--dry-run")
        self.assertEqual(code, 0, out)
        self.assertEqual(out["channel"], "service")

    def test_bare_deploy_no_box_path_refuses_naming_fill_in(self):
        entry = self.base_entry(preview_mode="manual",
                                source_dir=None, deploy_set=None)
        self.write_registry({"testproj": entry})
        code, out, _ = self.run_driver("testproj", *REASONS)
        self.assertEqual(code, 6)
        self.assertIn("no box deploy path", out["error"])
        self.assertIn("--channel preview", out["error"])
        self.assertIn("--channel service", out["error"])
        self.assertEqual(self.api.posts("/requests"), [])

    # --------------------------------------------------------------- gating
    def test_needs_borrow_gate_exits_2_without_deploying(self):
        self.api.decision = "needs_borrow"
        code, out, _ = self.run_driver("testproj", *REASONS, "--gate")
        self.assertEqual(code, 2)
        self.assertEqual(out["proposed_donor"], "donorproj")
        self.assertFalse(self.marker.exists())

    def test_needs_borrow_shadow_deploys_with_warning(self):
        self.api.decision = "needs_borrow"
        code, out, stderr = self.run_driver("testproj", *REASONS)  # shadow default
        self.assertEqual(code, 0)
        self.assertEqual(out["mode"], "shadow")
        self.assertTrue(self.deployed_preview())
        self.assertTrue(any("needs_borrow" in w for w in out["warnings"]))
        outcome = self.api.posts("/outcome")[0]
        self.assertIn("needs_borrow", outcome["note"])

    def test_hard_gated_gate_exits_3_shadow_deploys(self):
        self.api.decision = "hard_gated"
        code, out, _ = self.run_driver("testproj", *REASONS, "--gate")
        self.assertEqual(code, 3)
        self.assertEqual(out["next_slot_free"], "2026-12-12T00:00:00Z")
        self.assertFalse(self.marker.exists())
        code, out, stderr = self.run_driver("testproj", *REASONS, "--shadow")
        self.assertEqual(code, 0)
        self.assertTrue(self.deployed_preview())
        self.assertIn("SHADOW", stderr)

    def test_borrow_flags_retired_refused(self):
        self.api.decision = "needs_borrow"
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--gate", "--borrow-from", "donorproj",
            "--justification", "oz said ship it, donor is idle", "--confirmed")
        self.assertEqual(code, 6)
        self.assertIn("borrow flags are retired", out["error"])
        self.assertFalse(self.deployed_preview())
        self.assertEqual(self.api.posts("/requests"), [])

    def test_partial_borrow_flags_refused(self):
        for extra in (["--borrow-from", "donorproj"],
                      ["--borrow-from", "donorproj", "--justification", "x"],
                      ["--confirmed"]):
            code, out, _ = self.run_driver("testproj", *REASONS, *extra)
            self.assertEqual(code, 6, extra)
        self.assertEqual(self.api.posts("/requests"), [])

    # ------------------------------------------------------------ api down
    def dead_api_env(self):
        return {"BUDGET_API_URL": "http://127.0.0.1:9/budget",
                "BUDGET_API_TIMEOUT": "2"}

    def test_api_unreachable_gate_exits_4(self):
        code, out, _ = self.run_driver("testproj", *REASONS, "--gate",
                                       env_extra=self.dead_api_env())
        self.assertEqual(code, 4)
        self.assertFalse(self.marker.exists())
        self.assertFalse(self.pending.exists())

    def test_api_unreachable_shadow_deploys_and_logs_pending(self):
        code, out, _ = self.run_driver("testproj", *REASONS,
                                       env_extra=self.dead_api_env())
        self.assertEqual(code, 0)
        self.assertTrue(self.deployed_preview())
        entries = [json.loads(l) for l in self.pending.read_text().splitlines()]
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0]["payload"]["project"], "testproj")
        self.assertEqual(entries[0]["outcome"]["status"], "deployed")

    def test_emergency_gate_deploys_logs_then_syncs(self):
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--gate", "--emergency",
            "--justification", "prod is down, api is down",
            env_extra=self.dead_api_env())
        self.assertEqual(code, 0)
        self.assertTrue(self.deployed_preview())
        self.assertFalse(self.marker.exists())
        self.assertTrue(self.pending.exists())
        # api returns: next run syncs the pending entry as an emergency
        # request (with its outcome) and removes it from the local log
        code, out, _ = self.run_driver("testproj", *REASONS, "--no-deploy")
        self.assertEqual(code, 0)
        self.assertEqual(out["pending_synced"], 1)
        self.assertFalse(self.pending.exists())
        synced = [p for p in self.api.posts("/requests") if p.get("emergency")]
        self.assertEqual(len(synced), 1)
        self.assertEqual(synced[0]["justification"], "prod is down, api is down")
        outcomes = self.api.posts("/outcome")
        self.assertTrue(any(o["status"] == "deployed" for o in outcomes))

    def test_emergency_without_justification_refused(self):
        code, out, _ = self.run_driver("testproj", *REASONS, "--emergency")
        self.assertEqual(code, 6)

    # --------------------------------------------------------------- usage
    def test_missing_reason_refused_no_request(self):
        code, out, _ = self.run_driver("testproj", "--what", "x")
        self.assertEqual(code, 6)
        self.assertIn("--why-prod", out["error"])
        self.assertEqual(self.api.requests, [])
        code, out, _ = self.run_driver("testproj", "--what", "  ",
                                       "--why-prod", "y", "--verified", "z")
        self.assertEqual(code, 6)

    def test_unknown_project_refused(self):
        code, out, _ = self.run_driver("nosuchproj", *REASONS)
        self.assertEqual(code, 6)
        self.assertIn("unknown project", out["error"])
        self.assertEqual(self.api.requests, [])

    def test_mode_from_env(self):
        self.api.decision = "hard_gated"
        code, out, _ = self.run_driver("testproj", *REASONS,
                                       env_extra={"DEPLOY_BUDGET_MODE": "gate"})
        self.assertEqual(code, 3)
        code, out, _ = self.run_driver("testproj", *REASONS,
                                       env_extra={"DEPLOY_BUDGET_MODE": "bogus"})
        self.assertEqual(code, 6)

    # -------------------------------------------------------------- dry run
    def test_dry_run_creates_no_request(self):
        code, out, _ = self.run_driver("testproj", *REASONS, "--dry-run")
        self.assertEqual(code, 0)
        self.assertEqual(out["channel"], "preview")  # bare default
        self.assertEqual(out["decision"], "approved")
        self.assertEqual(out["charge"], "unbudgeted")
        self.assertFalse(out["deployed"])
        self.assertFalse(self.marker.exists())
        self.assertEqual(self.api.posts("/requests"), [])

    def test_dry_run_unbudgeted_regardless_of_budget_state(self):
        # preview/service are unbudgeted: exhausted allotment /
        # rolling count no longer shape a bare dry-run
        self.api.state["projects"]["testproj"] = {"used": 3, "allotment": 3, "headroom": 0}
        self.api.state["rolling_count"] = 100
        code, out, _ = self.run_driver("testproj", *REASONS, "--dry-run")
        self.assertEqual((code, out["decision"], out["charge"]),
                         (0, "approved", "unbudgeted"))
        self.assertEqual(self.api.posts("/requests"), [])

    def test_dry_run_api_down_still_reports_preview_plan(self):
        code, out, _ = self.run_driver("testproj", *REASONS, "--dry-run",
                                       env_extra=self.dead_api_env())
        self.assertEqual(code, 0)
        self.assertEqual(out["decision"], "approved")
        self.assertEqual(out["channel"], "preview")
        self.assertFalse(self.marker.exists())

    # --------------------------------------------------------- deploy fails
    def test_deploy_failure_exits_5_and_records(self):
        self.write_registry({"testproj": self.base_entry(
            deploy_set=["index.html", "no-such-item"])})
        code, out, _ = self.run_driver("testproj", *REASONS, "--gate")
        self.assertEqual(code, 5)
        self.assertFalse(out["deployed"])
        self.assertIn("deploy_set items missing", out["error"])
        outcome = self.api.posts("/outcome")[0]
        self.assertEqual(outcome["status"], "failed")
        self.assertEqual(outcome["outcome"], "error")
        self.assertFalse(self.marker.exists())

    def test_hotfix_retired_refused(self):
        for extra in (["--hotfix"], ["--channel", "preview", "--hotfix"],
                      ["--channel", "prod", "--hotfix"]):
            code, out, _ = self.run_driver("testproj", *REASONS, *extra)
            self.assertEqual(code, 6, extra)
            self.assertIn("--hotfix is retired", out["error"])
        self.assertEqual(self.api.posts("/requests"), [])

    # ------------------------------------------------- tokens + preview
    def test_token_not_observed_live_exits_7_unverified(self):
        self.api.serve_token = False
        code, out, _ = self.run_driver("testproj", *REASONS, "--gate")
        self.assertEqual(code, 7)
        self.assertTrue(out["deployed"])       # command ran...
        self.assertFalse(out["token_verified"])  # ...not successful
        outcome = self.api.posts("/outcome")[0]
        self.assertEqual(outcome["status"], "unverified")
        self.assertFalse(outcome["token_verified"])
        self.assertIn("not successful", outcome["verification_note"])

    def test_preview_channel_stages_token_and_records_unbudgeted(self):
        target = Path(self.tmp.name) / "preview-dist"
        code, out, _ = self.run_driver(
            "setproj", *REASONS, "--channel", "preview",
            env_extra={"DEPLOY_BUDGET_PREVIEW_TARGET": str(target)})
        self.assertEqual(code, 0, out)
        self.assertEqual(out["channel"], "preview")
        self.assertTrue(out["token_verified"])
        token_file = (target / ".deploy-token").read_text()
        self.assertIn(f"token={out['deploy_token']}", token_file)
        self.assertIn("channel=preview", token_file)
        self.assertTrue((target / "index.html").is_file())
        self.assertFalse((target / ".vercel").exists())
        req = self.api.posts("/requests")[0]
        self.assertEqual(req["channel"], "preview")
        self.assertEqual(req["environment"], "preview")
        outcome = self.api.posts("/outcome")[0]
        self.assertEqual(outcome["status"], "deployed")
        self.assertTrue(outcome["token_verified"])

    def test_dev_channel_stages_token_and_records_unbudgeted(self):
        # casu stage1: dev = explicit-only third environment,
        # <label>.dev host, unbudgeted, switch check skipped
        entry = self.base_entry(
            channels=["dev", "preview"],
            dev_host="testproj.dev.casuconsulto.click",
            dev_mode="generic",
            dev_verify_urls=[f"http://127.0.0.1:{self.api.port}/ok"])
        self.write_registry({"testproj": entry})
        target = Path(self.tmp.name) / "dev-dist"
        self.api.token_file_serve = target / ".deploy-token"
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--channel", "dev",
            env_extra={"DEPLOY_BUDGET_DEV_TARGET": str(target)})
        self.assertEqual(code, 0, out)
        self.assertEqual(out["channel"], "dev")
        self.assertEqual(out["environment"], "dev")
        self.assertEqual(out["deployment_url"],
                         "https://testproj.dev.casuconsulto.click/")
        self.assertTrue(out["token_verified"])
        self.assertTrue(out["switch_check"]["match"])
        token_file = (target / ".deploy-token").read_text()
        self.assertIn("channel=dev", token_file)
        req = self.api.posts("/requests")[0]
        self.assertEqual(req["channel"], "dev")
        self.assertEqual(req["environment"], "dev")

    def test_dev_dry_run_and_bare_default_stays_preview(self):
        entry = self.base_entry(channels=["dev", "preview"],
                                dev_mode="generic")
        self.write_registry({"testproj": entry})
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--channel", "dev", "--dry-run")
        self.assertEqual(code, 0, out)
        self.assertEqual(out["dev_url"],
                         "https://testproj.dev.casuconsulto.click/")
        self.assertEqual(self.api.posts("/requests"), [])
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--dry-run")
        self.assertEqual(code, 0, out)
        self.assertEqual(out["channel"], "preview")

    def test_dev_service_mode_without_spec_refuses(self):
        entry = self.base_entry(channels=["dev"], dev_mode="service")
        self.write_registry({"testproj": entry})
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--channel", "dev")
        self.assertEqual(code, 6)
        self.assertIn("service", out["error"])
        self.assertEqual(self.api.posts("/requests"), [])

    def test_preview_shim_without_manifest_spec_refuses(self):
        # legacy shim with no preview_service spec: refused at
        # manifest validation, never run as a script
        code, out, _ = self.run_driver(
            "shimproj", *REASONS, "--channel", "preview")
        self.assertEqual(code, 6)
        self.assertIn("service", out["error"])
        self.assertEqual(self.api.posts("/requests"), [])

    def preview_service_entry(self, mode="service"):
        return self.base_entry(
            preview_mode=mode,
            preview_service={
                "remote_dir": "/srv/preview/testproj",
                "build": [["python3", "-c",
                           "open('built.txt', 'w')"
                           ".write('built')"]],
                "stage_items": ["index.html", "assets",
                                "built.txt"],
                "stage_excludes": ["secret-notes.txt"],
                "server_file": "tools/preview-server.py",
                "unit": {
                    "name": "preview-testproj",
                    "description": "testproj preview",
                    "user": "tacitus",
                    "working_directory":
                        "/srv/preview/testproj",
                    "exec_start": [
                        "/usr/bin/python3",
                        "/srv/preview/testproj/"
                        "preview-server.py",
                        "--root", "/srv/preview/testproj/dist",
                        "--port", "8010",
                        "--prefix", "/testproj"],
                    "restart": "on-failure"},
                "caddy": {"snippets": [{
                    "marker": "preview-testproj",
                    "anchor": "\t@trackist path",
                    "position": "before",
                    "text": "\t# preview-testproj\n"
                            "\t@testproj path /testproj\n"
                            "\thandle @testproj {\n"
                            "\t\treverse_proxy "
                            "127.0.0.1:8010\n\t}\n"}]},
                "verify_urls":
                    [f"http://127.0.0.1:{self.api.port}/ok"],
                "verify_checks": [{
                    "url":
                        f"http://127.0.0.1:{self.api.port}/ok",
                    "contains": ['"ok": true']}]})

    def test_preview_service_executor_local_mirror(self):
        self.write_registry(
            {"testproj": self.preview_service_entry()})
        target = Path(self.tmp.name) / "preview-remote"
        target.mkdir()
        (target / "Caddyfile").write_text(
            "preview.example {\n\t@trackist path /trackist\n}\n")
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--channel", "preview",
            env_extra={"DEPLOY_BUDGET_PREVIEW_TARGET": str(target)})
        self.assertEqual(code, 0, out)
        self.assertTrue(out["token_verified"])
        dist = target / "dist"
        self.assertTrue((dist / "index.html").is_file())
        self.assertEqual((dist / "built.txt").read_text(), "built")
        self.assertFalse((dist / "secret-notes.txt").exists())
        self.assertIn(f"token={out['deploy_token']}",
                      (dist / ".deploy-token").read_text())
        self.assertTrue((target / "preview-server.py").is_file())
        unit = (target / "preview-testproj.service").read_text()
        self.assertIn("ExecStart=/usr/bin/python3 "
                      "/srv/preview/testproj/preview-server.py",
                      unit)
        caddy = (target / "Caddyfile").read_text()
        self.assertIn("# preview-testproj", caddy)
        self.assertLess(caddy.index("@testproj"),
                        caddy.index("@trackist"))
        self.assertTrue(any(c["ok"] for c in out["verify"]))
        req = self.api.posts("/requests")[0]
        self.assertEqual(req["channel"], "preview")


    def test_preview_service_env_files_assembled(self):
        # casu stage5: preview/dev service secrets via manifest
        # env_files, same assembly as service channel.
        secret = Path(self.tmp.name) / "ui-passcode-hash"
        secret.write_text("deadbeefhash\n")
        entry = self.preview_service_entry()
        entry["components"][0]["environments"]["preview"]["service"]["env_files"] = [{
            "local": str(secret), "env_var": "CASU_UI_PASSCODE_HASH",
            "required": True}]
        entry["components"][0]["environments"]["preview"]["service"]["unit"]["environment_file"] = \
            "/srv/preview/testproj/.env"
        self.write_registry({"testproj": entry})
        target = Path(self.tmp.name) / "preview-remote-env"
        target.mkdir()
        (target / "Caddyfile").write_text(
            "preview.example {\n\t@trackist path /trackist\n}\n")
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--channel", "preview",
            env_extra={"DEPLOY_BUDGET_PREVIEW_TARGET": str(target)})
        self.assertEqual(code, 0, out)
        env_text = (target / ".env").read_text()
        self.assertIn("CASU_UI_PASSCODE_HASH=deadbeefhash", env_text)
        self.assertFalse((target / ".casu-ui-passcode-hash-pending").exists())
        unit = (target / "preview-testproj.service").read_text()
        self.assertIn("EnvironmentFile=/srv/preview/testproj/.env", unit)

    def test_env_files_same_basename_do_not_collide(self):
        # infra vault tenant (dec 23 2026): elicit + vault agent
        # tokens share local basename agent-token; pending staging
        # by basename consumed one and failed the other required.
        dirs = []
        for name, value in (("elicit", "elicit-token-value"),
                            ("vault", "vault-token-value")):
            d = Path(self.tmp.name) / name
            d.mkdir()
            (d / "agent-token").write_text(value + "\n")
            dirs.append(d)
        entry = self.preview_service_entry()
        entry["components"][0]["environments"]["preview"]["service"]["env_files"] = [
            {"local": str(dirs[0] / "agent-token"),
             "env_var": "CASU_ELICIT_TOKEN", "required": True},
            {"local": str(dirs[1] / "agent-token"),
             "env_var": "CASU_VAULT_TOKEN", "required": True}]
        entry["components"][0]["environments"]["preview"]["service"]["unit"]["environment_file"] = \
            "/srv/preview/testproj/.env"
        self.write_registry({"testproj": entry})
        target = Path(self.tmp.name) / "preview-remote-env-collide"
        target.mkdir()
        (target / "Caddyfile").write_text(
            "preview.example {\n\t@trackist path /trackist\n}\n")
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--channel", "preview",
            env_extra={"DEPLOY_BUDGET_PREVIEW_TARGET": str(target)})
        self.assertEqual(code, 0, out)
        env_text = (target / ".env").read_text()
        self.assertIn("CASU_ELICIT_TOKEN=elicit-token-value", env_text)
        self.assertIn("CASU_VAULT_TOKEN=vault-token-value", env_text)
        self.assertFalse(list(target.glob(".*-pending")))

    def test_preview_service_env_files_required_missing_refuses(self):
        entry = self.preview_service_entry()
        entry["components"][0]["environments"]["preview"]["service"]["env_files"] = [{
            "local": str(Path(self.tmp.name) / "nope"),
            "env_var": "CASU_UI_PASSCODE_HASH", "required": True}]
        self.write_registry({"testproj": entry})
        target = Path(self.tmp.name) / "preview-remote-env-missing"
        target.mkdir()
        (target / "Caddyfile").write_text(
            "preview.example {\n\t@trackist path /trackist\n}\n")
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--channel", "preview",
            env_extra={"DEPLOY_BUDGET_PREVIEW_TARGET": str(target)})
        self.assertNotEqual(code, 0)
        self.assertIn("CASU_UI_PASSCODE_HASH", out["error"])


    def test_scp_argv_translates_ssh_port_flag(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "deploy_driver", Path(__file__).parent.parent
            / "driver" / "deploy.py")
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        argv = mod._scp_argv({"ssh_options": ["-o", "ProxyCommand=none",
                                              "-p", "22"]})
        self.assertIn("-P", argv)
        self.assertNotIn("-p", argv)

    def test_preview_legacy_shim_with_spec_accepted(self):
        self.write_registry(
            {"testproj": self.preview_service_entry(mode="shim")})
        target = Path(self.tmp.name) / "preview-remote-shim"
        target.mkdir()
        (target / "Caddyfile").write_text(
            "preview.example {\n\t@trackist path /trackist\n}\n")
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--channel", "preview",
            env_extra={"DEPLOY_BUDGET_PREVIEW_TARGET": str(target)})
        self.assertEqual(code, 0, out)
        self.assertTrue((target / "dist" / "index.html").is_file())

    def test_preview_borrow_flags_refused_and_dry_run(self):
        code, out, _ = self.run_driver(
            "setproj", *REASONS, "--channel", "preview",
            "--borrow-from", "donorproj", "--justification", "x",
            "--confirmed")
        self.assertEqual(code, 6)
        code, out, _ = self.run_driver(
            "setproj", *REASONS, "--channel", "preview", "--dry-run")
        self.assertEqual(code, 0)
        self.assertEqual(out["decision"], "approved")
        self.assertEqual(out["charge"], "unbudgeted")
        self.assertEqual(out["preview_url"],
                         "https://setproj.preview.casuconsulto.click/")
        self.assertIsNone(out["deploy_token"])
        self.assertEqual(self.api.posts("/requests"), [])

    # ------------------------------------------------- manifest schema
    def write_registry(self, projects):
        self.registry.write_text(json.dumps(
            {"_meta": REGISTRY_META, "projects": projects}))

    def base_entry(self, **over):
        src = Path(self.tmp.name) / "src"
        ok = f"http://127.0.0.1:{self.api.port}/ok"
        kw = {"source_dir": str(src),
              "deploy_set": ["index.html", "assets"],
              "canonical_host": "testproj.casuconsulto.click",
              "preview_label": "testproj",
              "preview_mode": "generic",
              "preview_verify_urls": [ok], "verify_urls": [ok]}
        kw.update(over)
        return v2_entry("testproj", **kw)

    def test_manifest_script_keys_rejected(self):
        for over, field in [
                ({"deploy_script": "deploy.sh"}, "deploy_script"),
                ({"preview_script": "tools/deploy-preview.sh"},
                 "preview_script"),
                ({"preview_service": {"remote_dir": "/srv/x",
                                      "unit": {"name": "x",
                                               "restart_script":
                                               "r.sh"}}},
                 "restart_script")]:
            self.write_registry({"testproj": self.base_entry(**over)})
            code, out, _ = self.run_driver("testproj", *REASONS)
            self.assertEqual(code, 6, over)
            self.assertIn(field, out["error"])
            self.assertFalse(self.marker.exists())
        self.assertEqual(self.api.posts("/requests"), [])

    def test_manifest_shell_string_build_rejected(self):
        for build in ["python3 build.py", ["python3", "build.py"],
                      [["python3 build.py"], "make"]]:
            self.write_registry(
                {"testproj": self.base_entry(build=build)})
            code, out, _ = self.run_driver("testproj", *REASONS)
            self.assertEqual(code, 6, build)
            self.assertIn("build", out["error"])
        self.assertEqual(self.api.posts("/requests"), [])

    def test_manifest_unknown_channel_mode_and_key_rejected(self):
        for over, field in [
                ({"channels": ["prod", "ftp"]}, "channels"),
                ({"channels": ["service"]}, "service"),
                ({"preview_mode": "magic"}, "mode"),
                ({"surprise": True}, "surprise"),
                ({"manifest_version": 99}, "manifest_version")]:
            self.write_registry({"testproj": self.base_entry(**over)})
            code, out, _ = self.run_driver("testproj", *REASONS)
            self.assertEqual(code, 6, over)
            self.assertIn(field, out["error"])
        self.assertEqual(self.api.posts("/requests"), [])

    def test_root_directory_legacy_validated_not_staged_under(self):
        # root_directory was vercel staging shape; preview
        # staging is flat and the token lands at the root.
        # bad root_directory still rejected exit 6.
        src = Path(self.tmp.name) / "src"
        (src / "vercel.json").write_text("{}")
        self.write_registry({"testproj": self.base_entry(
            deploy_set=["index.html", "assets", "vercel.json"],
            root_directory="dist")})
        code, out, _ = self.run_driver("testproj", *REASONS, "--gate")
        self.assertEqual(code, 0, out)
        self.assertTrue((self.preview_target / "index.html").is_file())
        self.assertTrue((self.preview_target / ".deploy-token").is_file())
        self.assertFalse((self.preview_target / "dist").exists())
        self.assertFalse(self.marker.exists())
        for bad in ("a/b", "..", ""):
            self.write_registry({"testproj": self.base_entry(
                root_directory=bad)})
            code, out, _ = self.run_driver("testproj", *REASONS)
            self.assertEqual(code, 6, bad)
            self.assertIn("root_directory", out["error"])

    def test_forbidden_items_abort_before_deploy(self):
        self.write_registry({"testproj": self.base_entry(
            deploy_set=["assets"],
            forbidden_items=["index.html"])})
        code, out, _ = self.run_driver("testproj", *REASONS, "--gate")
        self.assertEqual(code, 5)
        self.assertIn("forbidden_items", out["error"])
        self.assertFalse(self.marker.exists())
        outcome = self.api.posts("/outcome")[0]
        self.assertEqual(outcome["status"], "failed")

    def test_build_argv_steps_run_in_source(self):
        build_marker = Path(self.tmp.name) / "built.marker"
        self.write_registry({"testproj": self.base_entry(build=[
            ["python3", "-c",
             f"open({str(build_marker)!r}, 'w').write('built')"]])})
        code, out, _ = self.run_driver("testproj", *REASONS, "--gate")
        self.assertEqual(code, 0, out)
        self.assertEqual(build_marker.read_text(), "built")
        self.assertTrue(self.deployed_preview())
        self.assertFalse(self.marker.exists())

    # --------------------------------------------------- service channel
    def service_entry(self):
        root = Path(self.tmp.name)
        src = root / "src"
        (src / "service").mkdir(exist_ok=True)
        (src / "service" / "app.py").write_text("# app\n")
        (src / "service" / "__pycache__").mkdir(exist_ok=True)
        (src / "service" / "__pycache__" / "x.pyc").write_text("x")
        (src / "budget.service").write_text(
            "[Unit]\nDescription=test\n[Service]\n"
            "ExecStart=/usr/bin/python3 app.py\n")
        (src / "README.md").write_text("readme\n")
        config = root / "config"
        config.mkdir(exist_ok=True)
        (config / "token").write_text("secret-budget-value\n")
        (config / "vercel-token").write_text("secret-vercel\n")
        return self.base_entry(
            label="budget", channels=["service"],
            preview_mode="manual",
            verify_urls=[f"http://127.0.0.1:{self.api.port}/ok"],
            service={
                "ssh_host": "ubuntu@example.invalid",
                "ssh_key": "/nonexistent/key",
                "remote_dir": "/home/ubuntu/deploy-budget",
                "mkdirs": ["data/ingest"],
                "sync_sets": [
                    {"src": "service/", "dst": "service/",
                     "delete": True,
                     "excludes": ["__pycache__/"]},
                    {"src": ["budget.service", "README.md"],
                     "dst": ""},
                    # absolute dst + sudo: canonical-statics
                    # surface outside remote_dir (dec 18 2026)
                    {"src": "service/",
                     "dst": "/srv/canonical-statics/testproj/assets",
                     "sudo": True, "delete": True,
                     "excludes": ["__pycache__/"]}],
                "env_files": [
                    {"local": str(config / "token"),
                     "env_var": "BUDGET_TOKEN", "required": True},
                    {"local": str(config / "vercel-token"),
                     "env_var": "VERCEL_TOKEN"},
                    {"local": str(config / "absent"),
                     "env_var": "INGEST_CI_SECRET"}],
                "unit_file": "budget.service",
                "caddy": {
                    "site": "api.example.click",
                    "handles": [
                        {"path": "/budget*",
                         "upstream": "127.0.0.1:8008",
                         "comment": "budget api"},
                        {"path": "/ingest*",
                         "upstream": "127.0.0.1:8008"}]},
                "health_urls":
                    [f"http://127.0.0.1:{self.api.port}/ok"],
                "health_checks": [
                    {"url":
                        f"http://127.0.0.1:{self.api.port}/missing",
                     "expect_status": 404},
                    {"url":
                        f"http://127.0.0.1:{self.api.port}/ok",
                     "auth": True,
                     "contains": ['"ok": true']}],
                "token_verify_base":
                    f"http://127.0.0.1:{self.api.port}/budget"})

    def run_service(self, target, *extra):
        target.mkdir(parents=True, exist_ok=True)
        (target / "Caddyfile").write_text(
            "api.example.click {\n"
            "\thandle {\n\t\treverse_proxy 127.0.0.1:8000\n"
            "\t}\n}\n")
        # ledger db on the box must survive redeploys
        (target / "data").mkdir(exist_ok=True)
        (target / "data" / "budget.db").write_text("ledger")
        self.api.token_file_serve = target / ".deploy-token"
        return self.run_driver(
            "testproj", *REASONS, "--channel", "service", *extra,
            env_extra={"DEPLOY_BUDGET_SERVICE_TARGET": str(target),
                       "DEPLOY_BUDGET_TOKEN_VERIFY_BASE": ""})

    def test_service_channel_local_mirror(self):
        self.write_registry({"testproj": self.service_entry()})
        target = Path(self.tmp.name) / "service-remote"
        code, out, stderr = self.run_service(target)
        self.assertEqual(code, 0, out)
        self.assertEqual(out["channel"], "service")
        self.assertTrue(out["token_verified"])
        self.assertTrue((target / "service" / "app.py").is_file())
        self.assertFalse(
            (target / "service" / "__pycache__").exists())
        self.assertTrue((target / "budget.service").is_file())
        self.assertTrue(
            (target / "srv" / "canonical-statics" / "testproj"
             / "assets" / "app.py").is_file())
        self.assertEqual(
            (target / "data" / "budget.db").read_text(), "ledger")
        self.assertTrue((target / "data" / "ingest").is_dir())
        env_text = (target / ".env").read_text()
        self.assertIn("BUDGET_TOKEN=secret-budget-value", env_text)
        self.assertIn("VERCEL_TOKEN=secret-vercel", env_text)
        self.assertNotIn("INGEST_CI_SECRET", env_text)
        self.assertEqual(
            oct((target / ".env").stat().st_mode)[-3:], "600")
        self.assertFalse(list(target.glob(".*-pending")))
        self.assertNotIn("secret-budget-value", stderr)
        self.assertNotIn("secret-budget-value", json.dumps(out))
        self.assertIn(f"token={out['deploy_token']}",
                      (target / ".deploy-token").read_text())
        self.assertTrue(out["deploy_token"].startswith("budget-"))
        caddy = (target / "Caddyfile").read_text()
        self.assertIn("handle /budget*", caddy)
        self.assertIn("handle /ingest*", caddy)
        self.assertLess(caddy.index("handle /budget*"),
                        caddy.index("reverse_proxy 127.0.0.1:8000"))
        req = self.api.posts("/requests")[0]
        self.assertEqual(req["channel"], "service")
        self.assertEqual(req["environment"], "production")
        outcome = self.api.posts("/outcome")[0]
        self.assertEqual(outcome["status"], "deployed")

    def test_service_bootstrap_old_api_rejects_channel(self):
        self.write_registry({"testproj": self.service_entry()})
        self.api.reject_service_once = True
        target = Path(self.tmp.name) / "service-bootstrap"
        code, out, _ = self.run_service(target)
        self.assertEqual(code, 0, out)
        self.assertTrue(out["bootstrap"])
        self.assertTrue(out["bootstrap_ledgered"])
        self.assertTrue(out["token_verified"])
        self.assertTrue(any("bootstrap" in w
                            for w in out["warnings"]))
        # two attempts total: the old api's rejection, then the
        # post-deploy retry that created the ledger request;
        # outcome recorded, pending entry removed, not left behind
        self.assertEqual(len(self.api.posts("/requests")), 2)
        self.assertEqual(self.api.posts("/requests")[0]["channel"],
                         "service")
        self.assertEqual(self.api.posts("/outcome")[0]["status"],
                         "deployed")
        self.assertFalse(self.pending.exists())

    def test_service_ledger_retry_after_dropped_request(self):
        # proven live dec 12 2026: api closed the first request
        # connection; deploy proceeds (shadow), ledger creation
        # is retried once after deploy, outcome recorded
        self.write_registry({"testproj": self.service_entry()})
        self.api.drop_first_request = True
        target = Path(self.tmp.name) / "service-flaky"
        code, out, _ = self.run_service(target)
        self.assertEqual(code, 0, out)
        self.assertTrue(out["token_verified"])
        self.assertTrue(out["ledger_retry_created"])
        self.assertTrue(out["outcome_recorded"])
        self.assertEqual(len(self.api.posts("/requests")), 2)
        self.assertEqual(self.api.posts("/outcome")[0]["status"],
                         "deployed")
        self.assertFalse(self.pending.exists())

    def test_remote_payload_config_survives_ssh_shell(self):
        # regression: raw json as an ssh argument is word-split
        # by the remote shell; config must travel base64
        import base64 as b64
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "deploy_driver", DRIVER)
        driver = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(driver)
        captured = {}

        class FakeProc:
            returncode = 0
            stdout = "remote payload ok\n"

        real_run = driver.subprocess.run

        def fake_run(cmd, **kw):
            captured["cmd"] = cmd
            captured["input"] = kw.get("input")
            return FakeProc()

        driver.subprocess.run = fake_run
        try:
            config = {"remote_dir": "/srv/x y",
                      "note": "spaces and {braces} \"quotes\""}
            ok, error = driver.run_remote_payload(
                config, spec={"ssh_host": "box.example"})
        finally:
            driver.subprocess.run = real_run
        self.assertTrue(ok, error)
        arg = captured["cmd"][-1]
        self.assertNotIn(" ", arg)
        self.assertEqual(
            json.loads(b64.b64decode(arg)), config)
        self.assertIn("b64decode", captured["input"])

    def test_rsync_world_readable_chmod_for_caddy_statics(self):
        # regression dec 20-21 2026: staged 700/660 modes under
        # /srv/preview/<label>/dist 404d caddy file_server
        # canonical roots (journal/essays/game/themes) while
        # preview-host (tacitus) served previews fine. preview
        # dist ingest must carry --chmod=a+rX; plain service
        # syncs must not (secrets-adjacent trees stay tight),
        # sudo caddy statics must.
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "deploy_driver", DRIVER)
        driver = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(driver)
        calls = []
        real_run = driver._run
        driver._run = lambda cmd, cwd: (
            calls.append(cmd), (True, "", "", None))[1]
        try:
            driver._rsync({"ssh_host": "box"}, ["stage/"],
                          "box:/srv/preview/x/dist/",
                          delete=True, world_readable=True)
            driver._rsync({"ssh_host": "box"}, ["app.py"],
                          "box:/srv/app/")
            driver._rsync({"ssh_host": "box"}, ["assets/"],
                          "box:/srv/canonical-statics/x/assets",
                          sudo=True)
        finally:
            driver._run = real_run
        self.assertIn("--chmod=a+rX", calls[0])
        self.assertNotIn("--chmod=a+rX", calls[1])
        self.assertIn("--chmod=a+rX", calls[2])
        self.assertIn("--rsync-path=sudo rsync", calls[2])

    def test_sync_pending_dedupes_by_deploy_token(self):
        # pending entry whose ledger request already landed
        # (lost response) syncs by token: outcome recorded,
        # no second request created
        self.write_registry({"testproj": self.service_entry()})
        target = Path(self.tmp.name) / "service-sync"
        code, out, _ = self.run_service(target)
        self.assertEqual(code, 0, out)
        token = out["deploy_token"]
        self.pending.write_text(json.dumps({
            "client_id": "x", "mode": "shadow",
            "payload": {"project": "testproj",
                        "channel": "service",
                        "deploy_token": token},
            "outcome": {"status": "deployed",
                        "outcome": "ready"}}) + "\n")
        before = len(self.api.posts("/requests"))
        code, out, _ = self.run_driver("sync-pending")
        self.assertEqual(code, 0, out)
        self.assertEqual(out["synced"], 1)
        self.assertEqual(out["remaining"], 0)
        self.assertEqual(len(self.api.posts("/requests")), before)
        self.assertFalse(self.pending.exists())

    def test_api_truncated_response_is_unreachable_not_crash(self):
        # proven live dec 12 2026: IncompleteRead on ledger
        # lookup escaped Api.call as a traceback. transport is
        # curl now (dec 14): truncation = partial transfer,
        # curl exit 18 with an http code present.
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "deploy_driver", DRIVER)
        driver = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(driver)
        transport = driver._api_transport()
        real = transport.subprocess.run
        calls = []

        def flaky(argv, **kwargs):
            calls.append(1)
            return subprocess.CompletedProcess(
                argv, 18, stdout=b'{"entries": [\n200',
                stderr=b"curl: (18) transfer closed")

        transport.subprocess.run = flaky
        try:
            api = driver.Api("http://127.0.0.1:1/budget",
                             "t", 1)
            with self.assertRaises(driver.ApiUnreachable):
                api.call("GET", "/ledger?project=x&limit=50")
            self.assertEqual(len(calls), 3)  # GET retries
            calls.clear()
            with self.assertRaises(driver.ApiUnreachable):
                api.call("POST", "/requests", {"project": "x"})
            self.assertEqual(len(calls), 1)  # POST never blind
        finally:
            transport.subprocess.run = real

    def test_service_dry_run_and_borrow_refused(self):
        self.write_registry({"testproj": self.service_entry()})
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--channel", "service",
            "--dry-run")
        self.assertEqual(code, 0)
        self.assertEqual(out["decision"], "approved")
        self.assertEqual(out["charge"], "unbudgeted")
        self.assertEqual(out["service_remote_dir"],
                         "/home/ubuntu/deploy-budget")
        code, out, _ = self.run_driver(
            "testproj", *REASONS, "--channel", "service",
            "--borrow-from", "donorproj", "--justification", "x",
            "--confirmed")
        self.assertEqual(code, 6)
        self.assertEqual(self.api.posts("/requests"), [])

    def test_real_registry_manifests_all_valid(self):
        # registry v2: every project/component validates for its
        # derived channels, no script keys, addressing resolves,
        # hub/daily sets extracted, deploy-budget service manifest
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "deploy_driver", DRIVER)
        driver = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(driver)
        registry = driver.load_registry(
            str(DRIVER.parent.parent / "registry.json"))
        self.assertGreaterEqual(len(registry), 29)
        self.assertIn("deploy-budget", registry)
        for slug, entry in registry.items():
            self.assertNotIn("deploy_script", entry, slug)
            self.assertTrue(entry["components"], slug)
            for comp in entry["components"]:
                for channel in driver.box_channels(entry, slug, comp) \
                        or [None]:
                    driver.validate_manifest(
                        slug, entry, channel=channel, comp=comp)
            # every project has a box path or is retired/library
            if not entry.get("retired"):
                chans = set()
                for comp in entry["components"]:
                    chans |= set(driver.box_channels(entry, slug, comp))
                kinds = {c.get("kind") for c in entry["components"]}
                # declared-only prod (no service spec yet) has no
                # box path; named, not invented
                declared_only = all(
                    set(c["environments"]) == {"prod"}
                    and not c["environments"]["prod"].get("service")
                    for c in entry["components"])
                self.assertTrue(chans or kinds <= {"library"}
                                or declared_only, slug)
        hub = driver.primary_component(
            registry["projects-hub"], "projects-hub")
        self.assertNotIn("hardchats", hub["deploy_set"])
        self.assertEqual(
            driver.canonical_host(
                registry["hardchats"], "hardchats",
                driver.primary_component(
                    registry["hardchats"], "hardchats")),
            "hardchats.casuconsulto.click")
        self.assertIn("cad-pems/assets", hub["deploy_set"])
        daily = driver.primary_component(registry["daily"], "daily")
        self.assertEqual(daily["forbidden_items"], ["index.html"])
        self.assertNotIn("index.html", daily["deploy_set"])
        for slug in ("trackist", "player", "docs"):
            comp = driver.primary_component(registry[slug], slug)
            prev = comp["environments"]["preview"]
            self.assertIn(prev["mode"],
                          ("service", "service-instance"), slug)
            self.assertIn("service", prev, slug)
        budget = registry["deploy-budget"]
        bcomp = driver.primary_component(budget, "deploy-budget")
        self.assertEqual(driver.box_channels(budget, "deploy-budget", bcomp),
                         ["service"])
        self.assertEqual(budget["label"], "budget")
        bsvc = bcomp["environments"]["prod"]["service"]
        self.assertEqual(bsvc["token_verify_base"],
                         "https://api.casuconsulto.click/budget")
        self.assertEqual(bsvc["remote_dir"],
                         "/home/ubuntu/deploy-budget")
        # addressing: former entry + component@environment resolve
        slug, entry, comp, env_name = driver.resolve_address(
            registry, "trackist-projects")
        self.assertEqual((slug, comp["name"]), ("trackist", "projects"))
        slug, entry, comp, env_name = driver.resolve_address(
            registry, "blog/shell@prod")
        self.assertEqual((slug, comp["name"], env_name),
                         ("blog", "shell", "prod"))

    # ------------------------------------------------------ bootstrap
    def test_new_project_dry_run_and_local_bootstrap(self):
        bootstrap = DRIVER.parent / "new-project.py"
        env = {**self.env}
        proc = subprocess.run(
            [sys.executable, str(bootstrap), "newthing", "--dry-run"],
            capture_output=True, text=True, env=env, timeout=60)
        out = json.loads(proc.stdout)
        self.assertEqual(proc.returncode, 0)
        self.assertEqual(out["preview_host"],
                         "newthing.preview.casuconsulto.click")
        registry = json.loads(Path(env["DEPLOY_BUDGET_REGISTRY"])
                              .read_text())
        self.assertNotIn("newthing", registry["projects"])
        root = Path(self.tmp.name) / "preview-root"
        env["DEPLOY_BUDGET_PREVIEW_TARGET_ROOT"] = str(root)
        proc = subprocess.run(
            [sys.executable, str(bootstrap), "newthing",
             "--source-dir", "~/workspace/taskitus/newthing"],
            capture_output=True, text=True, env=env, timeout=60)
        out = json.loads(proc.stdout)
        self.assertEqual(proc.returncode, 0, out)
        self.assertTrue((root / "newthing" / "dist").is_dir())
        registry = json.loads(Path(env["DEPLOY_BUDGET_REGISTRY"])
                              .read_text())
        entry = registry["projects"]["newthing"]
        comp = entry["components"][0]
        self.assertEqual(comp["name"], "newthing")
        self.assertEqual(comp["environments"]["preview"]["label"],
                         "newthing")
        self.assertEqual(comp["environments"]["preview"]["mode"],
                         "generic")
        self.assertEqual(comp["environments"]["prod"]["host"],
                         "newthing.casuconsulto.click")
        # --vercel-project is retired and refused
        proc = subprocess.run(
            [sys.executable, str(bootstrap), "otherthing",
             "--vercel-project", "otherthing", "--dry-run"],
            capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual(proc.returncode, 6)
        self.assertIn("retired", json.loads(proc.stdout)["error"])


class CaddySnippetUpdateTest(unittest.TestCase):
    def test_snippet_text_updates_in_place(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("deploy", DRIVER)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        old = ("# aohell prod origin\n"
               "aohell-prod.example {\n"
               "\treverse_proxy 127.0.0.1:8086\n}\n\n"
               "up.example {\n}\n")
        snippet = {"marker": "aohell-prod.example",
                   "anchor": "up.example {",
                   "position": "before",
                   "text": "# aohell prod origin\n"
                           "aohell-prod.example {\n"
                           "\treverse_proxy 127.0.0.1:8078\n}\n\n"}
        new, changed = mod.apply_caddy(old, {"snippets": [snippet]})
        self.assertTrue(changed)
        self.assertIn("127.0.0.1:8078", new)
        self.assertNotIn("8086", new)
        self.assertEqual(new.count("aohell-prod.example {"), 1)
        again, changed2 = mod.apply_caddy(new, {"snippets": [snippet]})
        self.assertFalse(changed2)
        self.assertEqual(again, new)


class CaddyHandleUpdateTest(unittest.TestCase):
    def _mod(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location("deploy", DRIVER)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        return mod

    def test_stale_handle_upstream_updates_in_place(self):
        # dec 19 2026 casu incident: handle inserted at :8023,
        # port moved to :8034, presence check kept the stale
        # upstream and the fix was manual.
        mod = self._mod()
        old = ("api.example {\n"
               "\t# casu server read-only /casu ec2 :8023\n"
               "\thandle /casu* {\n"
               "\t\treverse_proxy 127.0.0.1:8023\n"
               "\t}\n\n"
               "\thandle /other* {\n"
               "\t\treverse_proxy 127.0.0.1:9000\n"
               "\t}\n}\n")
        caddy = {"site": "api.example",
                 "handles": [{"path": "/casu*",
                              "upstream": "127.0.0.1:8034",
                              "comment": "casu server read-only "
                                         "/casu ec2 :8034"}]}
        new, changed = mod.apply_caddy(old, caddy)
        self.assertTrue(changed)
        self.assertIn("reverse_proxy 127.0.0.1:8034", new)
        self.assertNotIn("8023", new)
        self.assertIn("reverse_proxy 127.0.0.1:9000", new)
        self.assertEqual(new.count("handle /casu*"), 1)
        again, changed2 = mod.apply_caddy(new, caddy)
        self.assertFalse(changed2)
        self.assertEqual(again, new)

    def test_same_path_other_site_not_rewired(self):
        # dec 22 2026 markus: preview + canonical both handle
        # /api/respond with different upstreams; global search
        # rewired preview to prod and never inserted canonical.
        mod = self._mod()
        old = ("markus.preview.example {\n"
               "\thandle /api/respond {\n"
               "\t\treverse_proxy 127.0.0.1:8129\n"
               "\t}\n}\n"
               "markus.example {\n"
               "\trewrite * /ssr/markus{uri}\n"
               "\treverse_proxy https://api.example\n}\n")
        caddy = {"site": "markus.example",
                 "handles": [{"path": "/api/respond",
                              "upstream": "127.0.0.1:8130"}]}
        new, changed = mod.apply_caddy(old, caddy)
        self.assertTrue(changed)
        self.assertIn("reverse_proxy 127.0.0.1:8129", new)
        self.assertIn("reverse_proxy 127.0.0.1:8130", new)
        self.assertEqual(new.count("handle /api/respond"), 2)
        again, changed2 = mod.apply_caddy(new, caddy)
        self.assertFalse(changed2)
        self.assertEqual(again, new)

    def test_handle_without_reverse_proxy_refused(self):
        mod = self._mod()
        old = ("api.example {\n"
               "\thandle /casu* {\n"
               "\t\trespond \"hi\" 200\n"
               "\t}\n}\n")
        caddy = {"site": "api.example",
                 "handles": [{"path": "/casu*",
                              "upstream": "127.0.0.1:8034"}]}
        with self.assertRaises(ValueError):
            mod.apply_caddy(old, caddy)


class StaleSourceGuard(unittest.TestCase):
    """behind-upstream source refuses (corebump rollback race)."""

    def test_behind_upstream_named_current_passes(self):
        import importlib.util
        spec = importlib.util.spec_from_file_location(
            "deploy_mod", DRIVER)
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        env = dict(os.environ, GIT_AUTHOR_NAME="t",
                   GIT_AUTHOR_EMAIL="t@t", GIT_COMMITTER_NAME="t",
                   GIT_COMMITTER_EMAIL="t@t")

        def git(cwd, *argv):
            subprocess.run(["git", "-C", str(cwd), *argv],
                           check=True, capture_output=True,
                           text=True, env=env)

        with tempfile.TemporaryDirectory() as td:
            td = Path(td)
            origin, work, other = (td / "origin.git", td / "work",
                                   td / "other")
            subprocess.run(["git", "init", "--bare", "-b", "main",
                            str(origin)], check=True,
                           capture_output=True)
            subprocess.run(["git", "clone", str(origin),
                            str(work)], check=True,
                           capture_output=True)
            (work / "a").write_text("1")
            git(work, "add", ".")
            git(work, "commit", "-m", "one")
            git(work, "push", "origin", "main")
            self.assertIsNone(mod.stale_source_error(str(work)))
            subprocess.run(["git", "clone", str(origin),
                            str(other)], check=True,
                           capture_output=True)
            (other / "a").write_text("2")
            git(other, "add", ".")
            git(other, "commit", "-m", "two")
            git(other, "push", "origin", "main")
            err = mod.stale_source_error(str(work))
            self.assertIn("1 commit(s) behind", err)
            self.assertIn("--allow-stale", err)


if __name__ == "__main__":
    unittest.main()
