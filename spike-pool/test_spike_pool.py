"""spike pool admission gate + state. run:
python3 -m unittest spike-pool/test_spike_pool.py (deploy-budget root)
or python3 spike-pool/test_spike_pool.py"""
import json
import os
import sys
import tempfile
import time
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import spike_pool as sp


def entry(cap, heavy, since=0):
    return {"cap_mb": cap, "heavy": heavy, "since": since}


class CanAdmitTest(unittest.TestCase):
    def test_heavy_alone_admits(self):
        ok, _ = sp.can_admit("renderer", 64, True, {}, {}, 0, now=100)
        self.assertTrue(ok)

    def test_second_heavy_queues(self):
        admitted = {"renderer": entry(64, True)}
        ok, reason = sp.can_admit("bgutil", 48, True, admitted, {}, 10,
                                  now=100)
        self.assertFalse(ok)
        self.assertIn("heavy", reason)

    def test_light_beside_heavy_if_pool_fits(self):
        admitted = {"renderer": entry(64, True)}
        ok, _ = sp.can_admit("casu-dl", 32, False, admitted, {}, 50,
                             now=100)
        self.assertTrue(ok)  # 50 pss + 32 cap <= 96

    def test_light_queues_when_pool_full(self):
        admitted = {"renderer": entry(64, True)}
        ok, _ = sp.can_admit("casu-dl", 32, False, admitted, {}, 70,
                             now=100)
        self.assertFalse(ok)  # 70 + 32 > 96

    def test_heavy_queues_behind_resident_lights_pss(self):
        admitted = {"tunes": entry(32, False), "kinesys": entry(40, False)}
        ok, _ = sp.can_admit("renderer", 64, True, admitted, {}, 40,
                             now=100)
        self.assertFalse(ok)  # 40 pss + 64 cap > 96

    def test_aged_heavy_blocks_light_that_would_starve_it(self):
        queue = {"renderer": entry(64, True, since=0)}
        ok, reason = sp.can_admit("casu-dl", 32, False, {}, queue, 10,
                                  now=1000)
        self.assertFalse(ok)  # 10+32+64 > 96 and heavy waited >60s
        self.assertIn("aged", reason)

    def test_young_heavy_does_not_block_light(self):
        queue = {"renderer": entry(64, True, since=990)}
        ok, _ = sp.can_admit("casu-dl", 32, False, {}, queue, 10,
                             now=1000)
        self.assertTrue(ok)


class StateTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.old = sp.STATE_DIR
        sp.STATE_DIR = self.tmp.name

    def tearDown(self):
        sp.STATE_DIR = self.old
        self.tmp.cleanup()

    def test_admit_then_release(self):
        entry = sp.admit("fixture", 64, True, timeout_s=5)
        self.assertIsNotNone(entry)
        self.assertIn("fixture", sp._entries("admitted"))
        self.assertEqual(sp._entries("queue"), {})
        sp.release("fixture")
        self.assertEqual(sp._entries("admitted"), {})

    def test_second_heavy_times_out_queued(self):
        sp.admit("heavy-a", 64, True, timeout_s=5)
        # same pid stands in for both wrappers; admission is by tenant
        got = sp.admit("heavy-b", 48, True, timeout_s=1)
        self.assertIsNone(got)
        self.assertEqual(sp._entries("queue"), {})  # ticket cleaned up

    def test_dead_pid_pruned(self):
        sp._dirs()
        dead = {"pid": 999999, "starttime": 1, "cap_mb": 64,
                "heavy": True, "since": time.time()}
        sp._write_json(os.path.join(sp.STATE_DIR, "admitted",
                                    "ghost.json"), dead)
        sp._prune()
        self.assertEqual(sp._entries("admitted"), {})

    def test_status_shape(self):
        sp.admit("fixture", 32, False, timeout_s=5)
        st = sp.status({"tenants": []})
        self.assertEqual(st["pool_mb"], 96)
        self.assertIn("fixture", st["admitted"])


class UnitsTest(unittest.TestCase):
    def test_generated_units_match_tenants(self):
        here = Path(__file__).resolve().parent
        config = json.loads((here / "tenants.json").read_text())
        for tenant in config["tenants"]:
            name = tenant["name"]
            sock = (here / "units" / f"{name}.socket").read_text()
            self.assertIn(f"ListenStream=127.0.0.1:{tenant['public_port']}",
                          sock)
            drop = (here / "units" / f"{name}.service.d"
                    / "20-spike-pool.conf").read_text()
            self.assertIn(f"MemoryMax={tenant['cap_mb']}M", drop)
            self.assertIn("Slice=spike-pool.slice", drop)
            self.assertIn(f"admit {name} --cap-mb {tenant['cap_mb']}", drop)
            if tenant["heavy"]:
                self.assertIn("--heavy", drop)
        slice_unit = (here / "units" / "spike-pool.slice").read_text()
        self.assertIn(f"MemoryMax={config['pool_mb']}M", slice_unit)


if __name__ == "__main__":
    unittest.main()
