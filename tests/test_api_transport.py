#!/usr/bin/env python3
"""deploy driver Api.call over shared curl transport
(driver/api_transport.py, also used by ingest.py).

dec 14 2026: the vm egress proxy truncates large urllib
responses; ingest got curl first (@04d3225), deploy.py's Api was
the same bug class. subprocess.run is mocked; live shape is
covered by test_driver.py's fake-api subprocess runs.

run: python3 -m unittest discover -s tests -v
"""

import importlib.util
import json
import os
import subprocess
import sys
import unittest
from unittest import mock

ROOT = os.path.join(os.path.dirname(__file__), "..")
TOKEN = "test-token-not-a-secret"


def load_driver(name):
    path = os.path.join(ROOT, "driver", f"{name}.py")
    spec = importlib.util.spec_from_file_location(
        f"driver_{name}_transport_test", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


class TestDeployApiCurlTransport(unittest.TestCase):
    def run_call(self, responses, *call_args, token=TOKEN,
                 timeout=30):
        """Api.call against fake curl. responses: list of
        (stdout, returncode) consumed per attempt (last repeats).
        returns (result_or_exc, captured list per attempt)."""
        driver = load_driver("deploy")
        api = driver.Api("https://api.example/budget", token,
                         timeout)
        captured = []
        queue = list(responses)

        def fake_run(argv, **kwargs):
            stdout, returncode = queue.pop(0) if len(queue) > 1 \
                else queue[0]
            cap = {"argv": argv, "kwargs": kwargs,
                   "config": kwargs["input"].decode()}
            for line in cap["config"].splitlines():
                if line.startswith('data-binary = "@'):
                    path = line[len('data-binary = "@'):-1]
                    cap["body_path"] = path
                    with open(path, "rb") as fh:
                        cap["body"] = fh.read()
            captured.append(cap)
            return subprocess.CompletedProcess(
                argv, returncode, stdout=stdout, stderr=b"")

        transport = driver._api_transport()
        with mock.patch.object(transport.subprocess, "run",
                               fake_run):
            try:
                result = api.call(*call_args)
            except driver.ApiUnreachable as exc:
                result = exc
        return result, captured, driver

    def test_success_status_json_and_token_not_argv(self):
        result, caps, _ = self.run_call(
            [(b'{"decision": "approved"}\n200', 0)],
            "POST", "/requests", {"project": "hub"})
        self.assertEqual(result, (200, {"decision": "approved"}))
        cap = caps[0]
        self.assertEqual(cap["argv"], ["curl", "-K", "-"])
        self.assertIn('url = "https://api.example/budget/requests"',
                      cap["config"])
        self.assertIn("user-agent: deploy-budget-driver",
                      cap["config"])
        self.assertIn(f"authorization: Bearer {TOKEN}",
                      cap["config"])
        self.assertNotIn(TOKEN, " ".join(cap["argv"]))
        self.assertEqual(json.loads(cap["body"]),
                         {"project": "hub"})
        self.assertFalse(os.path.exists(cap["body_path"]))

    def test_409_needs_borrow_returned_not_raised(self):
        result, _, _ = self.run_call(
            [(b'{"decision": "needs_borrow"}\n409', 0)],
            "POST", "/requests", {"project": "hub"})
        self.assertEqual(result,
                         (409, {"decision": "needs_borrow"}))

    def test_401_403_5xx_raise(self):
        for status in (401, 403, 500, 503):
            result, _, driver = self.run_call(
                [(b'{"error": "nope"}\n' + str(status).encode(), 0)],
                "POST", "/requests", {"project": "hub"})
            self.assertIsInstance(result, driver.ApiUnreachable,
                                  status)
            self.assertIn(f"http {status}", str(result))

    def test_post_transport_failure_raises_no_retry(self):
        # partial transfer: http code present, curl exit nonzero.
        result, caps, driver = self.run_call(
            [(b'{"decision": "approv\n200', 18)],
            "POST", "/requests", {"project": "hub"})
        self.assertIsInstance(result, driver.ApiUnreachable)
        self.assertEqual(len(caps), 1)

    def test_get_retries_transport_failure_then_succeeds(self):
        result, caps, _ = self.run_call(
            [(b"\n000", 7), (b'{"ok": true}\n200', 0)],
            "GET", "/state")
        self.assertEqual(result, (200, {"ok": True}))
        self.assertEqual(len(caps), 2)

    def test_get_gives_up_after_three_attempts(self):
        result, caps, driver = self.run_call(
            [(b"", 28)], "GET", "/state")
        self.assertIsInstance(result, driver.ApiUnreachable)
        self.assertEqual(len(caps), 3)

    def test_timeout_and_config_injection(self):
        _, caps, _ = self.run_call(
            [(b'{"ok": true}\n200', 0)], "GET", "/state",
            timeout=7)
        self.assertIn("max-time = 7", caps[0]["config"])
        self.assertGreater(caps[0]["kwargs"]["timeout"], 7)
        # newline in token would inject a config directive:
        # refused before curl runs (GET retries the refusal).
        result, caps, driver = self.run_call(
            [(b'{"ok": true}\n200', 0)], "GET", "/state",
            token="bad\ninjected = true")
        self.assertIsInstance(result, driver.ApiUnreachable)
        self.assertEqual(caps, [])

    def test_shared_transport_module_with_ingest(self):
        deploy = load_driver("deploy")
        ingest = load_driver("ingest")
        self.assertIs(deploy._api_transport(),
                      ingest._api_transport())
        self.assertIs(sys.modules["deploy_budget_api_transport"],
                      deploy._api_transport())


class TestSwitchCliCurlTransport(unittest.TestCase):
    """switch.py call() over the same shared transport, contract
    preserved: any http status returned with parsed json (main
    maps non-200 to exit 4), non-json error body wrapped, no
    retries, transport failure prints {ok: false} + exit 4."""

    def run_call(self, responses, *call_args):
        switch = load_driver("switch")
        captured = []
        queue = list(responses)

        def fake_run(argv, **kwargs):
            stdout, returncode = queue.pop(0) if len(queue) > 1 \
                else queue[0]
            cap = {"argv": argv, "kwargs": kwargs,
                   "config": kwargs["input"].decode()}
            for line in cap["config"].splitlines():
                if line.startswith('data-binary = "@'):
                    path = line[len('data-binary = "@'):-1]
                    cap["body_path"] = path
                    with open(path, "rb") as fh:
                        cap["body"] = fh.read()
            captured.append(cap)
            return subprocess.CompletedProcess(
                argv, returncode, stdout=stdout, stderr=b"")

        transport = switch._api_transport()
        with mock.patch.object(switch, "token",
                               return_value=TOKEN), \
                mock.patch.object(transport.subprocess, "run",
                                  fake_run):
            try:
                result = switch.call(*call_args)
            except SystemExit as exc:
                result = exc
        return result, captured, switch

    def test_status_get_success_token_not_argv(self):
        result, caps, switch = self.run_call(
            [(b'{"slug": "hub", "mode": "prod"}\n200', 0)],
            "GET", "/switch/hub")
        self.assertEqual(result,
                         (200, {"slug": "hub", "mode": "prod"}))
        cap = caps[0]
        self.assertEqual(cap["argv"], ["curl", "-K", "-"])
        self.assertIn(f'url = "{switch.API}/switch/hub"',
                      cap["config"])
        self.assertIn(f"Authorization: Bearer {TOKEN}",
                      cap["config"])
        self.assertIn("Content-Type: application/json",
                      cap["config"])
        self.assertIn("max-time = 15", cap["config"])
        self.assertNotIn(TOKEN, " ".join(cap["argv"]))
        self.assertNotIn("data-binary", cap["config"])

    def test_flip_post_body_via_temp_file(self):
        payload = {"mode": "preview", "reason": "eyeball",
                   "updated_by": "tacitus"}
        result, caps, _ = self.run_call(
            [(b'{"ok": true}\n200', 0)],
            "POST", "/switch/hub", payload)
        self.assertEqual(result, (200, {"ok": True}))
        self.assertEqual(json.loads(caps[0]["body"]), payload)
        self.assertFalse(os.path.exists(caps[0]["body_path"]))

    def test_error_status_json_returned_not_raised(self):
        result, _, _ = self.run_call(
            [(b'{"error": "unknown slug"}\n404', 0)],
            "GET", "/switch/nope")
        self.assertEqual(result, (404, {"error": "unknown slug"}))

    def test_error_status_non_json_wrapped(self):
        result, _, _ = self.run_call(
            [(b"not json\n404", 0)], "GET", "/switch/nope")
        self.assertEqual(
            result, (404, {"error": "HTTP Error 404: Not Found"}))

    def test_transport_failure_exits_4_no_retry(self):
        # partial transfer on a GET: switch.py never retried,
        # unlike deploy.py's Api. one attempt, exit 4.
        result, caps, _ = self.run_call(
            [(b'{"slug": "hu\n200', 18)], "GET", "/switch/hub")
        self.assertIsInstance(result, SystemExit)
        self.assertEqual(result.code, 4)
        self.assertEqual(len(caps), 1)

    def test_shared_transport_module_with_deploy(self):
        switch = load_driver("switch")
        deploy = load_driver("deploy")
        self.assertIs(switch._api_transport(),
                      deploy._api_transport())


class TestBackupCliCurlTransport(unittest.TestCase):
    """backup.py _api() over the shared transport, contract
    preserved: (status, parsed json) for any http status,
    empty error body -> {}, 180s timeout, no retries (a lost
    run POST may have landed). transport failure: main maps
    to the documented exit 4 (was an uncaught traceback)."""

    def run_api(self, responses, *call_args):
        backup = load_driver("backup")
        captured = []
        queue = list(responses)

        def fake_run(argv, **kwargs):
            stdout, returncode = queue.pop(0) if len(queue) > 1 \
                else queue[0]
            cap = {"argv": argv, "kwargs": kwargs,
                   "config": kwargs["input"].decode()}
            for line in cap["config"].splitlines():
                if line.startswith('data-binary = "@'):
                    path = line[len('data-binary = "@'):-1]
                    cap["body_path"] = path
                    with open(path, "rb") as fh:
                        cap["body"] = fh.read()
            captured.append(cap)
            return subprocess.CompletedProcess(
                argv, returncode, stdout=stdout, stderr=b"")

        transport = backup._api_transport()
        with mock.patch.object(backup, "_token",
                               return_value=TOKEN), \
                mock.patch.object(transport.subprocess, "run",
                                  fake_run):
            result = backup._api(*call_args)
        return result, captured, backup

    def test_status_get_success_token_not_argv(self):
        result, caps, backup = self.run_api(
            [(b'{"ok": true, "stale": false}\n200', 0)],
            "GET", "/budget/backup")
        self.assertEqual(result,
                         (200, {"ok": True, "stale": False}))
        cap = caps[0]
        self.assertEqual(cap["argv"], ["curl", "-K", "-"])
        self.assertIn(f'url = "{backup.API}/budget/backup"',
                      cap["config"])
        self.assertIn(f"Authorization: Bearer {TOKEN}",
                      cap["config"])
        self.assertIn("Content-Type: application/json",
                      cap["config"])
        self.assertIn("max-time = 180", cap["config"])
        self.assertNotIn(TOKEN, " ".join(cap["argv"]))
        self.assertNotIn("data-binary", cap["config"])

    def test_run_post_body_via_temp_file(self):
        payload = {"requester": "driver/backup.py",
                   "reason": "eyeball"}
        result, caps, _ = self.run_api(
            [(b'{"ok": true}\n200', 0)],
            "POST", "/budget/backup", payload)
        self.assertEqual(result, (200, {"ok": True}))
        self.assertEqual(json.loads(caps[0]["body"]), payload)
        self.assertFalse(os.path.exists(caps[0]["body_path"]))

    def test_error_status_json_returned_not_raised(self):
        result, _, _ = self.run_api(
            [(b'{"error": "nope"}\n500', 0)],
            "GET", "/budget/backup")
        self.assertEqual(result, (500, {"error": "nope"}))

    def test_error_status_empty_body_is_empty_dict(self):
        result, _, _ = self.run_api(
            [(b"\n502", 0)], "GET", "/budget/backup")
        self.assertEqual(result, (502, {}))

    def test_transport_failure_main_exits_4_no_retry(self):
        backup = load_driver("backup")
        captured = []

        def fake_run(argv, **kwargs):
            captured.append(argv)
            return subprocess.CompletedProcess(
                argv, 18, stdout=b'{"ok": tr\n200', stderr=b"")

        transport = backup._api_transport()
        with mock.patch.object(backup, "_token",
                               return_value=TOKEN), \
                mock.patch.object(transport.subprocess, "run",
                                  fake_run):
            self.assertEqual(backup.main(["status"]), 4)
        self.assertEqual(len(captured), 1)

    def test_shared_transport_module_with_switch(self):
        backup = load_driver("backup")
        switch = load_driver("switch")
        self.assertIs(backup._api_transport(),
                      switch._api_transport())


if __name__ == "__main__":
    unittest.main()
