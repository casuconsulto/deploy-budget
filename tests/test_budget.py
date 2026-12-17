"""budget api tests — math, ledger lifecycle, reconciliation, auth.

run: python3 -m unittest discover -s tests -v
(stdlib only, same as the service; each test gets a temp ledger.)
"""

import json
import os
import sys
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from datetime import datetime, timedelta, timezone
from http.server import ThreadingHTTPServer

sys.path.insert(0, os.path.join(os.path.dirname(__file__),
                                "..", "service"))
import app  # noqa: E402

NOW = datetime(2026, 12, 11, 22, 0, tzinfo=timezone.utc)


def req(project="dashboard", **over):
    """A valid request payload; override fields per test."""
    payload = {"project": project, "requester": "test-chat",
               "reason_what": "ships the thing (abc123)",
               "reason_why_prod": "users are waiting; preview checked",
               "reason_verified": "tests green, preview curl 200"}
    payload.update(over)
    return payload


class BudgetCase(unittest.TestCase):
    """Base: fresh temp ledger per test."""

    def setUp(self):
        # legacy budget math tests pin the budgeted era;
        # TestUnlimited flips it back on.
        os.environ["BUDGET_UNLIMITED"] = "0"
        self.tmp = tempfile.TemporaryDirectory()
        self.conn = app.connect(os.path.join(self.tmp.name, "b.db"))

    def tearDown(self):
        self.conn.close()
        self.tmp.cleanup()
        os.environ.pop("BUDGET_UNLIMITED", None)

    def create(self, payload=None, at=NOW, **over):
        return app.create_request(self.conn, payload or req(**over),
                                  at=at)


class TestMath(BudgetCase):
    """allotment/reserve at several denominators, donor, expiry."""

    def test_allotment_and_reserve(self):
        # (denominator, allotment, reserve) — 28 is dec 11 reality
        for denom, allotment, reserve in [(28, 3, 16), (30, 3, 10),
                                          (10, 9, 10), (9, 10, 10),
                                          (45, 2, 10), (91, 0, 100),
                                          (1, 90, 10)]:
            self.assertEqual(app.allotment_for(denom), allotment)
            self.assertEqual(app.reserve_for(denom), reserve)

    def test_seed_denominator(self):
        state = app.budget_state(self.conn, NOW)
        self.assertEqual(state["denominator"], 28)
        self.assertEqual(state["denominator_source"], "seed")
        self.assertEqual(state["allotment"], 3)
        self.assertEqual(state["reserve_total"], 16)
        self.assertEqual(len(state["projects"]), 28)

    def test_denominator_from_deployments(self):
        deps = [{"uid": f"d{i}", "name": name,
                 "created": int((NOW - timedelta(days=1))
                                .timestamp() * 1000)}
                for i, name in enumerate(
                    ["dashboard", "dashboard", "player", "rng"])]
        # one ancient deployment must not count toward 30d
        deps.append({"uid": "old", "name": "baph",
                     "created": int((NOW - timedelta(days=31))
                                    .timestamp() * 1000)})
        app.reconcile(self.conn, deps, source="vercel", at=NOW)
        state = app.budget_state(self.conn, NOW)
        self.assertEqual(state["denominator"], 3)
        self.assertEqual(state["denominator_source"], "deployments")
        self.assertEqual(state["allotment"], 30)

    def test_window_expiry(self):
        for _ in range(3):
            _, decision, _ = self.create()
            self.assertEqual(decision, "approved")
        _, decision, _ = self.create()
        self.assertEqual(decision, "needs_borrow")
        # 24h later the window has rolled; allotment is back
        _, decision, _ = self.create(at=NOW + timedelta(hours=24,
                                                        minutes=1))
        self.assertEqual(decision, "approved")

    def test_donor_selection_largest_unused(self):
        # player spends 2 of 3; rng spends 0 -> rng proposed
        self.create(project="player")
        self.create(project="player")
        for _ in range(3):
            self.create()
        _, decision, extra = self.create()
        self.assertEqual(decision, "needs_borrow")
        # every untouched project has 3 unused; alphabetical first
        self.assertEqual(extra["proposed_donor"], "art-plates")
        # exhaust all but player (1 left): player becomes the donor
        state = app.budget_state(self.conn, NOW)
        for project in state["projects"]:
            if project in ("dashboard", "player"):
                continue
            for _ in range(3):
                self.create(project=project)
        _, decision, extra = self.create()
        self.assertEqual(extra["proposed_donor"], "player")

    def test_hard_gate_and_next_slot(self):
        deps = [{"uid": f"d{i}", "name": "dashboard",
                 "created": int((NOW - timedelta(hours=2)
                                 + timedelta(minutes=i))
                                .timestamp() * 1000)}
                for i in range(100)]
        app.reconcile(self.conn, deps, at=NOW)
        state = app.budget_state(self.conn, NOW)
        self.assertEqual(state["rolling_count"], 100)
        self.assertTrue(state["hard_gated"])
        self.assertEqual(state["next_slot_free_at"],
                         app.iso(NOW - timedelta(hours=2)
                                 + timedelta(hours=24)))
        entry, decision, extra = self.create(project="player")
        self.assertEqual(decision, "hard_gated")
        self.assertEqual(entry["status"], "gated")  # retained
        self.assertEqual(extra["next_slot_free_at"],
                         state["next_slot_free_at"])

    def test_overdraft_via_bypass_burst(self):
        # 3 allotment + 16 reserve, then overdraft — in order
        deps = [{"uid": f"d{i}", "name": "dashboard",
                 "created": int((NOW - timedelta(hours=1)
                                 + timedelta(minutes=i))
                                .timestamp() * 1000)}
                for i in range(21)]
        result = app.reconcile(self.conn, deps, at=NOW)
        self.assertEqual(result["bypass_created"], 21)
        charges = [e["charge"] for e in
                   app.ledger_query(self.conn, {"limit": 100})]
        self.assertEqual(charges.count("allotment"), 3)
        self.assertEqual(charges.count("reserve"), 16)
        self.assertEqual(charges.count("overdraft"), 2)
        state = app.budget_state(self.conn, NOW)
        self.assertEqual(state["overdraft_count"], 2)
        self.assertEqual(state["reserve_remaining"], 0)


class TestLifecycle(BudgetCase):
    """request -> borrow -> outcome; defect reserve; ingest."""

    def test_reason_validation_lists_missing(self):
        with self.assertRaises(app.BadRequest) as ctx:
            app.create_request(self.conn, {"project": "dashboard"},
                               at=NOW)
        self.assertEqual(set(ctx.exception.missing),
                         {"requester", "reason_what",
                          "reason_why_prod", "reason_verified"})
        with self.assertRaises(app.BadRequest) as ctx:
            self.create(reason_verified="  ")
        self.assertEqual(ctx.exception.missing, ["reason_verified"])

    def test_borrow_flow(self):
        for _ in range(3):
            self.create()
        entry, decision, extra = self.create()
        self.assertEqual(decision, "needs_borrow")
        donor = extra["proposed_donor"]
        # no justification/confirmation -> refused, fields named
        with self.assertRaises(app.BadRequest) as ctx:
            app.borrow(self.conn, entry["id"], {"donor": donor},
                       at=NOW)
        self.assertEqual(set(ctx.exception.missing),
                         {"justification", "confirmed_by"})
        entry, decision, _ = app.borrow(
            self.conn, entry["id"],
            {"donor": donor, "justification": "oz said ship it",
             "confirmed": True}, at=NOW)
        self.assertEqual(decision, "approved")
        self.assertEqual(entry["charge"], f"borrowed:{donor}")
        self.assertEqual(entry["confirmed_by"], "oz")
        self.assertEqual(entry["justification"], "oz said ship it")
        state = app.budget_state(self.conn, NOW)
        self.assertEqual(state["projects"]["dashboard"]["borrowed"], 1)
        self.assertEqual(state["projects"][donor]["lent"], 1)
        self.assertEqual(state["projects"][donor]["headroom"], 2)
        # outcome lands; deployment id recorded
        entry = app.record_outcome(
            self.conn, entry["id"],
            {"deployment_id": "dpl_1",
             "deployment_url": "https://x.vercel.app",
             "outcome": "ready", "verified_live": True}, at=NOW)
        self.assertEqual(entry["status"], "deployed")
        self.assertTrue(entry["verified_live"])

    def test_borrow_from_exhausted_donor_reproposes(self):
        for _ in range(3):
            self.create()
            self.create(project="player")
        entry, _, _ = self.create()
        entry, decision, extra = app.borrow(
            self.conn, entry["id"],
            {"donor": "player", "justification": "j",
             "confirmed_by": "oz"}, at=NOW)
        self.assertEqual(decision, "needs_borrow")
        self.assertNotEqual(extra["proposed_donor"], "player")
        self.assertEqual(entry["status"], "requested")

    def test_defect_reserve_needs_justification(self):
        for _ in range(3):
            self.create()
        entry, decision, _ = self.create(defect=True)
        self.assertEqual(decision, "needs_justification")
        entry, decision, _ = app.borrow(
            self.conn, entry["id"],
            {"justification": "prod is broken, fix goes now",
             "confirmed_by": "oz"}, at=NOW)
        self.assertEqual(decision, "approved")
        self.assertEqual(entry["charge"], "reserve")
        # with justification up front, defect approves immediately
        entry, decision, _ = self.create(
            defect=True, justification="another fire")
        self.assertEqual((decision, entry["charge"]),
                         ("approved", "reserve"))

    def test_ingest_unbudgeted(self):
        entry, decision, _ = self.create(channel="ingest")
        self.assertEqual(decision, "approved")
        self.assertEqual(entry["charge"], "unbudgeted")
        state = app.budget_state(self.conn, NOW)
        self.assertEqual(state["rolling_count"], 0)
        self.assertEqual(state["projects"]["dashboard"]["total"], 0)

    def test_shadow_outcome_on_gated_charges_overdraft(self):
        deps = [{"uid": f"d{i}", "name": "dashboard",
                 "created": int((NOW - timedelta(hours=1))
                                .timestamp() * 1000)}
                for i in range(100)]
        app.reconcile(self.conn, deps, at=NOW)
        entry, decision, _ = self.create(project="player")
        self.assertEqual(decision, "hard_gated")
        # shadow: deployed anyway; outcome accepted + charged.
        # player has allotment headroom, so allotment charge
        entry = app.record_outcome(
            self.conn, entry["id"],
            {"deployment_id": "dpl_shadow", "outcome": "ready"},
            at=NOW)
        self.assertEqual(entry["status"], "deployed")
        self.assertEqual(entry["charge"], "allotment")

    def test_failed_outcome_still_charged(self):
        entry, _, _ = self.create()
        entry = app.record_outcome(
            self.conn, entry["id"],
            {"deployment_id": "dpl_err", "outcome": "error"}, at=NOW)
        self.assertEqual(entry["status"], "failed")
        self.assertEqual(app.budget_state(self.conn, NOW)
                         ["rolling_count"], 1)

    def test_ledger_filters(self):
        self.create()
        self.create(project="player", requester="cron-sync")
        self.assertEqual(len(app.ledger_query(
            self.conn, {"project": "player"})), 1)
        self.assertEqual(len(app.ledger_query(
            self.conn, {"requester": "cron-sync"})), 1)
        self.assertEqual(len(app.ledger_query(
            self.conn, {"status": "approved"})), 2)
        self.assertEqual(len(app.ledger_query(
            self.conn, {"since": app.iso(NOW - timedelta(hours=1))})),
            2)
        self.assertEqual(len(app.ledger_query(
            self.conn, {"since": app.iso(NOW + timedelta(hours=1))})),
            0)



class TestDeployTokens(BudgetCase):
    """per-deploy tokens: stored at request, outcome gated on them."""

    TOKEN = "rng-abcdefghijklmnopqrstuvwxyz"

    def test_token_stored_and_verified_outcome_deploys(self):
        entry, decision, _ = self.create(
            deploy_token=self.TOKEN,
            token_minted_at="2026-12-11T23:25:00Z")
        self.assertEqual(entry["deploy_token"], self.TOKEN)
        out = app.record_outcome(self.conn, entry["id"], {
            "outcome": "ready", "verified_live": True,
            "token_verified": True, "token_observed": self.TOKEN,
            "token_verify_url":
                "https://rng.casuconsulto.click/.deploy-token"}, at=NOW)
        self.assertEqual(out["status"], "deployed")
        self.assertIsNotNone(out["token_verified_at"])
        state = app.budget_state(self.conn, NOW)
        self.assertEqual(state["deploy_tokens"]["verified"], 1)

    def test_token_mismatch_is_unverified_not_deployed(self):
        entry, _, _ = self.create(deploy_token=self.TOKEN)
        out = app.record_outcome(self.conn, entry["id"], {
            "outcome": "ready", "verified_live": True,
            "token_verified": False,
            "token_observed": "rng-zzzzzzzzzzzzzzzzzzzzzzzzzz",
            "verification_note": "observed token is not the minted one",
        }, at=NOW)
        self.assertEqual(out["status"], "unverified")
        self.assertIsNone(out["token_verified_at"])
        # slot still charged: the deployment happened, it just is
        # not a successful sanctioned deploy
        self.assertIsNotNone(out["charge"])
        state = app.budget_state(self.conn, NOW)
        self.assertEqual(state["deploy_tokens"]["unverified"], 1)

    def test_bad_token_shape_refused(self):
        with self.assertRaises(app.BadRequest):
            self.create(deploy_token="not a token!!")

    def test_preview_channel_unbudgeted_with_token(self):
        entry, decision, _ = self.create(
            channel="preview", environment="preview",
            deploy_token=self.TOKEN)
        self.assertEqual((decision, entry["charge"]),
                         ("approved", "unbudgeted"))
        out = app.record_outcome(self.conn, entry["id"], {
            "outcome": "ready", "token_verified": True,
            "token_observed": self.TOKEN}, at=NOW)
        self.assertEqual(out["status"], "deployed")
        self.assertEqual(app.budget_state(self.conn, NOW)
                         ["rolling_count"], 0)

    def test_service_channel_unbudgeted_with_token(self):
        # systemd services deployed by the driver from a manifest
        # (e.g. this service itself): approved, unbudgeted, and
        # the outcome never charges a vercel slot.
        entry, decision, _ = self.create(
            project="deploy-budget", channel="service",
            environment="production", deploy_token=self.TOKEN)
        self.assertEqual((decision, entry["charge"]),
                         ("approved", "unbudgeted"))
        out = app.record_outcome(self.conn, entry["id"], {
            "outcome": "ready", "token_verified": True,
            "token_observed": self.TOKEN,
            "token_verify_url":
                "https://api.casuconsulto.click/budget/"
                ".deploy-token"}, at=NOW)
        self.assertEqual(out["status"], "deployed")
        self.assertEqual(out["charge"], "unbudgeted")
        self.assertEqual(app.budget_state(self.conn, NOW)
                         ["rolling_count"], 0)

    def test_unknown_channel_refused(self):
        with self.assertRaises(app.BadRequest):
            self.create(channel="script")

    def test_bypass_has_no_token(self):
        app.reconcile(self.conn, [{
            "uid": "dpl_bypass1", "name": "rng",
            "created": int(NOW.timestamp() * 1000)}],
            source="manual", at=NOW)
        entries = app.ledger_query(self.conn, {"status": "bypass"})
        self.assertEqual(len(entries), 1)
        self.assertIsNone(entries[0]["deploy_token"])
        state = app.budget_state(self.conn, NOW)
        self.assertEqual(
            state["deploy_tokens"]["bypass_without_token"], 1)

    def test_migration_preserves_old_ledger(self):
        # a pre-token db: old schema, one row, then connect()
        import sqlite3
        path = os.path.join(self.tmp.name, "old.db")
        raw = sqlite3.connect(path)
        raw.executescript("""
        CREATE TABLE ledger (
            id TEXT PRIMARY KEY, requested_at TEXT NOT NULL,
            requester TEXT, project TEXT NOT NULL,
            vercel_project TEXT,
            environment TEXT NOT NULL DEFAULT 'production',
            channel TEXT NOT NULL DEFAULT 'vercel',
            reason_what TEXT, reason_why_prod TEXT,
            reason_verified TEXT, status TEXT NOT NULL, charge TEXT,
            justification TEXT, confirmed_by TEXT,
            deployment_id TEXT, deployment_url TEXT, outcome TEXT,
            verified_live INTEGER, defect INTEGER NOT NULL DEFAULT 0,
            emergency INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
        INSERT INTO ledger VALUES ('old-1','2026-12-11T20:00:00Z',
          'chat','rng','rng','production','vercel','x','y','z',
          'deployed','allotment',NULL,NULL,'dpl_old',NULL,'ready',
          1,0,0,'2026-12-11T20:00:00Z','2026-12-11T20:00:00Z');
        """)
        raw.commit(); raw.close()
        conn = app.connect(path)
        try:
            entry = app.get_entry(conn, "old-1")
            self.assertEqual(entry["status"], "deployed")
            self.assertIsNone(entry["deploy_token"])
            cols = {r["name"] for r in
                    conn.execute("PRAGMA table_info(ledger)")}
            self.assertTrue(set(app.TOKEN_COLUMNS) <= cols)
        finally:
            conn.close()

class TestReconcile(BudgetCase):
    """matching, bypass flagging, idempotency, stale labeling."""

    def dep(self, uid, name="dashboard", when=NOW, **over):
        raw = {"uid": uid, "name": name,
               "created": int(when.timestamp() * 1000),
               "url": f"{uid}.vercel.app", "state": "READY",
               "target": "production"}
        raw.update(over)
        return raw

    def test_bypass_created_and_idempotent(self):
        deps = [self.dep("d1"), self.dep("d2", name="player")]
        first = app.reconcile(self.conn, deps, at=NOW)
        self.assertEqual((first["bypass_created"], first["matched"]),
                         (2, 0))
        second = app.reconcile(self.conn, deps, at=NOW)
        self.assertEqual((second["bypass_created"],
                          second["matched"]), (0, 2))
        entries = app.ledger_query(self.conn, {"status": "bypass"})
        self.assertEqual(len(entries), 2)
        self.assertTrue(all(e["requester"] == "unaccounted"
                            for e in entries))
        self.assertTrue(all(e["reason_what"] is None
                            for e in entries))

    def test_matched_ledger_entry_not_bypass(self):
        entry, _, _ = self.create()
        app.record_outcome(self.conn, entry["id"],
                           {"deployment_id": "d1",
                            "outcome": "ready"}, at=NOW)
        result = app.reconcile(self.conn, [self.dep("d1")], at=NOW)
        self.assertEqual((result["matched"],
                          result["bypass_created"]), (1, 0))
        # rolling counts the deployment once, not entry + seen
        self.assertEqual(app.budget_state(self.conn, NOW)
                         ["rolling_count"], 1)

    def test_manual_import_shapes_and_skips(self):
        deps = [{"id": "x1", "project": "rng",
                 "created_at": app.iso(NOW)},
                {"bogus": True},
                "not-a-dict"]
        result = app.reconcile(self.conn, deps, source="manual",
                               at=NOW)
        self.assertEqual(result["bypass_created"], 1)
        self.assertEqual(result["skipped"], 2)

    def test_no_token_labeled_stale(self):
        saved = os.environ.pop("VERCEL_TOKEN", None)
        try:
            result = app.reconcile_from_vercel(self.conn, at=NOW)
        finally:
            if saved is not None:
                os.environ["VERCEL_TOKEN"] = saved
        self.assertFalse(result["ok"])
        self.assertTrue(result["stale"])
        self.assertIn("VERCEL_TOKEN", result["error"])
        state = app.budget_state(self.conn, NOW)
        self.assertTrue(state["reconciliation"]["stale"])
        self.assertIn("VERCEL_TOKEN",
                      state["reconciliation"]["error"])

    def test_fetch_pagination(self):
        pages = [
            {"deployments": [self.dep("d1")],
             "pagination": {"next": 123}},
            {"deployments": [self.dep("d2")],
             "pagination": {"next": None}},
        ]
        calls = []

        class FakeResponse:
            def __init__(self, payload):
                self.payload = payload

            def read(self):
                return json.dumps(self.payload).encode()

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def opener(request, timeout=None):
            calls.append(request.full_url)
            self.assertEqual(request.headers["Authorization"],
                             "Bearer tok")
            return FakeResponse(pages[len(calls) - 1])

        deps = app.fetch_vercel_deployments(
            NOW - timedelta(days=30), token="tok", team_id="team_1",
            opener=opener)
        self.assertEqual(len(deps), 2)
        self.assertIn("teamId=team_1", calls[0])
        self.assertIn("until=123", calls[1])

    def test_rate_limit_header_extraction_allowlist(self):
        headers = {"X-RateLimit-Limit": "100",
                   "x-ratelimit-remaining": "37",
                   "Retry-After": "60",
                   "Set-Cookie": "session=secret",
                   "X-Vercel-Id": "iad1::abc",
                   "Authorization": "Bearer secret"}
        self.assertEqual(
            app.extract_rate_limit_headers(headers),
            {"x-ratelimit-limit": "100",
             "x-ratelimit-remaining": "37",
             "retry-after": "60"})
        self.assertEqual(app.extract_rate_limit_headers(None), {})
        self.assertEqual(app.extract_rate_limit_headers({}), {})

    def test_fetch_captures_rate_limit_headers(self):
        pages = [
            ({"deployments": [self.dep("d1")],
              "pagination": {"next": 123}},
             {"X-RateLimit-Remaining": "40",
              "Set-Cookie": "nope"}),
            ({"deployments": [self.dep("d2")],
             "pagination": {"next": None}},
             {"X-RateLimit-Remaining": "39"}),
        ]
        calls = []

        class FakeResponse:
            status = 200

            def __init__(self, payload, headers):
                self.payload = payload
                self.headers = headers

            def read(self):
                return json.dumps(self.payload).encode()

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

        def opener(request, timeout=None):
            payload, headers = pages[len(calls)]
            calls.append(request.full_url)
            return FakeResponse(payload, headers)

        headers_out = {}
        deps = app.fetch_vercel_deployments(
            NOW - timedelta(days=30), token="tok", opener=opener,
            headers_out=headers_out)
        self.assertEqual(len(deps), 2)
        self.assertEqual(headers_out["status"], 200)
        self.assertEqual(headers_out["headers"],
                         {"x-ratelimit-remaining": "39"})
        self.assertEqual(
            headers_out["pages"],
            [{"x-ratelimit-remaining": "40"},
             {"x-ratelimit-remaining": "39"}])

    def test_fetch_429_headers_survive_the_error(self):
        def opener(request, timeout=None):
            raise urllib.error.HTTPError(
                request.full_url, 429, "rate limited",
                {"X-RateLimit-Remaining": "0",
                 "Retry-After": "3600",
                 "Set-Cookie": "nope"}, None)

        headers_out = {}
        with self.assertRaises(urllib.error.HTTPError):
            app.fetch_vercel_deployments(
                NOW - timedelta(days=30), token="tok",
                opener=opener, headers_out=headers_out)
        self.assertEqual(headers_out["status"], 429)
        self.assertEqual(headers_out["headers"],
                         {"x-ratelimit-remaining": "0",
                          "retry-after": "3600"})

    def test_reconcile_stores_header_observation(self):
        def fetcher(since, cap_pages=10, headers_out=None):
            headers_out.update(
                {"headers": {"x-ratelimit-remaining": "12"},
                 "pages": [{"x-ratelimit-remaining": "12"}],
                 "status": 200})
            return [self.dep("d1")]

        result = app.reconcile_from_vercel(
            self.conn, at=NOW, fetcher=fetcher)
        self.assertTrue(result["ok"])
        observation = result["vercel_rate_limit"]
        self.assertEqual(observation["headers"],
                         {"x-ratelimit-remaining": "12"})
        self.assertEqual(observation["endpoint"],
                         "GET /v6/deployments")
        self.assertEqual(observation["observed_at"], app.iso(NOW))
        state = app.budget_state(self.conn, NOW)
        self.assertEqual(
            state["reconciliation"]["vercel_rate_limit"],
            observation)

    def test_reconcile_no_headers_is_an_observation(self):
        # vercel sending no rate-limit headers is actual data,
        # stored as headers={} — distinct from never captured.
        def fetcher(since, cap_pages=10, headers_out=None):
            headers_out.update({"headers": {}, "pages": [{}],
                                "status": 200})
            return []

        result = app.reconcile_from_vercel(
            self.conn, at=NOW, fetcher=fetcher)
        self.assertEqual(result["vercel_rate_limit"]["headers"],
                         {})
        state = app.budget_state(self.conn, NOW)
        self.assertEqual(
            state["reconciliation"]["vercel_rate_limit"]
            ["headers"], {})


class TestHttp(unittest.TestCase):
    """auth on every endpoint; health public; reason 400s."""

    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.TemporaryDirectory()
        os.environ["BUDGET_DB"] = os.path.join(cls.tmp.name, "b.db")
        os.environ["BUDGET_TOKEN"] = "test-token"
        os.environ.pop("VERCEL_TOKEN", None)
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0),
                                         app.Handler)
        cls.port = cls.server.server_address[1]
        cls.thread = threading.Thread(target=cls.server.serve_forever,
                                      daemon=True)
        cls.thread.start()

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.tmp.cleanup()

    def call(self, method, path, body=None, token=None):
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}", method=method,
            data=json.dumps(body).encode() if body is not None
            else None,
            headers={"Content-Type": "application/json",
                     **({"Authorization": f"Bearer {token}"}
                        if token else {})})
        try:
            with urllib.request.urlopen(request) as response:
                return response.status, json.loads(response.read())
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read())

    def test_health_public_no_data(self):
        code, body = self.call("GET", "/budget/health")
        self.assertEqual(code, 200)
        self.assertEqual(set(body), {"ok", "service"})

    def raw_call(self, method, path):
        request = urllib.request.Request(
            f"http://127.0.0.1:{self.port}{path}", method=method)
        try:
            with urllib.request.urlopen(request) as response:
                return response.status, response.read().decode()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.read().decode()

    def test_deploy_token_public_and_404_when_absent(self):
        token_file = os.path.join(self.tmp.name, ".deploy-token")
        saved = os.environ.get("DEPLOY_TOKEN_FILE")
        os.environ["DEPLOY_TOKEN_FILE"] = token_file
        try:
            # absent: 404, and public (not 401)
            code, _ = self.raw_call("GET", "/budget/.deploy-token")
            self.assertEqual(code, 404)
            with open(token_file, "w") as fh:
                fh.write("token=budget-aaaaaaaaaaaaaaaaaaaaaaaaaa\n"
                         "project=deploy-budget\n")
            code, body = self.raw_call(
                "GET", "/budget/.deploy-token?cb=123")
            self.assertEqual(code, 200)
            self.assertIn("token=budget-", body)
            code, body = self.raw_call("HEAD",
                                       "/budget/.deploy-token")
            self.assertEqual((code, body), (200, ""))
        finally:
            if saved is None:
                os.environ.pop("DEPLOY_TOKEN_FILE", None)
            else:
                os.environ["DEPLOY_TOKEN_FILE"] = saved

    def test_auth_required_everywhere_else(self):
        for method, path, body in [
                ("GET", "/budget", None),
                ("GET", "/budget/ledger", None),
                ("GET", "/budget/reconcile", None),
                ("POST", "/budget/requests", req()),
                ("POST", "/budget/reconcile", {}),
                ("POST", "/budget/requests/x/borrow", {}),
                ("POST", "/budget/requests/x/outcome", {})]:
            code, _ = self.call(method, path, body)
            self.assertEqual(code, 401, f"{method} {path}")
            code, _ = self.call(method, path, body, token="wrong")
            self.assertEqual(code, 401, f"{method} {path} wrong")

    def test_request_roundtrip_and_reason_400(self):
        code, body = self.call("POST", "/budget/requests",
                               {"project": "dashboard"},
                               token="test-token")
        self.assertEqual(code, 400)
        self.assertIn("reason_what", body["missing"])
        code, body = self.call("POST", "/budget/requests", req(),
                               token="test-token")
        self.assertEqual(code, 201)
        self.assertEqual(body["decision"], "approved")
        self.assertTrue(body["shadow"])
        code, body = self.call("GET", "/budget", token="test-token")
        self.assertEqual(code, 200)
        self.assertEqual(body["denominator"], 28)
        code, body = self.call(
            "POST", "/budget/reconcile",
            {"deployments": [{"uid": "dpl_manual", "name": "player",
                              "created": 1765497600000}]},
            token="test-token")
        self.assertEqual(code, 200)
        self.assertTrue(body["ok"])
        self.assertEqual(body["bypass_created"], 1)


if __name__ == "__main__":
    unittest.main()


class TestUnlimited(BudgetCase):
    """oz dec 16 2026: no deploy budget, driver+accounting stay."""

    def setUp(self):
        super().setUp()
        os.environ["BUDGET_UNLIMITED"] = "1"

    def test_everything_approved_unbudgeted(self):
        for i in range(150):  # past the old hard limit of 100
            entry, decision, _ = self.create(
                at=NOW + timedelta(seconds=i))
            self.assertEqual(decision, "approved")
            self.assertEqual(entry["charge"], "unbudgeted")
        state = app.budget_state(self.conn, NOW + timedelta(hours=1))
        self.assertTrue(state["unlimited"])
        self.assertIsNone(state["limit"])
        self.assertFalse(state["hard_gated"])
        self.assertIsNone(state["allotment"])
        self.assertEqual(state["rolling_count"], 150)

    def test_legacy_gated_entry_approves_via_borrow(self):
        os.environ["BUDGET_UNLIMITED"] = "0"
        app.reconcile(self.conn, [{
            "uid": f"dpl_fill_{i}", "name": "dashboard",
            "created": int((NOW + timedelta(seconds=i)).timestamp()
                           * 1000),
            "url": "x.vercel.app", "state": "READY",
            "target": "production"} for i in range(100)], at=NOW)
        entry, decision, _ = self.create(at=NOW + timedelta(hours=1))
        self.assertEqual(decision, "hard_gated")
        os.environ["BUDGET_UNLIMITED"] = "1"
        entry, decision, _ = app.borrow(
            self.conn, entry["id"], {}, at=NOW + timedelta(hours=2))
        self.assertEqual(decision, "approved")
        self.assertEqual(entry["charge"], "unbudgeted")

    def test_bypass_charges_unbudgeted(self):
        result = app.reconcile(self.conn, [{
            "uid": "dpl_x", "name": "dashboard",
            "created": int(NOW.timestamp() * 1000),
            "url": "x.vercel.app", "state": "READY",
            "target": "production"}], at=NOW)
        self.assertEqual(result["bypass_created"], 1)
        rows = app.ledger_query(self.conn, {"status": "bypass"})
        self.assertEqual(rows[0]["charge"], "unbudgeted")
