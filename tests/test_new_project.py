"""one property, channels inherent (oz 2027-01-01): new-project
births dev+preview+prod on the single property; existing entry
missing a channel gets backfilled, never a twin property."""
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent


def run_new_project(label, registry, root, *extra):
    env = {**os.environ, "DEPLOY_BUDGET_PREVIEW_TARGET_ROOT": str(root)}
    proc = subprocess.run(
        [sys.executable, str(ROOT / "driver/new-project.py"), label,
         "--registry", str(registry), *extra],
        capture_output=True, text=True, env=env, timeout=60)
    assert proc.returncode == 0, proc.stderr
    return json.loads(proc.stdout)


class NewProjectChannels(unittest.TestCase):
    def test_born_with_all_channels(self):
        with tempfile.TemporaryDirectory() as td:
            reg, root = Path(td) / "registry.json", Path(td) / "box"
            out = run_new_project("widget", reg, root)
            self.assertEqual(out["channels"], ["dev", "preview", "prod"])
            entry = json.loads(reg.read_text())["projects"]["widget"]
            envs = entry["components"][0]["environments"]
            self.assertEqual(set(envs), {"dev", "preview", "prod"})
            self.assertEqual(envs["dev"]["host"],
                             "widget.dev.casuconsulto.click")
            self.assertTrue((root / "dev/widget/dist").is_dir())
            self.assertTrue((root / "preview/widget/dist").is_dir())

    def test_existing_entry_backfills_missing_dev(self):
        with tempfile.TemporaryDirectory() as td:
            reg, root = Path(td) / "registry.json", Path(td) / "box"
            reg.write_text(json.dumps({"projects": {"widget": {
                "label": "widget",
                "components": [{"name": "widget", "environments": {
                    "preview": {"host": "widget.preview.x"},
                    "prod": {"host": "widget.x"}}}]}}}))
            out = run_new_project("widget", reg, root)
            self.assertIn("backfilled channels ['dev']",
                          " ".join(out["steps"]))
            envs = json.loads(reg.read_text())["projects"]["widget"][
                "components"][0]["environments"]
            self.assertEqual(set(envs), {"dev", "preview", "prod"})


if __name__ == "__main__":
    unittest.main()


class ProdRecordOnboarding(unittest.TestCase):
    """oz 2027-01-01: per-property prod record at onboarding,
    placeholder until promotion; non-web no record; conflict
    named, aborts before registry write."""

    def _stub(self, td, code=0):
        log = Path(td) / "dns-calls.log"
        stub = Path(td) / "dns-stub.sh"
        stub.write_text(f"#!/bin/sh\necho \"$@\" >> {log}\n"
                        f"echo stub-output\nexit {code}\n")
        stub.chmod(0o755)
        return stub, log

    def test_web_ensures_prod_record_and_placeholder(self):
        with tempfile.TemporaryDirectory() as td:
            reg, root = Path(td) / "registry.json", Path(td) / "box"
            stub, log = self._stub(td)
            env = {**os.environ,
                   "DEPLOY_BUDGET_PREVIEW_TARGET_ROOT": str(root),
                   "DEPLOY_BUDGET_DNS_CMD": str(stub)}
            proc = subprocess.run(
                [sys.executable, str(ROOT / "driver/new-project.py"),
                 "widget", "--registry", str(reg)],
                capture_output=True, text=True, env=env, timeout=60)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertEqual(out["dns"]["action"], "ensured")
            self.assertIn("widget.casuconsulto.click 54.204.96.124",
                          log.read_text())
            prod = json.loads(reg.read_text())["projects"]["widget"][
                "components"][0]["environments"]["prod"]
            self.assertEqual(prod["host"],
                             "widget.casuconsulto.click")
            self.assertTrue(prod["placeholder"])
            self.assertTrue((root / "prod/widget/dist").is_dir())

    def test_non_web_no_record(self):
        with tempfile.TemporaryDirectory() as td:
            reg, root = Path(td) / "registry.json", Path(td) / "box"
            stub, log = self._stub(td)
            env = {**os.environ,
                   "DEPLOY_BUDGET_PREVIEW_TARGET_ROOT": str(root),
                   "DEPLOY_BUDGET_DNS_CMD": str(stub)}
            proc = subprocess.run(
                [sys.executable, str(ROOT / "driver/new-project.py"),
                 "toolie", "--kind", "cli", "--registry", str(reg)],
                capture_output=True, text=True, env=env, timeout=60)
            self.assertEqual(proc.returncode, 0, proc.stderr)
            out = json.loads(proc.stdout)
            self.assertEqual(out["dns"]["action"], "none")
            self.assertIsNone(out["prod_record"])
            self.assertFalse(log.exists())
            prod = json.loads(reg.read_text())["projects"]["toolie"][
                "components"][0]["environments"]["prod"]
            self.assertIsNone(prod["host"])

    def test_dns_conflict_aborts_before_registry(self):
        with tempfile.TemporaryDirectory() as td:
            reg, root = Path(td) / "registry.json", Path(td) / "box"
            stub, _ = self._stub(td, code=3)
            env = {**os.environ,
                   "DEPLOY_BUDGET_PREVIEW_TARGET_ROOT": str(root),
                   "DEPLOY_BUDGET_DNS_CMD": str(stub)}
            proc = subprocess.run(
                [sys.executable, str(ROOT / "driver/new-project.py"),
                 "widget", "--registry", str(reg)],
                capture_output=True, text=True, env=env, timeout=60)
            self.assertEqual(proc.returncode, 7)
            out = json.loads(proc.stdout)
            self.assertFalse(out["ok"])
            self.assertEqual(out["dns"]["action"], "conflict")
            self.assertFalse(reg.exists())
