#!/usr/bin/env python3
"""acting-tier enforcement in the driver (oz dec 14 2026):
--as agent:<name> preview needs a live preview-deploy grant for
the slug; prod/service/ingest refuse non-operators always;
default tacitus path unchanged. dry-run is the grant probe (an
allowed dry-run audit-logs nothing; refusals always audit-log).

run: python3 -m unittest tests.test_driver_authority -v
"""
import datetime
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DRIVER = ROOT / "driver" / "deploy.py"
INGEST = ROOT / "driver" / "ingest.py"
TOOLS = Path(os.environ.get(
    "AGENT_ONBOARDING_TOOLS",
    "~/workspace/agent-onboarding/tools")).expanduser()
REASONS = ["--what", "enforcement test", "--why-prod", "preview only",
           "--verified", "unit tests"]
AGENT = "agent:enforcement-test"


@unittest.skipUnless((TOOLS / "authority_lib.py").is_file(),
                     "agent-onboarding tools not present")
class TestDriverAuthority(unittest.TestCase):
    def setUp(self):
        sys.path.insert(0, str(TOOLS))
        import authority_lib as al
        self.al = al
        self.caps = al.load_authority()
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        src = root / "src"; src.mkdir()
        (src / "index.html").write_text("<p>hi</p>")
        self.registry = root / "registry.json"
        self.registry.write_text(json.dumps({
            "_meta": {"schema": "casu.registry", "version": 2},
            "projects": {"testproj": {
                "source_dir": str(src),
                "components": [{
                    "name": "testproj", "kind": "frontend",
                    "source_dir": str(src),
                    "deploy_set": ["index.html"],
                    "environments": {
                        "prod": {"host": "testproj.casuconsulto.click",
                                 "tenancy": "resident",
                                 "placement": {"pool": "shared-services",
                                               "host": "ec2"}},
                        "preview": {
                            "host": "testproj.preview.casuconsulto.click",
                            "tenancy": "on-demand", "mode": "generic",
                            "label": "testproj",
                            "deploy_set": ["index.html"],
                            "placement": {"pool": "shared-services",
                                          "host": "ec2",
                                          "dir": "/srv/preview/testproj"}},
                    }}]}}}))
        self.glog = root / "grants.log"
        self.alog = root / "audit.log"
        self.env = {**os.environ,
                    "DEPLOY_BUDGET_REGISTRY": str(self.registry),
                    "DEPLOY_BUDGET_PENDING_FILE": str(root / "pending.jsonl"),
                    "AGENT_ONBOARDING_TOOLS": str(TOOLS),
                    "AGENT_ONBOARDING_GRANTS_LOG": str(self.glog),
                    "AGENT_ONBOARDING_AUDIT_LOG": str(self.alog)}
        self.env.pop("DEPLOY_BUDGET_AS", None)
        self.env.pop("DEPLOY_BUDGET_REQUESTER", None)

    def tearDown(self):
        self.tmp.cleanup()

    def run_tool(self, tool, *args):
        proc = subprocess.run([sys.executable, str(tool), *args],
                              capture_output=True, text=True,
                              env=self.env, timeout=60)
        return proc.returncode, json.loads(proc.stdout), proc.stderr

    def deploy(self, *extra):
        return self.run_tool(DRIVER, "testproj", *REASONS, *extra)

    def audit(self):
        return self.al.audit_list(self.alog)

    def issue(self, cap="preview-deploy", scope="testproj", by="tacitus",
              hours=2, now=None):
        return self.al.issue_grant(self.glog, self.caps, AGENT, cap,
                                   scope, by, "none: test", "test",
                                   hours, now=now)

    def test_agent_preview_no_grant_refused_exit8_audit(self):
        self.glog.write_text("")
        code, out, _ = self.deploy("--channel", "preview", "--dry-run",
                                   "--as", AGENT)
        self.assertEqual(code, 8)
        self.assertFalse(out["authority"]["allowed"])
        self.assertEqual(out["requester"], AGENT)
        ev = self.audit()
        self.assertEqual(len(ev), 1)
        self.assertEqual(ev[0]["result"], "refused")
        self.assertEqual(ev[0]["capability"], "preview-deploy")

    def test_agent_preview_valid_grant_dry_run_ok_no_audit(self):
        ev = self.issue()
        code, out, _ = self.deploy("--channel", "preview", "--dry-run",
                                   "--as", AGENT)
        self.assertEqual(code, 0, out)
        self.assertTrue(out["authority"]["allowed"])
        self.assertEqual(out["authority"]["grant_id"], ev["grant_id"])
        self.assertEqual(self.audit(), [])  # dry-run deploys nothing

    def test_agent_preview_expired_and_revoked_refused(self):
        past = datetime.datetime.now(datetime.timezone.utc) \
            - datetime.timedelta(hours=3)
        self.issue(hours=1, now=past)
        code, out, _ = self.deploy("--channel", "preview", "--dry-run",
                                   "--as", AGENT)
        self.assertEqual(code, 8)
        self.assertIn("expired", out["authority"]["reason"])
        ev = self.issue()
        self.al.revoke_grant(self.glog, ev["grant_id"], "tacitus")
        code, out, _ = self.deploy("--channel", "preview", "--dry-run",
                                   "--as", AGENT)
        self.assertEqual(code, 8)
        self.assertEqual([e["result"] for e in self.audit()],
                         ["refused", "refused"])

    def test_agent_preview_out_of_scope_refused(self):
        self.issue(scope="otherproj")
        code, out, _ = self.deploy("--channel", "preview", "--dry-run",
                                   "--as", AGENT)
        self.assertEqual(code, 8)
        self.assertIn("out of scope", out["authority"]["reason"])

    def test_agent_prod_refused_even_with_oz_grant(self):
        self.issue(cap="prod-deploy", by="oz", hours=4)
        code, out, _ = self.deploy("--channel", "prod", "--dry-run",
                                   "--as", AGENT)
        self.assertEqual(code, 8)
        self.assertIn("oz-approved", out["authority"]["reason"])
        self.assertEqual(self.audit()[-1]["capability"], "prod-deploy")

    def test_missing_grants_log_fails_closed(self):
        code, out, _ = self.deploy("--channel", "preview", "--dry-run",
                                   "--as", AGENT)
        self.assertEqual(code, 8)
        self.assertIn("failing closed", out["authority"]["reason"])

    def test_default_tacitus_unchanged_no_authority_keys(self):
        code, out, _ = self.deploy("--channel", "preview", "--dry-run")
        self.assertEqual(code, 0, out)
        self.assertNotIn("as", out)
        self.assertNotIn("authority", out)
        self.assertEqual(out["requester"], "tacitus")
        self.assertEqual(self.audit(), [])

    def test_ingest_mutating_refuses_agent(self):
        code, out, _ = self.run_tool(INGEST, "activate", "testproj",
                                     "bundle123", "--as", AGENT)
        self.assertEqual(code, 8)
        self.assertIn("authority refused", out["error"])
        ev = self.audit()
        self.assertEqual(ev[-1]["action"], "ingest-activate")
        self.assertEqual(ev[-1]["result"], "refused")


if __name__ == "__main__":
    unittest.main()
