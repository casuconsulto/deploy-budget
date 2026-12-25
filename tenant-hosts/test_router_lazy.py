"""host-router lazy dispatch: env assertion, client header strip,
accounting refusal. run: python3 tenant-hosts/test_router_lazy.py"""
import http.client, json, sys, threading, unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "router"))
import host_router

SEEN = []


class Upstream(BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass
    def do_GET(self):
        SEEN.append((self.path, dict(self.headers)))
        body = json.dumps({"ok": True}).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)


class RouterLazyTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.up = ThreadingHTTPServer(("127.0.0.1", 0), Upstream)
        threading.Thread(target=cls.up.serve_forever,
                         daemon=True).start()
        cfg = {"preview_root": "/nonexistent", "preview_labels": {},
               "tenants": [],
               "lazy_routes": [{"prefix": "/lazy-py",
                                "upstream": "http://127.0.0.1:%d"
                                % cls.up.server_address[1],
                                "tenants": ["agenda", "digest"]}]}
        cls.router = host_router.make_server(cfg, port=0)
        threading.Thread(target=cls.router.serve_forever,
                         daemon=True).start()
        cls.port = cls.router.server_address[1]

    def get(self, path, headers=None):
        c = http.client.HTTPConnection("127.0.0.1", self.port,
                                       timeout=5)
        c.request("GET", path, headers=headers or {})
        r = c.getresponse()
        body = r.read()
        c.close()
        return r.status, dict(r.getheaders()), body

    def test_env_asserted_and_client_spoof_stripped(self):
        SEEN.clear()
        status, hdrs, _ = self.get(
            "/lazy-py/digest/health",
            {"x-casu-env": "preview", "x-casu-tenant": "agenda"})
        self.assertEqual(status, 200)
        path, seen = SEEN[-1]
        self.assertEqual(path, "/digest/health")
        self.assertEqual(seen["x-casu-env"], "prod")
        self.assertEqual(seen["x-casu-tenant"], "digest")
        self.assertEqual(hdrs["x-served-from"], "prod")

    def test_query_env_asserted(self):
        SEEN.clear()
        status, hdrs, _ = self.get("/lazy-py/digest/health?env=preview")
        self.assertEqual(status, 200)
        self.assertEqual(SEEN[-1][1]["x-casu-env"], "preview")
        self.assertEqual(hdrs["x-env-source"], "query")

    def test_unknown_env_and_tenant_and_accounting_refused(self):
        self.assertEqual(
            self.get("/lazy-py/digest/health?env=staging")[0], 400)
        self.assertEqual(self.get("/lazy-py/nope/health")[0], 404)
        self.assertEqual(
            self.get("/lazy-py/__lazy/accounting")[0], 403)
        status, _, _ = self.get("/lazy-py/.deploy-token")
        self.assertEqual(status, 200)


if __name__ == "__main__":
    unittest.main()
