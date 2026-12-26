"""host-router lazy dispatch: env assertion, client header strip,
accounting refusal; wave 3b canonical host dispatch (fn prod
forced + ?env stripped, ssr shell, statics, redirects).
run: python3 tenant-hosts/test_router_lazy.py"""
import http.client, json, os, sys, tempfile, threading, time, unittest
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
        if self.path.startswith("/player/radio.mp3"):
            self.send_response(200)
            self.send_header("Content-Type", "audio/mpeg")
            self.end_headers()
            self.wfile.write(b"frame1;"); self.wfile.flush()
            time.sleep(0.2)
            self.wfile.write(b"frame2;"); self.wfile.flush()
            return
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
        up = "http://127.0.0.1:%d" % cls.up.server_address[1]
        cls.statics = tempfile.mkdtemp()
        os.makedirs(os.path.join(cls.statics, "assets"))
        with open(os.path.join(cls.statics, "assets", "x.css"),
                  "w") as f:
            f.write("body{}")
        with open(os.path.join(cls.statics, "index.html"), "w") as f:
            f.write("<title>shell</title>")
        cfg = {"preview_root": "/nonexistent", "preview_labels": {},
               "tenants": [],
               "lazy_routes": [{"prefix": "/lazy-py",
                                "upstream": up,
                                "tenants": ["agenda", "digest"]},
                               {"prefix": "/lazy-node",
                                "upstream": up,
                                "tenants": ["player"],
                                "streaming_paths":
                                    ["/player/radio.mp3"]}],
               "host_tenants": [
                   {"host": "rng.example", "tenant": "rng",
                    "lazy_upstream": up,
                    "fn_prefixes": ["/api/", "/s/"],
                    "shell_ssr": "rng", "shell_upstream": up,
                    "direct_query_redirect": {
                        "param": "direct", "value": "1",
                        "to": "/api/direct"}},
                   {"host": "daily.example", "tenant": "daily",
                    "lazy_upstream": up,
                    "fn_prefixes": ["/cad-pems/"],
                    "fn_exact": ["/", "/cad-pems"],
                    "shell_static_root": cls.statics},
                   {"host": "dash.example", "tenant": "dashboard",
                    "lazy_upstream": up, "fn_prefixes": ["/api/"],
                    "shell_ssr": "dashboard", "shell_upstream": up,
                    "statics": [{"prefixes": ["/assets/"],
                                 "root": cls.statics}]}]}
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

    def test_host_fn_prod_forced_env_stripped(self):
        SEEN.clear()
        status, hdrs, _ = self.get(
            "/api/generate?seed=42&env=preview",
            {"Host": "rng.example", "x-casu-env": "preview"})
        self.assertEqual(status, 200)
        path, seen = SEEN[-1]
        self.assertEqual(path, "/rng/api/generate?seed=42")
        self.assertEqual(seen["x-casu-tenant"], "rng")
        self.assertEqual(seen["x-casu-env"], "prod")
        self.assertEqual(hdrs["x-env-source"], "host")

    def test_host_shell_ssr_and_direct_redirect(self):
        SEEN.clear()
        status, _, _ = self.get("/page?x=1", {"Host": "rng.example"})
        self.assertEqual(status, 200)
        self.assertEqual(SEEN[-1][0], "/ssr/rng/page?x=1")
        status, hdrs, _ = self.get("/?direct=1",
                                   {"Host": "rng.example"})
        self.assertEqual(status, 302)
        self.assertEqual(hdrs["Location"], "/api/direct?direct=1")

    def test_host_daily_root_fn_static_else(self):
        SEEN.clear()
        status, _, _ = self.get("/", {"Host": "daily.example"})
        self.assertEqual(status, 200)
        self.assertEqual(SEEN[-1][0], "/daily/")
        status, _, body = self.get("/index.html",
                                   {"Host": "daily.example"})
        self.assertEqual(status, 200)
        self.assertIn(b"shell", body)
        self.assertEqual(
            self.get("/nope.png", {"Host": "daily.example"})[0], 404)
        self.assertEqual(
            self.get("/../etc/passwd",
                      {"Host": "daily.example"})[0], 404)

    def test_lazy_streaming_passthrough(self):
        # wave 3b player radio: chunked passthrough, env
        # asserted, body arrives whole despite upstream delay.
        SEEN.clear()
        c = http.client.HTTPConnection("127.0.0.1", self.port,
                                       timeout=5)
        c.request("GET", "/lazy-node/player/radio.mp3")
        r = c.getresponse()
        self.assertEqual(r.status, 200)
        self.assertEqual(r.getheader("Content-Type"), "audio/mpeg")
        self.assertEqual(r.getheader("x-router"), "host-router")
        first = r.read1(64)
        self.assertIn(b"frame1;", first)
        rest = r.read()
        self.assertIn(b"frame2;", rest)
        c.close()
        self.assertEqual(SEEN[-1][1]["x-casu-tenant"], "player")
        self.assertEqual(SEEN[-1][1]["x-casu-env"], "prod")

    def test_host_statics_before_shell(self):
        SEEN.clear()
        status, hdrs, body = self.get("/assets/x.css",
                                      {"Host": "dash.example"})
        self.assertEqual(status, 200)
        self.assertIn(b"body{}", body)
        self.assertEqual(SEEN, [])


if __name__ == "__main__":
    unittest.main()
