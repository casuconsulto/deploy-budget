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

    def test_unit_memory_caps_render_and_validate(self):
        unit = {"name": "lazy-python-host",
                "exec_start": ["/usr/bin/python3", "python_host.py"],
                "memory_max_mb": 100, "memory_high_mb": 90}
        text = driver.render_unit(unit)
        self.assertIn("MemoryMax=100M", text)
        self.assertIn("MemoryHigh=90M", text)
        entry = {"channels": ["service"],
                 "lazy": {"mode": "lazy-module", "cap_mb": 100},
                 "service": {
                     "ssh_host": "ubuntu@example",
                     "remote_dir": "/home/ubuntu/lazy-python-host",
                     "token_verify_base": "https://example/lazy-py",
                     "unit": unit}}
        driver.validate_manifest("lazy-python-host", entry)
        for bad in ({"memory_max_mb": 0}, {"memory_max_mb": "100"},
                    {"memory_max_mb": True},
                    {"memory_max_mb": 50, "memory_high_mb": 90}):
            broken = dict(entry)
            broken["service"] = dict(entry["service"])
            broken["service"]["unit"] = {**unit, **bad}
            with self.assertRaises(driver.UsageError, msg=str(bad)):
                driver.validate_manifest("lazy-python-host", broken)

    def test_unknown_mode_refused(self):
        with self.assertRaises(driver.UsageError):
            driver.validate_manifest(
                "x", {"lazy": {"mode": "resident-forever"}})


if __name__ == "__main__":
    unittest.main()
