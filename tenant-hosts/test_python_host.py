"""lazy python tenant host: import-on-hit, env partition, hot cap,
idle eviction. run: python3 -m unittest tenant-hosts/test_python_host.py
(from deploy-budget root) or python3 tenant-hosts/test_python_host.py"""
import json, os, sys, tempfile, time, unittest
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


    def test_package_tenant_strip_app_dechunk(self):
        # aohell shape: package with relative imports, root
        # paths mounted under /<tenant> via strip_prefix, app
        # state from app_factory(environ), chunked streaming
        # response dechunked by the buffered host, per-env
        # environ visible in submodule call-time reads.
        root = Path(self.tmp.name)
        tenants = {}
        for env in ("prod", "preview"):
            pkg = root / "gamma" / env / "gammapkg"
            pkg.mkdir(parents=True)
            (pkg / "__init__.py").write_text("")
            (pkg / "helper.py").write_text(
                "import os\n"
                "def who():\n"
                "    return os.environ.get('TENANT_TOKEN')\n")
            (pkg / "service.py").write_text(
                "import json, os\n"
                "from http.server import BaseHTTPRequestHandler\n"
                "from . import helper\n"
                "class App:\n"
                "    def __init__(self, environ):\n"
                "        self.db = environ['GAMMA_DB']\n"
                "def make_app(environ):\n"
                "    return App(environ)\n"
                "class Handler(BaseHTTPRequestHandler):\n"
                "    def log_message(self, *a): pass\n"
                "    def do_GET(self):\n"
                "        body = json.dumps({"
                "'path': self.path, 'db': self.server.app.db, "
                "'token': helper.who(), "
                "'ip': self.client_address[0]}).encode()\n"
                "        self.send_response(200)\n"
                "        self.send_header('Content-Type',"
                " 'application/json')\n"
                "        self.send_header('Transfer-Encoding',"
                " 'chunked')\n"
                "        self.end_headers()\n"
                "        half = len(body) // 2\n"
                "        for part in (body[:half], body[half:]):\n"
                "            self.wfile.write(b'%x\\r\\n' % len(part)"
                " + part + b'\\r\\n')\n"
                "        self.wfile.write(b'0\\r\\n\\r\\n')\n")
        envs = {}
        for env in ("prod", "preview"):
            secret = root / "secrets" / "gamma" / env
            secret.mkdir(parents=True)
            (secret / ".env").write_text(f"TENANT_TOKEN=gamma-{env}\n")
            envs[env] = {
                "data_dir": str(root / "data" / "gamma" / env),
                "secret_dir": str(secret),
                "env_file": str(secret / ".env"),
                "package_dir": str(root / "gamma" / env),
                "vars": {"GAMMA_DB": "{data_dir}/gamma.db"}}
        tenants["gamma"] = {
            "package": "gammapkg", "module": "gammapkg.service",
            "handler": "Handler", "app_factory": "make_app",
            "strip_prefix": "/gamma", "cap_mb": 15, "envs": envs}
        cfg = dict(self.cfg, tenants=tenants)
        host = python_host.LazyHost(cfg, now_fn=lambda: self.clock[0])
        for env in ("prod", "preview"):
            status, hdrs, body = host.dispatch(
                "GET", "/gamma/health?x=1",
                {"x-casu-tenant": "gamma", "x-casu-env": env,
                 "x-forwarded-for": "203.0.113.7, 10.0.0.1"}, b"")
            self.assertEqual(status, 200, body)
            got = json.loads(body)  # dechunked, not chunk frames
            self.assertEqual(got["path"], "/health?x=1")
            self.assertEqual(got["token"], f"gamma-{env}")
            self.assertTrue(got["db"].endswith(f"data/gamma/{env}/gamma.db"))
            self.assertEqual(got["ip"], "203.0.113.7")
            self.assertNotIn("transfer-encoding",
                             [k.lower() for k, _ in hdrs])
        self.assertNotIn("TENANT_TOKEN", os.environ)
        # eviction drops the whole namespaced package
        self.clock[0] += 11
        self.assertEqual(sorted(host.evict_idle()),
                         ["gamma/preview", "gamma/prod"])
        self.assertFalse([n for n in sys.modules
                          if n.startswith("lazy_gamma")])

    def test_hot_cap_admission_waits_for_idle(self):
        # every resident in flight: acquire waits briefly for a
        # release instead of immediate 503 (wave 3b blog flip).
        import threading, time
        self.cfg["hot_cap_mb"] = 16
        self.cfg["admission_wait_s"] = 2
        self.host = python_host.LazyHost(
            self.cfg, now_fn=lambda: self.clock[0])
        held = [self.host.acquire("alpha", "prod"),
                self.host.acquire("beta", "prod")]
        releaser = threading.Timer(
            0.2, lambda: self.host.release(held[0]))
        releaser.start()
        t0 = time.monotonic()
        inst = self.host.acquire("alpha", "preview")
        self.assertGreaterEqual(time.monotonic() - t0, 0.15)
        self.host.release(inst)
        self.host.release(held[1])

    def test_per_env_module_and_siblings(self):
        # blog-web shape: prod/preview are different code trees
        # of one tenant (preview-first deploy), each with its
        # own sibling; env vars still partitioned per instance.
        root = Path(self.tmp.name)
        envs = {}
        for env in ("prod", "preview"):
            tree = root / "delta" / env
            tree.mkdir(parents=True)
            (tree / "render.py").write_text(f"WHO = {env!r}\n")
            (tree / "app.py").write_text(TENANT.replace(
                "import json, os",
                "import json, os\nfrom render import WHO").replace(
                'self._send({"env":',
                'self._send({"who": WHO, "env":'))
            secret = root / "secrets" / "delta" / env
            secret.mkdir(parents=True)
            envs[env] = {
                "data_dir": str(root / "data" / "delta" / env),
                "secret_dir": str(secret),
                "module": str(tree / "app.py"),
                "siblings": [str(tree / "render.py")],
                "vars": {}}
        cfg = dict(self.cfg, tenants={
            "delta": {"cap_mb": 15, "strip_prefix": "/delta",
                      "envs": envs}})
        host = python_host.LazyHost(
            cfg, now_fn=lambda: self.clock[0])
        for env in ("prod", "preview"):
            status, _, body = host.dispatch(
                "GET", "/delta/health",
                {"x-casu-tenant": "delta", "x-casu-env": env},
                b"")
            self.assertEqual(status, 200, body)
            got = json.loads(body)
            self.assertEqual(got["who"], env)
            self.assertEqual(got["env"], env)
            self.assertEqual(got["path"], "/health")

    def test_post_body_and_token_and_health(self):
        status, _, body = self.hit(method="POST", body=b"hello")
        self.assertEqual(json.loads(body)["echo"], "hello")
        status, _, body = self.host.dispatch(
            "GET", "/.deploy-token", {}, b"")
        self.assertEqual((status, body), (200, b"tok\n"))
        status, _, body = self.host.dispatch(
            "GET", "/__lazy/health", {}, b"")
        self.assertTrue(json.loads(body)["ok"])

STREAM_TENANT = '''
import time
from http.server import BaseHTTPRequestHandler
DRAINED = []
class Handler(BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def _chunked(self):
        self.send_response(200)
        self.send_header("Content-Type", "text/html")
        self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
    def _write(self, data):
        self.wfile.write(b"%x\\r\\n" % len(data) + data + b"\\r\\n")
        self.wfile.flush()
    def do_GET(self):
        if self.path == "/stream":
            self._chunked()
            self._write(b"first-")
            time.sleep(0.35)
            # split frame across writes: size line, payload
            # pieces, crlf in separate writes
            self.wfile.write(b"6\\r\\nsec")
            self.wfile.flush()
            time.sleep(0.05)
            self.wfile.write(b"ond\\r")
            self.wfile.flush()
            self.wfile.write(b"\\n0\\r\\n\\r\\n")
            self.wfile.flush()
        elif self.path == "/drain":
            self._chunked()
            try:
                self._write(b"one")
                self._write(b"two")
            except BrokenPipeError:
                DRAINED.append("caught")
            # aohell shape: keep working after disconnect so the
            # generation can canonize, then terminal chunk
            DRAINED.append("finished")
            try:
                self.wfile.write(b"0\\r\\n\\r\\n")
            except BrokenPipeError:
                pass
        elif self.path == "/boom":
            self._chunked()
            self._write(b"partial")
            raise RuntimeError("mid-stream boom")
        elif self.path == "/cl":
            body = b"hello-cl"
            self.send_response(200)
            self.send_header("Content-Type", "text/plain")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
    do_HEAD = do_GET
'''


class StreamingHostTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        mod = root / "streamy.py"
        mod.write_text(STREAM_TENANT)
        envs = {"prod": {"data_dir": str(root / "data"),
                         "secret_dir": str(root / "secrets"),
                         "vars": {}}}
        cfg = {"host": "test-host", "port": 0, "hot_cap_mb": 75,
               "idle_ttl_s": 720, "root_dir": str(root),
               "tenants": {"streamy": {"module": str(mod), "strip_prefix": "/streamy",
                                       "cap_mb": 8,
                                       "envs": envs}}}
        self.host = python_host.LazyHost(cfg)

    def tearDown(self):
        self.tmp.cleanup()

    def stream(self, path, method="GET", on_chunk=None):
        events = []
        t0 = time.monotonic()

        def on_headers(status, hdrs, cl, chunked):
            events.append(("headers", time.monotonic() - t0,
                           status, cl, chunked))

        def chunk(data):
            events.append(("chunk", time.monotonic() - t0, data))
            if on_chunk:
                on_chunk(data)

        self.host.dispatch_stream(
            method, f"/streamy{path}",
            {"x-casu-tenant": "streamy", "x-casu-env": "prod"},
            b"", on_headers, chunk)
        return events

    def test_chunks_arrive_progressively(self):
        events = self.stream("/stream")
        self.assertEqual(events[0][0], "headers")
        self.assertTrue(events[0][4])  # chunked tenant framing
        chunks = [(t, d) for kind, t, d in
                  [(e[0], e[1], e[2]) for e in events[1:]]]
        self.assertEqual(b"".join(d for _, d in chunks),
                         b"first-second")
        # first chunk lands well before the 0.35s tenant sleep
        # ends: progressive, not buffered-whole
        self.assertLess(chunks[0][0], 0.2)
        self.assertGreater(chunks[-1][0], 0.3)

    def test_client_disconnect_drains_tenant(self):
        def gone(data):
            raise BrokenPipeError("client left")
        self.stream("/drain", on_chunk=gone)
        mod = sys.modules["lazy_streamy_prod"]
        self.assertEqual(mod.DRAINED, ["caught", "finished"])

    def test_mid_stream_failure_raises_after_headers(self):
        seen = []
        with self.assertRaises(python_host.TenantStreamError):
            self.stream("/boom",
                        on_chunk=lambda d: seen.append(d))
        self.assertEqual(seen, [b"partial"])
        # buffered form collapses to 502, nothing half-served
        status, _, body = self.host.dispatch(
            "GET", "/streamy/boom",
            {"x-casu-tenant": "streamy", "x-casu-env": "prod"},
            b"")
        self.assertEqual(status, 502)
        self.assertIn(b"mid-stream", body)

    def test_content_length_and_head(self):
        events = self.stream("/cl")
        self.assertEqual(events[0][3], 8)
        self.assertEqual(events[1][2], b"hello-cl")
        events = self.stream("/cl", method="HEAD")
        self.assertEqual(events[0][3], 8)
        self.assertEqual(len(events), 1)  # no body forwarded


ASGI_TENANT = '''
import asyncio, json, os
STATE = {"startup": 0, "shutdown": 0, "disconnect": 0}
async def app(scope, receive, send):
    if scope["type"] == "lifespan":
        while True:
            msg = await receive()
            if msg["type"] == "lifespan.startup":
                if os.environ.get("TENANT_TOKEN") == "bad-startup":
                    await send({"type": "lifespan.startup.failed",
                                "message": "nope"})
                else:
                    STATE["startup"] += 1
                    await send({"type": "lifespan.startup.complete"})
            elif msg["type"] == "lifespan.shutdown":
                STATE["shutdown"] += 1
                await send({"type": "lifespan.shutdown.complete"})
                return
    body = b""
    while True:
        msg = await receive()
        if msg["type"] == "http.disconnect":
            STATE["disconnect"] += 1
            return
        body += msg.get("body") or b""
        if not msg.get("more_body"):
            break
    if scope["path"] == "/echo":
        raw = json.dumps({
            "env": os.environ.get("CASU_ENV"),
            "token": os.environ.get("TENANT_TOKEN"),
            "startup": STATE["startup"],
            "method": scope["method"],
            "query": scope["query_string"].decode(),
            "body": body.decode()}).encode()
        await send({"type": "http.response.start", "status": 200,
                    "headers": [(b"content-type", b"application/json"),
                                (b"content-length",
                                 str(len(raw)).encode())]})
        await send({"type": "http.response.body", "body": raw})
    elif scope["path"] == "/stream":
        await send({"type": "http.response.start", "status": 200,
                    "headers": [(b"content-type", b"text/plain")]})
        await send({"type": "http.response.body", "body": b"first-",
                    "more_body": True})
        await asyncio.sleep(0.3)
        await send({"type": "http.response.body", "body": b"second"})
    elif scope["path"] == "/boom":
        await send({"type": "http.response.start", "status": 200,
                    "headers": [(b"content-type", b"text/plain")]})
        await send({"type": "http.response.body", "body": b"partial",
                    "more_body": True})
        raise RuntimeError("asgi mid-stream boom")
'''


class AsgiHostTest(unittest.TestCase):
    # tasks shape: fastapi-style app attr, lifespan startup
    # before first hit, per-env environ partition, streaming
    # body, one loop thread per instance evicted with it.
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        root = Path(self.tmp.name)
        mod = root / "asgi_app.py"
        mod.write_text(ASGI_TENANT)
        envs = {}
        for env in ("prod", "preview"):
            secret = root / "secrets" / env
            secret.mkdir(parents=True)
            (secret / ".env").write_text(
                f"TENANT_TOKEN=asgi-{env}-secret\n")
            envs[env] = {"data_dir": str(root / "data" / env),
                         "secret_dir": str(secret),
                         "env_file": str(secret / ".env"),
                         "vars": {}}
        cfg = {"host": "test-host", "port": 0, "hot_cap_mb": 75,
               "idle_ttl_s": 10, "root_dir": str(root),
               "tenants": {"asgi": {"module": str(mod),
                                    "asgi_app": "app",
                                    "strip_prefix": "/asgi",
                                    "cap_mb": 12, "envs": envs}}}
        self.clock = [1000.0]
        self.host = python_host.LazyHost(
            cfg, now_fn=lambda: self.clock[0])

    def tearDown(self):
        self.clock[0] += 100
        self.host.evict_idle()
        self.tmp.cleanup()

    def hit(self, env="prod", path="/asgi/echo?x=1", method="POST",
            body=b"hello"):
        return self.host.dispatch(
            method, path,
            {"x-casu-tenant": "asgi", "x-casu-env": env}, body)

    def test_lifespan_and_env_partition(self):
        status, _, body = self.hit()
        self.assertEqual(status, 200, body)
        got = json.loads(body)
        self.assertEqual(got["token"], "asgi-prod-secret")
        self.assertEqual(got["startup"], 1)  # ran at import
        self.assertEqual(got["body"], "hello")
        self.assertEqual(got["query"], "x=1")
        status, _, body = self.hit(env="preview")
        got = json.loads(body)
        self.assertEqual(got["token"], "asgi-preview-secret")
        self.assertEqual(got["env"], "preview")
        self.assertNotIn("TENANT_TOKEN", os.environ)
        # separate loop threads per instance
        insts = [self.host.instances[("asgi", e)]
                 for e in ("prod", "preview")]
        self.assertTrue(all(i.loop_thread.is_alive()
                            for i in insts))
        self.assertIsNot(insts[0].loop, insts[1].loop)

    def test_streaming_and_mid_stream_failure(self):
        events = []
        t0 = time.monotonic()
        self.host.dispatch_stream(
            "GET", "/asgi/stream",
            {"x-casu-tenant": "asgi", "x-casu-env": "prod"}, b"",
            lambda s, h, cl, ch: events.append(("h", s, cl, ch)),
            lambda d: events.append(
                ("c", round(time.monotonic() - t0, 2), d)))
        self.assertEqual(events[0], ("h", 200, None, True))
        chunks = [(t, d) for _, t, d in events[1:]]
        self.assertEqual(b"".join(d for _, d in chunks),
                         b"first-second")
        self.assertLess(chunks[0][0], 0.2)  # progressive
        status, _, body = self.hit(path="/asgi/boom",
                                   method="GET", body=b"")
        self.assertEqual(status, 502)
        self.assertIn(b"mid-stream", body)

    def test_disconnect_and_eviction_shutdown(self):
        self.hit()
        inst = self.host.instances[("asgi", "prod")]
        mod = sys.modules["lazy_asgi_prod"]
        def gone(data):
            raise BrokenPipeError("client left")
        with self.assertRaises(BrokenPipeError):
            self.host.dispatch_stream(
                "GET", "/asgi/stream",
                {"x-casu-tenant": "asgi", "x-casu-env": "prod"},
                b"", lambda *a: None, gone)
        self.clock[0] += 11
        self.assertEqual(self.host.evict_idle(), ["asgi/prod"])
        self.assertEqual(mod.STATE["shutdown"], 1)
        self.assertFalse(inst.loop_thread)
        self.assertNotIn("lazy_asgi_prod", sys.modules)
        # cold restart re-runs lifespan on a fresh loop
        status, _, body = self.hit()
        self.assertEqual(json.loads(body)["startup"], 1)

    def test_startup_failure_refuses(self):
        root = Path(self.tmp.name)
        secret = root / "secrets" / "prod"
        (secret / ".env").write_text("TENANT_TOKEN=bad-startup\n")
        status, _, body = self.hit()
        self.assertEqual(status, 502)
        self.assertIn(b"asgi startup failed", body)
        self.assertEqual(self.host.resident_cap_mb(), 0)
        self.assertNotIn("lazy_asgi_prod", sys.modules)


if __name__ == "__main__":
    unittest.main()
