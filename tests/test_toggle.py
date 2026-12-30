"""prod/preview toggle tests — switch state, mode resolution,
badge injection, ssr router serving + fail-open, switch api auth
+ ledger audit.

run: python3 -m unittest discover -s tests -v
(stdlib only; in-process servers on ephemeral ports: the budget
service itself + a stub preview origin. prod content is a real
ingest bundle activated in the temp store.)
"""

import hashlib
import io
import json
import os
import sys
import tarfile
import tempfile
import threading
import unittest
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = os.path.join(os.path.dirname(__file__), "..")
sys.path.insert(0, os.path.join(ROOT, "service"))
import app  # noqa: E402
import ingest  # noqa: E402
import toggle  # noqa: E402

TOKEN = "test-token"


def bundle_bytes(files, project="rng"):
    manifest = {
        "form": 1, "project": project, "commit": "abc1234",
        "built_at": "2026-12-12T14:00:00-06:00", "kind": "assets",
        "files": [{"path": p,
                   "sha256": hashlib.sha256(d).hexdigest(),
                   "bytes": len(d)}
                  for p, d in sorted(files.items())],
        "entrypoints": {}, "verify": [],
        "provenance": {
            "requester": "test-chat", "reason_what": "rng prod",
            "reason_why_now": "toggle prototype",
            "tests": {"suite": "toggle", "passed": 1, "failed": 0}},
    }
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tar:
        for path, data in {"manifest.json":
                           json.dumps(manifest).encode(),
                           **files}.items():
            info = tarfile.TarInfo(path)
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


class PreviewStub(BaseHTTPRequestHandler):
    """Stand-in for rng.preview.casuconsulto.click: marked html,
    noindex header, its own deploy token, one asset."""
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_GET(self):
        routes = {
            "/": (200, "text/html; charset=utf-8",
                  b"<html><body>preview build</body></html>"),
            "/.deploy-token": (200, "text/plain",
                               b"token=rng-previewtoken\n"),
            "/assets/app.js": (200, "text/javascript",
                               b"console.log('preview')"),
            "/assets/index-B5uJnMn8.js": (
                200, "text/javascript",
                b"console.log('preview hashed')"),
        }
        if self.path.startswith("/runtime"):
            # runtime renderer stand-in: marker names the registry
            # variant the router asked for; header must pass through
            reg = "preview" if "registry=preview" in self.path else "prod"
            fmt = "json" if "format=json" in self.path else "html"
            body = (b'{"runtime": "' + reg.encode() + b'"}'
                    if fmt == "json" else
                    b"<html><body>runtime " + reg.encode()
                    + b"</body></html>")
            self.send_response(200)
            self.send_header("Content-Type",
                             "application/json" if fmt == "json"
                             else "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.send_header("X-Hub-Runtime", "registry")
            self.end_headers()
            self.wfile.write(body)
            return
        status, ctype, body = routes.get(
            self.path.split("?")[0],
            (404, "text/html", b"<html><body>nope</body></html>"))
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("X-Robots-Tag", "noindex, nofollow")
        self.end_headers()
        self.wfile.write(body)


class ToggleCase(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.db = os.path.join(cls.tmp, "budget.db")
        os.environ["BUDGET_DB"] = cls.db
        os.environ["BUDGET_TOKEN"] = TOKEN
        os.environ["INGEST_ROOT"] = os.path.join(cls.tmp, "ingest")
        cls.preview = ThreadingHTTPServer(("127.0.0.1", 0),
                                          PreviewStub)
        threading.Thread(target=cls.preview.serve_forever,
                         daemon=True).start()
        preview_origin = ("http://127.0.0.1:"
                          f"{cls.preview.server_address[1]}")
        config = {"projects": {
            "rng": {"canonical_host": "rng.casuconsulto.click",
                    "preview_origin": preview_origin,
                    "prod_bundle": "rng"},
            "dead": {"canonical_host": "dead.casuconsulto.click",
                     "preview_origin": "http://127.0.0.1:1",
                     "prod_bundle": "rng"},
            "hubrt": {"canonical_host": "casuconsulto.click",
                      "preview_origin": preview_origin,
                      "prod_bundle": "rng",
                      "runtime": {
                          "paths": ["/", "/hub.json"],
                          "preview_url": preview_origin
                          + "/runtime?registry=preview",
                          "prod_url": preview_origin
                          + "/runtime?registry=prod"}},
            "hubdead": {"canonical_host": "casuconsulto.click",
                        "preview_origin": preview_origin,
                        "prod_bundle": "rng",
                        "runtime": {
                            "paths": ["/"],
                            "preview_url": "http://127.0.0.1:1/runtime",
                            "prod_url": "http://127.0.0.1:1/runtime"}},
            "corner": {"canonical_host":
                       "tacitus.casuconsulto.click",
                       "preview_origin": preview_origin,
                       "prod_bundle": "rng",
                       "not_found": "404.html"},
            "mw": {"canonical_host": "mw.casuconsulto.click",
                   "preview_origin": "http://127.0.0.1:1",
                   "prod_bundle": None,
                   "prod_fallback_url":
                       "https://mw.casuconsulto.click"}}}
        cls.config_path = os.path.join(cls.tmp, "ssr-projects.json")
        with open(cls.config_path, "w") as fh:
            json.dump(config, fh)
        os.environ["SSR_PROJECTS_FILE"] = cls.config_path
        # prod bundle: real ingest submit + activate
        conn = app.connect()
        root = ingest.ingest_root(cls.db)
        result = ingest.submit(conn, root, "rng", bundle_bytes({
            "index.html": b"<html><body>prod rng</body></html>",
            "404.html": b"<html><body>no such room</body></html>",
            "view.html": b"<html><body>prod view</body></html>",
            "sub/index.html": b"<html><body>prod sub</body></html>",
            ".deploy-token": b"token=rng-prodtoken\n",
            ".well-known/security.txt": b"Contact: mailto:x@y.z\n",
            "assets/app.js": b"console.log('prod')",
            "assets/index-B5uJnMn8.js": b"console.log('hashed')",
            "assets/data.json": b'{"rows": []}',
            "assets/og-image.png": b"\x89PNGfake",
            "assets/fonts/symbols-regular.woff2": b"wOF2fake"}))
        ingest.activate(conn, root, "rng", result["bundle_id"],
                        lambda fields, at: 1)
        conn.close()
        cls.server = ThreadingHTTPServer(("127.0.0.1", 0),
                                         app.Handler)
        threading.Thread(target=cls.server.serve_forever,
                         daemon=True).start()
        cls.base = f"http://127.0.0.1:{cls.server.server_address[1]}"

    @classmethod
    def tearDownClass(cls):
        cls.server.shutdown()
        cls.preview.shutdown()

    def setUp(self):
        conn = app.connect()
        conn.execute("DELETE FROM env_switches")
        conn.commit()
        conn.close()

    def get(self, path, headers=None):
        req = urllib.request.Request(self.base + path,
                                     headers=headers or {})
        try:
            with urllib.request.urlopen(req) as resp:
                return resp.status, resp.headers, resp.read()
        except urllib.error.HTTPError as exc:
            return exc.code, exc.headers, exc.read()

    def flip(self, slug, mode, auth=True, **over):
        payload = {"mode": mode, "reason": "test flip",
                   "updated_by": "test-chat", **over}
        req = urllib.request.Request(
            f"{self.base}/budget/switch/{slug}",
            data=json.dumps(payload).encode(), method="POST",
            headers={"Content-Type": "application/json",
                     **({"Authorization": f"Bearer {TOKEN}"}
                        if auth else {})})
        try:
            with urllib.request.urlopen(req) as resp:
                return resp.status, json.loads(resp.read())
        except urllib.error.HTTPError as exc:
            return exc.code, json.loads(exc.read())


class TestModeResolution(unittest.TestCase):
    def test_query_beats_cookie_beats_switch(self):
        mode, cookie, source = toggle.resolve_mode(
            "rng", "prod", {"env": ["preview"]},
            "casu-env-rng=prod")
        self.assertEqual((mode, source), ("preview", "query"))
        self.assertIn("casu-env-rng=preview", cookie)
        mode, cookie, source = toggle.resolve_mode(
            "rng", "prod", {}, "casu-env-rng=preview")
        self.assertEqual((mode, source, cookie),
                         ("preview", "cookie", None))
        mode, _, source = toggle.resolve_mode("rng", "preview",
                                              {}, "")
        self.assertEqual((mode, source), ("preview", "switch"))

    def test_clear_drops_cookie(self):
        mode, cookie, _ = toggle.resolve_mode(
            "rng", "preview", {"env": ["clear"]},
            "casu-env-rng=prod")
        self.assertEqual(mode, "preview")
        self.assertIn("Max-Age=0", cookie)

    def test_dev_aliases_mean_preview(self):
        # oz dec 13 2026: ?env=preview|dev|development are the
        # same override; cookie always stores canonical preview.
        for spelling in ("preview", "dev", "development"):
            mode, cookie, source = toggle.resolve_mode(
                "rng", "prod", {"env": [spelling]}, "")
            self.assertEqual((mode, source), ("preview", "query"))
            self.assertIn("casu-env-rng=preview", cookie)
        for spelling in ("dev", "development"):
            mode, cookie, source = toggle.resolve_mode(
                "rng", "prod", {}, f"casu-env-rng={spelling}")
            self.assertEqual((mode, source, cookie),
                             ("preview", "cookie", None))

    def test_invalid_env_ignored(self):
        mode, cookie, source = toggle.resolve_mode(
            "rng", "prod", {"env": ["staging"]}, "")
        self.assertEqual((mode, cookie, source),
                         ("prod", None, "switch"))

    def test_badge_fixed_bottom_right_out_of_flow(self):
        # oz dec 13 2026: pill always visible, never adds scroll
        self.assertIn(b"position:fixed", toggle.BADGE_HTML.encode())
        self.assertIn(b"right:max(10px,env(safe-area-inset-right))",
                      toggle.BADGE_HTML.encode())
        self.assertIn(b"bottom:max(10px,env(safe-area-inset-bottom))",
                      toggle.BADGE_HTML.encode())
        self.assertNotIn(b"left:", toggle.BADGE_HTML.encode())

    def test_badge_injection_idempotent(self):
        html = b"<html><body>x</body></html>"
        once = toggle.inject_badge(html)
        self.assertIn(b"casu-preview-badge", once)
        self.assertTrue(once.endswith(b"</body></html>"))
        self.assertEqual(toggle.inject_badge(once), once)
        self.assertIn(b"casu-preview-badge",
                      toggle.inject_badge(b"no body tag"))
        # user-facing wording is development, identifiers stay
        # preview (oz dec 13 2026).
        self.assertIn(b">(under development)</a>", once)
        self.assertNotIn(b">preview</a>", once)


class TestSsrRouter(ToggleCase):
    def test_prod_by_default_no_badge(self):
        status, headers, body = self.get("/ssr/rng/")
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-Served-From"], "prod")
        self.assertIn(b"prod rng", body)
        self.assertNotIn(b"casu-preview-badge", body)
        self.assertIsNone(headers.get("X-Robots-Tag"))
        # badge cookie: page pills key on <slug>-env-mode
        # (ai-or-nah pill shows unless env-mode=prod)
        cookies = headers.get_all("Set-Cookie") or []
        self.assertTrue(any("rng-env-mode=prod" in c
                            for c in cookies), cookies)

    def test_switch_preview_badge_no_noindex(self):
        self.flip("rng", "preview")
        status, headers, body = self.get("/ssr/rng/")
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-Served-From"], "preview")
        self.assertIn(b"preview build", body)
        self.assertIn(b"casu-preview-badge", body)
        self.assertIsNone(headers.get("X-Robots-Tag"))
        cookies = headers.get_all("Set-Cookie") or []
        self.assertTrue(any("rng-env-mode=preview" in c
                            for c in cookies), cookies)

    def test_env_override_and_cookie(self):
        status, headers, body = self.get("/ssr/rng/?env=preview")
        self.assertEqual(headers["X-Served-From"], "preview")
        self.assertIn("casu-env-rng=preview",
                      headers["Set-Cookie"])
        # cookie sticks without the query
        _, headers, _ = self.get(
            "/ssr/rng/", {"Cookie": "casu-env-rng=preview"})
        self.assertEqual(headers["X-Served-From"], "preview")
        self.assertEqual(headers["X-Env-Source"], "cookie")
        # override beats a preview switch, clear restores it
        self.flip("rng", "preview")
        _, headers, body = self.get("/ssr/rng/?env=prod")
        self.assertEqual(headers["X-Served-From"], "prod")
        self.assertIn(b"prod rng", body)
        _, headers, _ = self.get(
            "/ssr/rng/?env=clear",
            {"Cookie": "casu-env-rng=prod"})
        self.assertEqual(headers["X-Served-From"], "preview")
        self.assertIn("Max-Age=0", headers["Set-Cookie"])

    def test_assets_pass_through_no_badge(self):
        self.flip("rng", "preview")
        status, headers, body = self.get("/ssr/rng/assets/app.js")
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-Served-From"], "preview")
        self.assertNotIn(b"casu-preview-badge", body)

    def test_token_matches_served_surface(self):
        _, headers, body = self.get("/ssr/rng/.deploy-token")
        self.assertIn(b"rng-prodtoken", body)
        self.flip("rng", "preview")
        _, headers, body = self.get("/ssr/rng/.deploy-token")
        self.assertEqual(headers["X-Served-From"], "preview")
        self.assertIn(b"rng-previewtoken", body)

    def test_fail_open_to_prod(self):
        self.flip("dead", "preview")
        status, headers, body = self.get("/ssr/dead/")
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-Served-From"], "prod-fallback")
        self.assertIn(b"prod rng", body)
        self.assertNotIn(b"casu-preview-badge", body)

    def test_runtime_path_both_modes(self):
        # oz dec 13 17:12: hub runtime-rendered from registry.
        # prod mode asks runtime for prod registry, no badge;
        # dev asks preview registry, badge injected.
        status, headers, body = self.get("/ssr/hubrt/")
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-Served-From"], "prod")
        self.assertEqual(headers.get("X-Hub-Runtime"), "registry")
        self.assertIn(b"runtime prod", body)
        self.assertNotIn(b"casu-preview-badge", body)
        self.flip("hubrt", "preview")
        status, headers, body = self.get("/ssr/hubrt/")
        self.assertEqual(headers["X-Served-From"], "preview")
        self.assertIn(b"runtime preview", body)
        self.assertIn(b"casu-preview-badge", body)

    def test_runtime_twin_format(self):
        status, headers, body = self.get("/ssr/hubrt/hub.json")
        self.assertEqual(status, 200)
        self.assertIn(b'"runtime": "prod"', body)
        self.assertIn("application/json", headers["Content-Type"])

    def test_runtime_non_runtime_path_unchanged(self):
        self.flip("hubrt", "preview")
        _, _, body = self.get("/ssr/hubrt/assets/app.js")
        self.assertIn(b"preview", body)
        self.assertNotIn(b"runtime", body)

    def test_runtime_dead_fails_open_static(self):
        # renderer unreachable: existing surfaces, never blank
        status, headers, body = self.get("/ssr/hubdead/")
        self.assertEqual(status, 200)
        self.assertIn(b"prod rng", body)
        self.flip("hubdead", "preview")
        status, headers, body = self.get("/ssr/hubdead/")
        self.assertEqual(status, 200)
        self.assertIn(b"preview build", body)

    def test_unknown_slug_404(self):
        status, headers, _ = self.get("/ssr/nope/")
        self.assertEqual(status, 404)
        self.assertEqual(headers["X-Served-From"], "prod")

    def test_prod_subdir_index(self):
        # multi-page static bundles (hub): /sub/ and /sub serve
        # sub/index.html in prod mode, not the root spa fallback
        for path in ("/ssr/rng/sub/", "/ssr/rng/sub"):
            status, headers, body = self.get(path)
            self.assertEqual(status, 200, path)
            self.assertEqual(headers["X-Served-From"], "prod")
            self.assertIn(b"prod sub", body, path)
        # unknown extensionless path still falls back to root
        status, _, body = self.get("/ssr/rng/no-such-page")
        self.assertEqual(status, 200)
        self.assertIn(b"prod rng", body)

    def test_not_found_opt_out(self):
        # not_found project (tacitus corner): unknown paths are
        # honest 404s with the bundle's 404 page, never the
        # root spa fallback; known paths unchanged. rng (no
        # opt-out) keeps the fallback, asserted above.
        for path in ("/ssr/corner/no-such-page",
                     "/ssr/corner/nope/",
                     "/ssr/corner/missing.html"):
            status, headers, body = self.get(path)
            self.assertEqual(status, 404, path)
            self.assertIn(b"no such room", body, path)
            self.assertEqual(headers["X-Served-From"], "prod")
        for path, marker in (("/ssr/corner/", b"prod rng"),
                             ("/ssr/corner/view", b"prod view"),
                             ("/ssr/corner/sub/", b"prod sub"),
                             ("/ssr/corner/404.html",
                              b"no such room")):
            status, _, body = self.get(path)
            self.assertEqual(status, 200, path)
            self.assertIn(marker, body, path)

    def test_prod_extensionless_html(self):
        # dashboard /view -> view.html in the bundle, not the
        # gated root index (dec 19 2026)
        status, headers, body = self.get("/ssr/rng/view")
        self.assertEqual(status, 200)
        self.assertEqual(headers["X-Served-From"], "prod")
        self.assertIn(b"prod view", body)


class TestCaching(ToggleCase):
    """egress audit dec 22 2026: etag/304 + cache tiers +
    scanner-probe 404s (shells were answering .git/config)."""

    def test_html_no_cache_etag_304_flip_still_instant(self):
        status, headers, body = self.get("/ssr/rng/")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-cache")
        etag = headers["ETag"]
        self.assertTrue(etag)
        status, headers, body = self.get(
            "/ssr/rng/", {"If-None-Match": etag})
        self.assertEqual(status, 304)
        self.assertEqual(body, b"")
        # a flip changes the body, so the cached etag misses
        # and the new surface serves in full on the next load
        self.flip("rng", "preview")
        status, headers, body = self.get(
            "/ssr/rng/", {"If-None-Match": etag})
        self.assertEqual(status, 200)
        self.assertIn(b"preview build", body)

    def test_asset_tiers_prod(self):
        cases = {
            "/ssr/rng/assets/fonts/symbols-regular.woff2":
                "public, max-age=604800, must-revalidate",
            "/ssr/rng/assets/og-image.png":
                "public, max-age=86400, must-revalidate",
            "/ssr/rng/assets/index-B5uJnMn8.js":
                "public, max-age=31536000, immutable",
            "/ssr/rng/assets/app.js":
                "public, max-age=60, must-revalidate",
            "/ssr/rng/assets/data.json":
                "public, max-age=60, must-revalidate",
        }
        for path, cache in cases.items():
            status, headers, body = self.get(path)
            self.assertEqual(status, 200, path)
            self.assertEqual(headers["Cache-Control"], cache, path)
            self.assertTrue(headers["ETag"], path)
            status, _, body = self.get(
                path, {"If-None-Match": headers["ETag"]})
            self.assertEqual(status, 304, path)
            self.assertEqual(body, b"", path)

    def test_preview_assets_cap_short_except_hashed(self):
        self.flip("rng", "preview")
        status, headers, _ = self.get("/ssr/rng/assets/app.js")
        self.assertEqual(
            headers["Cache-Control"],
            "public, max-age=60, must-revalidate")
        self.assertTrue(headers["ETag"])
        status, headers, _ = self.get(
            "/ssr/rng/assets/index-B5uJnMn8.js")
        self.assertEqual(
            headers["Cache-Control"],
            "public, max-age=31536000, immutable")

    def test_token_never_caches(self):
        status, headers, body = self.get("/ssr/rng/.deploy-token")
        self.assertEqual(status, 200)
        self.assertEqual(headers["Cache-Control"], "no-store")
        self.assertIsNone(headers.get("ETag"))

    def test_probe_paths_404_no_shell(self):
        for path in ("/ssr/rng/.git/config", "/ssr/rng/.env",
                     "/ssr/rng/@vite/client",
                     "/ssr/rng/app/@id/__vite-browser-external:x",
                     "/ssr/rng/.well-known/openid-configuration"):
            status, _, body = self.get(path)
            self.assertEqual(status, 404, path)
            self.assertNotIn(b"prod rng", body, path)
        # exact bundle dotfiles still serve
        status, _, body = self.get(
            "/ssr/rng/.well-known/security.txt")
        self.assertEqual(status, 200)
        self.assertIn(b"Contact:", body)
        # preview mode: probes 404 at the router, token exempt
        self.flip("rng", "preview")
        for path in ("/ssr/rng/.git/config",
                     "/ssr/rng/@vite/client"):
            status, _, body = self.get(path)
            self.assertEqual(status, 404, path)
            self.assertNotIn(b"preview build", body, path)
        status, _, body = self.get("/ssr/rng/.deploy-token")
        self.assertEqual(status, 200)
        self.assertIn(b"rng-previewtoken", body)

    def test_ingest_active_tiers(self):
        path = ("/ingest/rng/active/assets/fonts/"
                "symbols-regular.woff2")
        status, headers, _ = self.get(path)
        self.assertEqual(status, 200)
        self.assertEqual(
            headers["Cache-Control"],
            "public, max-age=604800, must-revalidate")
        status, _, body = self.get(
            path, {"If-None-Match": headers["ETag"]})
        self.assertEqual(status, 304)
        self.assertEqual(body, b"")
        status, headers, _ = self.get(
            "/ingest/rng/active/assets/index-B5uJnMn8.js")
        self.assertEqual(
            headers["Cache-Control"],
            "public, max-age=31536000, immutable")

    def test_if_none_match_caddy_encoding_suffix(self):
        etag = app.etag_for(b"shell")
        inner = etag[1:-1]
        for header in (etag, f'"{inner}-gzip"',
                       f'"{inner}-zstd"', f'W/"{inner}-gzip"',
                       f'"other", "{inner}-gzip"', "*"):
            self.assertTrue(
                app.if_none_match_matches(header, etag), header)
        for header in ('"other"', f'"{inner}-gzipx"', "", None):
            self.assertFalse(
                app.if_none_match_matches(header, etag), header)
        # end to end: suffixed INM 304s a compressed-type body
        _, headers, _ = self.get("/ssr/rng/assets/data.json")
        suffixed = '"' + headers["ETag"][1:-1] + '-gzip"'
        status, _, body = self.get(
            "/ssr/rng/assets/data.json",
            {"If-None-Match": suffixed})
        self.assertEqual(status, 304)
        self.assertEqual(body, b"")

    def test_hashed_asset_detection(self):
        self.assertTrue(
            app._is_hashed_asset("assets/index-B5uJnMn8.js"))
        self.assertTrue(
            app._is_hashed_asset("chunk-ABC12345.css"))
        for plain in ("assets/fonts/symbols-regular.woff2",
                      "assets/og-image.png",
                      "assets/fonts/gohufont-uni-14.woff2",
                      "assets/my-longfilename.js",
                      "assets/data.json", "", None):
            self.assertFalse(app._is_hashed_asset(plain), plain)


class TestSwitchApi(ToggleCase):
    def test_flip_requires_auth_and_fields(self):
        status, _ = self.flip("rng", "preview", auth=False)
        self.assertEqual(status, 401)
        status, body = self.flip("rng", "preview", reason="")
        self.assertEqual(status, 400)
        self.assertIn("reason", body["missing"])
        status, _ = self.flip("rng", "staging")
        self.assertEqual(status, 400)

    def test_flip_ledger_recorded(self):
        status, body = self.flip("rng", "preview")
        self.assertEqual(status, 200)
        self.assertEqual(body["before"]["mode"], "prod")
        self.assertEqual(body["after"]["mode"], "preview")
        conn = app.connect()
        entry = app.get_entry(conn, body["ledger_id"])
        conn.close()
        self.assertEqual(entry["channel"], "switch")
        self.assertEqual(entry["charge"], "unbudgeted")
        self.assertEqual(entry["project"], "rng")

    def test_get_switch_default_prod(self):
        status, headers, body = self.get(
            "/budget/switch/rng",
            {"Authorization": f"Bearer {TOKEN}"})
        self.assertEqual(status, 200)
        switch = json.loads(body)["switch"]
        self.assertEqual(switch["mode"], "prod")
        self.assertEqual(switch["source"], "default")

    def test_mode_endpoint_public_mode_only(self):
        # middleware read: no bearer, mode only, no record leak
        status, headers, body = self.get("/budget/switch/rng/mode")
        self.assertEqual(status, 200)
        self.assertEqual(json.loads(body),
                         {"slug": "rng", "mode": "prod"})
        self.flip("rng", "preview")
        status, headers, body = self.get("/budget/switch/rng/mode")
        self.assertEqual(json.loads(body)["mode"], "preview")
        status, headers, body = self.get(
            "/budget/switch/..%2Fetc/mode")
        self.assertEqual(status, 400)

    def test_middleware_project_fallback_redirects(self):
        # prod mode direct hit -> canonical; preview with dead
        # origin -> canonical + ?env=prod (loop breaker)
        class NoRedirect(urllib.request.HTTPRedirectHandler):
            def redirect_request(self, *args, **kwargs):
                return None
        opener = urllib.request.build_opener(NoRedirect)
        for path, location in [
                ("/ssr/mw/", "https://mw.casuconsulto.click/"),
                ("/ssr/mw/page?env=preview",
                 "https://mw.casuconsulto.click/page?env=prod")]:
            try:
                resp = opener.open(self.base + path)
                status, headers = resp.status, resp.headers
            except urllib.error.HTTPError as exc:
                status, headers = exc.code, exc.headers
            self.assertEqual(status, 302)
            self.assertEqual(headers["Location"], location)


class SongOgCase(unittest.TestCase):
    DATA = {
        "songs": {"xm-138": {"title": "Dead Feelings",
                             "artist": "Carter", "format": "xm",
                             "channels": 6, "patterns": 39,
                             "instruments": 31, "size": 84828}},
        "aliases": {"carter-dead-feelings": "xm-138",
                    "xm-138": "xm-138"},
        "shortById": {"xm-138": "AUJwv9Mo"},
    }
    PAGE = (b'<html><head><title>trackist</title>'
            b'<meta name="description" content="generic" />'
            b'<meta property="og:url" content="https://x/" />'
            b'<meta property="og:title" content="generic" />'
            b'<meta property="og:description" content="generic" />'
            b'<meta property="og:image" content="https://x/a.png" />'
            b'<meta name="twitter:title" content="generic" />'
            b'<meta name="twitter:description" content="generic" />'
            b'<meta name="twitter:image" content="https://x/a.png" />'
            b'</head></html>')

    def test_player_song_og(self):
        out = toggle.inject_song_og(
            self.PAGE, self.DATA, "carter-dead-feelings", "player",
            "https://trackist.casuconsulto.click").decode()
        self.assertIn("dead feelings — carter · trackist player", out)
        self.assertIn("/player/AUJwv9Mo", out)
        self.assertIn("og-image-player.png", out)
        self.assertIn("xm module · 6 channels", out)
        self.assertNotIn('content="generic"', out)

    def test_editor_song_og_and_unknown_id(self):
        out = toggle.inject_song_og(
            self.PAGE, self.DATA, "xm-138", "editor",
            "https://trackist.casuconsulto.click").decode()
        self.assertIn("dead feelings — carter · trackist editor", out)
        self.assertIn('content="https://trackist.casuconsulto.click/AUJwv9Mo"', out)
        same = toggle.inject_song_og(
            self.PAGE, self.DATA, "nope-nope", "player",
            "https://trackist.casuconsulto.click")
        self.assertEqual(same, self.PAGE)


if __name__ == "__main__":
    unittest.main()
