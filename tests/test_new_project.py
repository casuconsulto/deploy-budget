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
