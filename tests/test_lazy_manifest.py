"""lazy classification (kb/laziness S/L/K/A) manifest schema."""
import json
import unittest
from pathlib import Path

from driver import deploy as driver

ROOT = Path(__file__).resolve().parents[1]


class LazyManifestTest(unittest.TestCase):
    def test_registry_service_entries_all_classified(self):
        registry = json.loads((ROOT / "registry.json").read_text())
        service = {n: p for n, p in registry["projects"].items()
                   if p.get("service")}
        self.assertTrue(service)
        for name, entry in service.items():
            driver.validate_manifest(name, entry)
            self.assertIn(entry["lazy"]["mode"], driver.LAZY_MODES,
                          name)
            if entry["lazy"]["mode"] == "always-on":
                self.assertTrue(entry["lazy"].get("reason"), name)

    def test_always_on_without_reason_refused(self):
        with self.assertRaises(driver.UsageError):
            driver.validate_manifest(
                "x", {"lazy": {"mode": "always-on"}})

    def test_unknown_mode_refused(self):
        with self.assertRaises(driver.UsageError):
            driver.validate_manifest(
                "x", {"lazy": {"mode": "resident-forever"}})


if __name__ == "__main__":
    unittest.main()
