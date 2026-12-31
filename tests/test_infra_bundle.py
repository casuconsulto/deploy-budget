"""infra prod bundle completeness: every local module the prod entry
imports must land beside it in the remote dir.

regression: slice 2 put scripts/oidc_client.py in the dist sync set
(dst dist/preview-dist) while preview-server.py syncs to remote root,
so prod crash-looped ModuleNotFoundError from 2026-12-31 01:46 cst.
preview/dev were fine via server_files.

run: python3 -m unittest tests.test_infra_bundle
"""
import ast
import json
import sys
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CASU = Path.home() / "workspace" / "casu"


def _local_imports(entry):
    tree = ast.parse(entry.read_text())
    names = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names.update(a.name.split(".")[0] for a in node.names)
        elif isinstance(node, ast.ImportFrom) and node.module:
            names.add(node.module.split(".")[0])
    return {n for n in names if n not in sys.stdlib_module_names
            and (entry.parent / f"{n}.py").exists()}


def _remote_layout(service):
    layout = {}
    for sync in service.get("sync_sets") or []:
        dst = (sync.get("dst") or "").strip("/")
        for src in sync.get("src") or []:
            if src.endswith("/"):
                continue
            name = Path(src).name
            layout[f"{dst}/{name}" if dst else name] = src
    return layout


class InfraBundle(unittest.TestCase):
    def setUp(self):
        registry = json.loads((ROOT / "registry.json").read_text())
        self.infra = registry["projects"]["infra"]

    def test_prod_imports_land_beside_entry(self):
        layout = _remote_layout(self.infra["service"])
        self.assertIn("preview-server.py", layout)
        entry = CASU / layout["preview-server.py"]
        for mod in _local_imports(entry):
            self.assertIn(
                f"{mod}.py", layout,
                f"{mod}.py imported by preview-server.py but prod "
                f"bundle places it at "
                f"{[k for k in layout if k.endswith(mod + '.py')]} "
                f"instead of beside the entry (remote root)")

    def test_preview_dev_server_files_cover_imports(self):
        for channel in ("preview_service", "dev_service"):
            spec = self.infra[channel]
            shipped = {Path(p).name for p in
                       [spec["server_file"],
                        *(spec.get("server_files") or [])]}
            entry = CASU / spec["server_file"]
            for mod in _local_imports(entry):
                self.assertIn(f"{mod}.py", shipped, (channel, mod))


if __name__ == "__main__":
    unittest.main()
