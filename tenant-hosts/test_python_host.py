"""lazy python tenant host: import-on-hit, env partition, hot cap,
idle eviction. run: python3 -m unittest tenant-hosts/test_python_host.py
(from deploy-budget root) or python3 tenant-hosts/test_python_host.py"""
import json, os, sys, tempfile, unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import python_host

TENANT = '''
import json, os
from http.server import BaseHTTPRequestHandler
IMPORTED = True
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _send(self, obj):
        raw = json.dumps(obj).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)
    def do_GET(self):
        self._send({"env": os.environ.get("CASU_ENV"),
                    "token": os.environ.get("TENANT_TOKEN"),
                    "data": os.environ.get("TENANT_DATA_DIR"),
                    "path": self.path})
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length") or 0))
        self._send({"echo": body.decode()})
'''


class LazyPythonHostTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        self.clock = [1000.0]
        tenants = {}
        for name in ("alpha", "beta"):
            mod = root / f"{name}.py"
            mod.write_text(TENANT)
            envs = {}
            for env in ("prod", "preview"):
                secret = root / "secrets" / name / env
                secret.mkdir(parents=True)
                (secret / ".env").write_text(
                    f"TENANT_TOKEN={name}-{env}-secret\n")
                envs[env] = {
                    "data_dir": str(root / "data" / name / env),
                    "secret_dir": str(secret),
                    "env_file": str(secret / ".env"),
                    "vars": {}}
            tenants[name] = {"module": str(mod), "cap_mb": 8,
                             "envs": envs}
        self.cfg = {"host": "test-host", "port": 0, "hot_cap_mb": 75,
                    "idle_ttl_s": 10, "root_dir": str(root),
                    "token_file": str(root / ".deploy-token"),
                    "tenants": tenants}
        (root / ".deploy-token").write_text("tok\n")
        self.host = python_host.LazyHost(
            self.cfg, now_fn=lambda: self.clock[0])

    def tearDown(self):
        self.tmp.cleanup()

    def hit(self, tenant="alpha", env="prod", path=None, method="GET",
            body=b""):
        headers = {"x-casu-tenant": tenant, "x-casu-env": env}
        return self.host.dispatch(
            method, path or f"/{tenant}/thing", headers, body)

    def test_import_on_hit_and_env_partition(self):
        status, _, body = self.hit()
        self.assertEqual(status, 200)
        got = json.loads(body)
        self.assertEqual(got["env"], "prod")
        self.assertEqual(got["token"], "alpha-prod-secret")
        self.assertTrue(got["data"].endswith("data/alpha/prod"))
        # preview instance: separate module, secret, data dir
        status, _, body = self.hit(env="preview")
        got = json.loads(body)
        self.assertEqual(got["token"], "alpha-preview-secret")
        self.assertTrue(got["data"].endswith("data/alpha/preview"))
        # process-global environ never carries tenant secrets
        self.assertNotIn("TENANT_TOKEN", os.environ)
        acct = self.host.accounting()
        resident = {(t["tenant"], t["env"]) for t in acct["tenants"]
                    if t["resident"]}
        self.assertEqual(resident, {("alpha", "prod"),
                                    ("alpha", "preview")})
        self.assertEqual(acct["resident_cap_mb"], 16)

    def test_mismatch_refusals(self):
        # missing assertion
        status, _, _ = self.host.dispatch("GET", "/alpha/x", {}, b"")
        self.assertEqual(status, 403)
        # header tenant != path tenant
        status, _, body = self.host.dispatch(
            "GET", "/beta/x",
            {"x-casu-tenant": "alpha", "x-casu-env": "prod"}, b"")
        self.assertEqual(status, 403)
        self.assertIn(b"does not match", body)
        # undeclared env for tenant: refusal, no prod fallback
        status, _, body = self.hit(env="dev")
        self.assertEqual(status, 403)
        self.assertIn(b"not declared", body)
        # unknown env word
        status, _, _ = self.hit(env="staging")
        self.assertEqual(status, 403)
        # nothing got imported by refused requests
        self.assertEqual(self.host.resident_cap_mb(), 0)

    def test_idle_eviction_and_cold_restart(self):
        self.hit()
        self.clock[0] += 9
        self.assertEqual(self.host.evict_idle(), [])
        self.clock[0] += 2  # past 10s ttl
        self.assertEqual(self.host.evict_idle(), ["alpha/prod"])
        self.assertNotIn("lazy_alpha_prod", sys.modules)
        acct = self.host.accounting()
        alpha = [t for t in acct["tenants"]
                 if t["tenant"] == "alpha" and t["env"] == "prod"][0]
        self.assertFalse(alpha["resident"])
        self.assertEqual(alpha["evictions"], 1)
        self.hit()  # cold again
        alpha = [t for t in self.host.accounting()["tenants"]
                 if t["tenant"] == "alpha" and t["env"] == "prod"][0]
        self.assertEqual(alpha["cold_starts"], 2)

    def test_hot_cap_evicts_coldest_idle(self):
        self.cfg["hot_cap_mb"] = 16
        self.host = python_host.LazyHost(
            self.cfg, now_fn=lambda: self.clock[0])
        self.hit("alpha", "prod")
        self.clock[0] += 1
        self.hit("beta", "prod")
        self.clock[0] += 1
        self.hit("alpha", "preview")  # needs room: alpha/prod coldest
        resident = {(t["tenant"], t["env"])
                    for t in self.host.accounting()["tenants"]
                    if t["resident"]}
        self.assertEqual(resident, {("beta", "prod"),
                                    ("alpha", "preview")})
        self.assertLessEqual(self.host.resident_cap_mb(), 16)

    def test_same_named_siblings_coexist(self):
        # discourse/cads shape: both ship redact.py with different
        # contents; both must stay resident together.
        root = Path(self.tmp.name)
        for name in ("alpha", "beta"):
            sib = root / name / "redact.py"
            sib.parent.mkdir(exist_ok=True)
            sib.write_text(f"WHO = {name!r}\n")
            mod = root / f"{name}_main.py"
            mod.write_text(TENANT.replace(
                "import json, os",
                "import json, os\nfrom redact import WHO").replace(
                'self._send({"env":',
                'self._send({"who": WHO, "env":'))
            self.cfg["tenants"][name]["module"] = str(mod)
            self.cfg["tenants"][name]["siblings"] = [str(sib)]
        self.host = python_host.LazyHost(
            self.cfg, now_fn=lambda: self.clock[0])
        for name in ("alpha", "beta"):
            status, _, body = self.hit(name)
            self.assertEqual(status, 200)
            self.assertEqual(json.loads(body)["who"], name)
        self.assertNotIn("redact", sys.modules)
        resident = {(t["tenant"], t["env"])
                    for t in self.host.accounting()["tenants"]
                    if t["resident"]}
        self.assertEqual(resident, {("alpha", "prod"),
                                    ("beta", "prod")})

    def test_post_body_and_token_and_health(self):
        status, _, body = self.hit(method="POST", body=b"hello")
        self.assertEqual(json.loads(body)["echo"], "hello")
        status, _, body = self.host.dispatch(
            "GET", "/.deploy-token", {}, b"")
        self.assertEqual((status, body), (200, b"tok\n"))
        status, _, body = self.host.dispatch(
            "GET", "/__lazy/health", {}, b"")
        self.assertTrue(json.loads(body)["ok"])


if __name__ == "__main__":
    unittest.main()
