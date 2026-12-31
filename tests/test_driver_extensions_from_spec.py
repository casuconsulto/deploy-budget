"""generated from tests/spec/driver-service-extensions.ptest
source sha256: a1acfe868d652516beacea4dd377f5a017b8ebd5f0bc63c3cb9693b2510dcf7d
translated by tacitus, dec 13, 2026. do not edit — amend the case
in the .ptest source and retranslate.

local-mirror service deploys only: DEPLOY_BUDGET_SERVICE_TARGET
points at a temp dir, no ssh/systemctl/crontab touched.
run: python3 -m unittest discover -s tests
"""

import contextlib
import importlib.util
import io
import os
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
spec = importlib.util.spec_from_file_location(
    "driver_deploy", ROOT / "driver" / "deploy.py")
deploy = importlib.util.module_from_spec(spec)
spec.loader.exec_module(deploy)


class DriverExtensionsFromSpecTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.src = root / "src"
        self.src.mkdir()
        (self.src / "app.py").write_text("# app\n")
        self.target = root / "remote"
        self.target.mkdir()
        (self.target / "Caddyfile").write_text(
            "api.example.click {\n}\n")
        self._old_env = os.environ.get("DEPLOY_BUDGET_SERVICE_TARGET")
        os.environ["DEPLOY_BUDGET_SERVICE_TARGET"] = str(self.target)

    def tearDown(self):
        if self._old_env is None:
            os.environ.pop("DEPLOY_BUDGET_SERVICE_TARGET", None)
        else:
            os.environ["DEPLOY_BUDGET_SERVICE_TARGET"] = self._old_env
        self.tmp.cleanup()

    def entry(self, **service_over):
        service = {
            "ssh_host": "ubuntu@example.invalid",
            "remote_dir": "/home/ubuntu/tasks",
            "sync_sets": [{"src": ["app.py"], "dst": ""}],
            "token_verify_base": "https://api.example.click/tasks",
        }
        service.update(service_over)
        return {"label": "tasks", "source_dir": str(self.src),
                "components": [{
                    "name": "tasks", "kind": "service",
                    "source_dir": str(self.src),
                    "environments": {"prod": {
                        "host": "tasks.example", "tenancy": "resident",
                        "placement": {"pool": "dedicated", "host": "ec2"},
                        "service": service}}}]}

    def run_deploy(self, entry):
        deploy.validate_manifest("tasks", entry, channel="service")
        out = io.StringIO()
        with contextlib.redirect_stdout(out), \
                contextlib.redirect_stderr(out):
            ok, _base, _x, error = deploy.run_service_deploy(
                "tasks", entry, [], {"text": "token=tasks-test\n"})
        return ok, error, out.getvalue()

    def source_env(self, text):
        path = Path(self.tmp.name) / "bidipoqo.env"
        path.write_text(text)
        return str(path)

    def test_env_from_remote_copies_and_renames(self):
        """case: env_from_remote copies and renames vars [contract]"""
        src = self.source_env(
            "BIDIPOQO_UI_PASSCODE_HASH=hashvalue123\nOTHER=x\n")
        ok, error, out = self.run_deploy(self.entry(env_from_remote=[{
            "remote_env_file": src,
            "vars": {"TASKS_UI_PASSCODE_HASH":
                     "BIDIPOQO_UI_PASSCODE_HASH"},
            "required": ["TASKS_UI_PASSCODE_HASH"]}]))
        self.assertTrue(ok, error)
        env_text = (self.target / ".env").read_text()
        self.assertIn("TASKS_UI_PASSCODE_HASH=hashvalue123", env_text)
        self.assertNotIn("hashvalue123", out)

    def test_required_remote_var_missing_fails(self):
        """case: required remote var missing fails the deploy [contract]"""
        src = self.source_env("OTHER=x\n")
        ok, error, _out = self.run_deploy(self.entry(env_from_remote=[{
            "remote_env_file": src,
            "vars": {"TASKS_UI_PASSCODE_HASH":
                     "BIDIPOQO_UI_PASSCODE_HASH"},
            "required": ["TASKS_UI_PASSCODE_HASH"]}]))
        self.assertFalse(ok)
        self.assertIn("TASKS_UI_PASSCODE_HASH", error or "")
        self.assertFalse((self.target / ".env").exists())

    def test_env_files_and_env_from_remote_merge(self):
        """case: env_files and env_from_remote merge [contract]"""
        token_file = Path(self.tmp.name) / "read-token"
        token_file.write_text("readvalue\n")
        src = self.source_env("BIDIPOQO_UI_SECRET=secretvalue\n")
        ok, error, _out = self.run_deploy(self.entry(
            env_files=[{"local": str(token_file),
                        "env_var": "TASKS_READ_TOKEN",
                        "required": True}],
            env_from_remote=[{
                "remote_env_file": src,
                "vars": {"TASKS_UI_SECRET": "BIDIPOQO_UI_SECRET"}}]))
        self.assertTrue(ok, error)
        env_text = (self.target / ".env").read_text()
        self.assertIn("TASKS_READ_TOKEN=readvalue", env_text)
        self.assertIn("TASKS_UI_SECRET=secretvalue", env_text)
        self.assertEqual(
            oct((self.target / ".env").stat().st_mode)[-3:], "600")

    def test_remote_steps_run_in_remote_dir(self):
        """case: remote_steps run in remote_dir after sync [contract]"""
        ok, error, _out = self.run_deploy(self.entry(remote_steps=[
            [sys.executable, "-c",
             "open('step-marker.txt','w').write('ran')"]]))
        self.assertTrue(ok, error)
        self.assertEqual(
            (self.target / "step-marker.txt").read_text(), "ran")

    def test_remote_steps_shell_string_refused(self):
        """case: remote_steps are argv, never shell strings [contract]"""
        with self.assertRaises(deploy.UsageError):
            deploy.validate_manifest(
                "tasks",
                self.entry(remote_steps="python3 -m venv venv"),
                channel="service")

    def test_cron_idempotent_replace(self):
        """case: cron lines install idempotently [contract]"""
        cron_file = self.target / "crontab"
        cron_file.write_text(
            "0 3 * * * /usr/bin/unrelated\n"
            "0 2 * * * /home/ubuntu/tasks/venv/bin/python "
            "/home/ubuntu/tasks/export_tasks.py >> log 2>&1\n")
        entry = self.entry(cron=[{
            "marker": "driver-cron:tasks-export",
            "match": "export_tasks.py",
            "line": "0 2 * * * /home/ubuntu/tasks/venv/bin/python "
                    "/home/ubuntu/tasks/export_tasks.py "
                    ">> /home/ubuntu/tasks/exports/cron.log 2>&1"}])
        for _ in range(2):
            ok, error, _out = self.run_deploy(entry)
            self.assertTrue(ok, error)
        lines = cron_file.read_text().splitlines()
        marked = [l for l in lines
                  if "driver-cron:tasks-export" in l]
        self.assertEqual(len(marked), 1, lines)
        self.assertEqual(
            len([l for l in lines if "export_tasks.py" in l]), 1)
        self.assertIn("0 3 * * * /usr/bin/unrelated", lines)

    def test_new_fields_validate_strictly(self):
        """case: new fields validate strictly [contract]"""
        with self.assertRaises(deploy.UsageError):
            deploy.validate_manifest(
                "tasks",
                self.entry(env_from_remote=[{
                    "remote_env_file": "/x/.env",
                    "vars": {"A": "B"}, "bogus": 1}]),
                channel="service")
        with self.assertRaises(deploy.UsageError):
            deploy.validate_manifest(
                "tasks",
                self.entry(cron=[{"marker": "m"}]),
                channel="service")


if __name__ == "__main__":
    unittest.main()
