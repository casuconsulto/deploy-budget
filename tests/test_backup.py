"""durable backup tests — dual destination (s3 + r2 shape),
incremental object sync, ledger snapshot consistency, restore
verification, stale-status flagging. mock s3 in memory; the r2
destination is the same client with a different endpoint, so
mock coverage is r2 coverage until oz supplies credentials.

run: python3 -m unittest discover -s tests -v
"""

import hashlib
import json
import os
import sqlite3
import sys
import tempfile
import unittest
from datetime import timedelta

ROOT = os.path.join(os.path.dirname(__file__), "..")
sys.path.insert(0, os.path.join(ROOT, "service"))
import app  # noqa: E402
import backup  # noqa: E402


class MockS3:
    """In-memory destination with the S3Client interface."""

    def __init__(self, bucket="mock-bucket", fail=False):
        self.bucket = bucket
        self.store = {}
        self.meta = {}
        self.fail = fail
        self.puts = []

    def put(self, key, body, content_type="application/octet-stream",
            sha256=None):
        if self.fail:
            raise backup.S3Error("mock destination down", status=503)
        self.store[key] = body
        self.meta[key] = sha256
        self.puts.append(key)
        return 200

    def head(self, key):
        if key not in self.store:
            return None
        headers = {"content-length": str(len(self.store[key]))}
        if self.meta.get(key):
            headers["x-amz-meta-sha256"] = self.meta[key]
        return headers

    def get(self, key):
        if key not in self.store:
            raise backup.S3Error("no such key", status=404)
        return self.store[key]

    def list_keys(self, prefix):
        return {k: len(v) for k, v in self.store.items()
                if k.startswith(prefix)}


class BackupCase(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.mkdtemp(prefix="backup-test-")
        self.db = os.path.join(self.tmp, "data", "budget.db")
        os.makedirs(os.path.dirname(self.db))
        os.environ["BUDGET_DB"] = self.db
        os.environ["INGEST_ROOT"] = os.path.join(
            self.tmp, "data", "ingest")
        conn = app.connect(self.db)
        app.create_request(conn, {
            "project": "rng", "channel": "preview",
            "requester": "test",
            "reason_what": "w", "reason_why_prod": "p",
            "reason_verified": "v"})
        app.flip_switch(conn, "rng", {
            "mode": "preview", "reason": "test flip",
            "updated_by": "test"})
        conn.close()
        # one content-addressed object + pointer, ingest-shaped
        self.obj_data = b"<html>hello bundle</html>"
        self.obj_sha = hashlib.sha256(self.obj_data).hexdigest()
        obj_dir = os.path.join(self.tmp, "data", "ingest",
                               "objects", self.obj_sha[:2])
        os.makedirs(obj_dir)
        with open(os.path.join(obj_dir, self.obj_sha), "wb") as fh:
            fh.write(self.obj_data)
        ptr_dir = os.path.join(self.tmp, "data", "ingest",
                               "pointers")
        os.makedirs(ptr_dir, exist_ok=True)
        with open(os.path.join(ptr_dir, "rng.json"), "w") as fh:
            json.dump({"active": "bundle-1", "previous": None}, fh)
        self.ingest_root = os.path.join(self.tmp, "data", "ingest")

    def run_backup(self, dests):
        return backup.run_backup(self.db, self.ingest_root, dests,
                                 config_files={})


class TestBackupRestore(BackupCase):
    def test_dual_destination_and_restore(self):
        s3, r2 = MockS3("s3-bucket"), MockS3("r2-bucket")
        result = self.run_backup({"s3": s3, "r2": r2})
        self.assertTrue(result["ok"])
        self.assertTrue(result["destinations"]["s3"]["ok"])
        self.assertTrue(result["destinations"]["r2"]["ok"])
        manifest = result["destinations"]["s3"]["manifest"]
        self.assertEqual(manifest["objects_uploaded"], 1)
        self.assertEqual(manifest["counts"]["ledger"], 2)
        self.assertEqual(manifest["pointers"]["rng"]["active"],
                         "bundle-1")
        self.assertEqual(manifest["switches"][0]["mode"],
                         "preview")
        # same layout both destinations
        self.assertEqual(sorted(s3.store), sorted(r2.store))
        # restore from r2 alone (either sufficient)
        target = os.path.join(self.tmp, "restored")
        evidence = backup.restore_from(r2, target)
        self.assertEqual(evidence["objects_restored"], 1)
        conn = sqlite3.connect(os.path.join(
            target, "data", "budget.db"))
        self.assertEqual(conn.execute(
            "SELECT COUNT(*) FROM ledger").fetchone()[0], 2)
        self.assertEqual(conn.execute(
            "SELECT mode FROM env_switches WHERE slug='rng'"
        ).fetchone()[0], "preview")
        conn.close()
        obj = os.path.join(target, "data", "ingest", "objects",
                           self.obj_sha[:2], self.obj_sha)
        with open(obj, "rb") as fh:
            self.assertEqual(fh.read(), self.obj_data)
        with open(os.path.join(target, "data", "ingest",
                               "pointers", "rng.json")) as fh:
            self.assertEqual(json.load(fh)["active"], "bundle-1")

    def test_incremental_second_run_skips_objects(self):
        s3 = MockS3()
        self.run_backup({"s3": s3})
        result = self.run_backup({"s3": s3})
        manifest = result["destinations"]["s3"]["manifest"]
        self.assertEqual(manifest["objects_uploaded"], 0)
        self.assertEqual(manifest["objects_skipped"], 1)

    def test_one_destination_down_other_succeeds(self):
        result = self.run_backup(
            {"s3": MockS3(), "r2": MockS3(fail=True)})
        self.assertTrue(result["ok"])
        self.assertFalse(result["destinations"]["r2"]["ok"])
        self.assertIn("mock destination down",
                      result["destinations"]["r2"]["error"])

    def test_no_destination_configured(self):
        result = self.run_backup({})
        self.assertFalse(result["ok"])
        self.assertIn("no backup destination", result["error"])

    def test_restore_rejects_corrupt_object(self):
        s3 = MockS3()
        self.run_backup({"s3": s3})
        key = [k for k in s3.store if "/objects/" in k][0]
        s3.store[key] = b"tampered"
        with self.assertRaises(backup.S3Error):
            backup.restore_from(
                s3, os.path.join(self.tmp, "bad-restore"))

    def test_corrupt_local_object_refused(self):
        obj = os.path.join(self.ingest_root, "objects",
                           self.obj_sha[:2], self.obj_sha)
        with open(obj, "wb") as fh:
            fh.write(b"not the hashed content")
        result = self.run_backup({"s3": MockS3()})
        self.assertFalse(result["ok"])
        self.assertIn("corrupt",
                      result["destinations"]["s3"]["error"])


class TestStatusAndEnv(BackupCase):
    def test_status_stale_flag(self):
        at = backup.now_utc()
        stored = backup.merge_status(None, {
            "at": backup.iso(at),
            "destinations": {"s3": {"ok": True,
                                    "bucket": "b"}}})
        fresh = backup.backup_status(stored, at)
        self.assertFalse(fresh["stale"])
        self.assertFalse(fresh["destinations"]["s3"]["stale"])
        later = at + timedelta(hours=3)
        stale = backup.backup_status(stored, later)
        self.assertTrue(stale["stale"])
        self.assertTrue(stale["destinations"]["s3"]["stale"])

    def test_merge_preserves_last_success(self):
        t1 = backup.now_utc()
        stored = backup.merge_status(None, {
            "at": backup.iso(t1),
            "destinations": {"s3": {"ok": True, "bucket": "b"}}})
        t2 = t1 + timedelta(hours=1)
        stored = backup.merge_status(stored, {
            "at": backup.iso(t2),
            "destinations": {"s3": {"ok": False, "bucket": "b",
                                    "error": "down"}}})
        status = backup.backup_status(stored, t2)
        self.assertEqual(
            status["destinations"]["s3"]["last_success_at"],
            backup.iso(t1))
        self.assertFalse(status["destinations"]["s3"]["ok"])

    def test_destinations_from_env_r2_shape(self):
        dests = backup.destinations_from_env({
            "BACKUP_S3_BUCKET": "b1",
            "AWS_ACCESS_KEY_ID": "ak", "AWS_SECRET_ACCESS_KEY": "sk",
            "BACKUP_R2_BUCKET": "b2",
            "BACKUP_R2_ENDPOINT":
                "https://acct.r2.cloudflarestorage.com",
            "BACKUP_R2_ACCESS_KEY_ID": "rk",
            "BACKUP_R2_SECRET_ACCESS_KEY": "rs"})
        self.assertEqual(sorted(dests), ["r2", "s3"])
        self.assertEqual(dests["r2"].region, "auto")
        self.assertIn("/b2/", dests["r2"]._url("some/key"))
        self.assertIn("b1.s3.us-east-1", dests["s3"]._url("k"))

    def test_prune_tmp_snapshots_keeps_newest(self):
        parent = tempfile.mkdtemp(prefix="prune-test-",
                                   dir=self.tmp)
        made = []
        for i in range(15):
            path = os.path.join(parent, f"deploy-backup-{i:02d}")
            os.makedirs(path)
            with open(os.path.join(path, "budget.db"), "wb") as fh:
                fh.write(b"x")
            os.utime(path, (1000 + i, 1000 + i))
            made.append(path)
        other = os.path.join(parent, "unrelated-dir")
        os.makedirs(other)
        removed = backup.prune_tmp_snapshots(keep=10,
                                             parent=parent)
        self.assertEqual(removed, 5)
        left = sorted(os.listdir(parent))
        self.assertEqual(left, ["deploy-backup-%02d" % i
                                for i in range(5, 15)]
                         + ["unrelated-dir"])

    def test_collect_leaves_no_tmp_snapshot(self):
        before = {n for n in os.listdir(tempfile.gettempdir())
                  if n.startswith("deploy-backup-")}
        result = self.run_backup({"s3": MockS3()})
        self.assertTrue(result["ok"])
        after = {n for n in os.listdir(tempfile.gettempdir())
                 if n.startswith("deploy-backup-")}
        self.assertTrue(after <= before)

    def test_budget_state_carries_backup(self):
        conn = app.connect(self.db)
        state = app.budget_state(conn)
        self.assertIn("backup", state)
        self.assertTrue(state["backup"]["stale"])
        conn.close()


if __name__ == "__main__":
    unittest.main()
