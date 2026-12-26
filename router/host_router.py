#!/usr/bin/env python3
"""host-router (one-box wave 1): one process folding canonical-shell x3
(blog/aohell/tunes switch proxy), preview-host static trees, ssr proxy.
python stdlib: node baseline pss ~28mb left no room in the 35mb bucket.
config router.json generated from registry (generate-config.mjs).
semantics: query>cookie>switch, x-served-from/x-env-source,
x-canonical-preview overridden, badge cookie/inject, preview noindex,
deploy-token, preview fail-open to prod on GET/HEAD error/5xx/timeout.
"""
import http.client, json, os, posixpath, ssl, threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlsplit, parse_qs, unquote

CONFIG = os.environ.get("ROUTER_CONFIG", os.path.join(os.path.dirname(__file__), "router.json"))
PORT = int(os.environ.get("ROUTER_PORT", "8145"))
BADGE = ('<a id="casu-preview-badge" href="?env=clear" '
 'title="development build serving on the canonical url — tap to clear your env override" '
 'style="position:fixed;right:max(10px,env(safe-area-inset-right));'
 'bottom:max(10px,env(safe-area-inset-bottom));z-index:2147483647;'
 'background:#ff2e88;color:#fff;font:600 12px/1 ui-monospace,monospace;'
 'letter-spacing:.08em;padding:6px 10px;border-radius:999px;text-decoration:none;'
 'box-shadow:0 2px 10px rgba(0,0,0,.45)">(under development)</a>')
TYPES = {".js":"text/javascript; charset=utf-8",".mjs":"text/javascript; charset=utf-8",
 ".css":"text/css; charset=utf-8",".json":"application/json; charset=utf-8",
 ".svg":"image/svg+xml; charset=utf-8",".woff2":"font/woff2",
 ".webmanifest":"application/manifest+json",".md":"text/plain; charset=utf-8",
 ".txt":"text/plain; charset=utf-8",".html":"text/html; charset=utf-8",
 ".png":"image/png",".jpg":"image/jpeg",".webp":"image/webp",".ico":"image/x-icon"}
HOP = {"connection","keep-alive","transfer-encoding","te","trailer","upgrade","proxy-authorization","proxy-authenticate"}

def inject_badge(html):
    if "casu-preview-badge" in html: return html
    i = html.lower().rfind("</body>")
    return html + BADGE if i == -1 else html[:i] + BADGE + html[i:]

def resolve_override(slug, query, cookie):
    name = f"casu-env-{slug}"
    env = (query.get("env") or [None])[0]
    if env in ("dev","development"): env = "preview"
    if env in ("preview","prod"):
        return env, "query", f"{name}={env}; Max-Age=2592000; Path=/; SameSite=Lax"
    if env == "clear":
        return None, "query", f"{name}=; Max-Age=0; Path=/; SameSite=Lax"
    for part in (cookie or "").split(";"):
        part = part.strip()
        if part.startswith(name + "="):
            v = part[len(name)+1:]
            if v in ("dev","development"): v = "preview"
            if v in ("preview","prod"): return v, "cookie", None
    return None, "switch", None

def switch_mode(tenant):
    url = tenant.get("mode_url") or f"https://api.casuconsulto.click/budget/switch/{tenant['slug']}/mode"
    try:
        u = urlsplit(url)
        cls = http.client.HTTPSConnection if u.scheme == "https" else http.client.HTTPConnection
        c = cls(u.hostname, u.port, timeout=2.5)
        c.request("GET", u.path or "/")
        r = c.getresponse(); body = r.read(); c.close()
        if r.status == 200:
            m = json.loads(body).get("mode")
            if m in ("preview","prod"): return m
    except Exception: pass
    return "prod"

class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    def log_message(self, *a): pass
    def do_GET(self): self.handle_req()
    def do_HEAD(self): self.handle_req()
    def do_POST(self): self.handle_req()
    def do_PUT(self): self.handle_req()
    def do_DELETE(self): self.handle_req()
    def do_PATCH(self): self.handle_req()

    def send_bytes(self, status, body, ctype, extra=None):
        self.send_response(status)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(body)))
        for k, v in (extra or {}).items():
            for one in (v if isinstance(v, list) else [v]):
                self.send_header(k, one)
        self.end_headers()
        if self.command != "HEAD": self.wfile.write(body)

    def proxy(self, tenant, upstream, mode, source, cookies, fallback=False):
        u = urlsplit(upstream)
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        headers = {k: v for k, v in self.headers.items() if k.lower() not in HOP | {"host","x-canonical-preview","content-length","x-casu-tenant","x-casu-env"}}
        headers["x-canonical-preview"] = "1" if mode == "preview" else "0"
        headers["x-forwarded-host"] = self.headers.get("Host","")
        headers["host"] = u.netloc
        can_fb = tenant.get("kind") == "shell" and mode == "preview" and not fallback and self.command in ("GET","HEAD")
        # header/body timeout split (aohell unblock): the preview
        # budget bounds header wait only (fallback decision);
        # body inactivity gets the tenant timeout, so a slow
        # stream is never cut by the fallback budget.
        body_timeout = tenant.get("timeout_s") or 30
        timeout = (tenant.get("preview_timeout_ms", 10000) / 1000) if can_fb else body_timeout
        try:
            c = http.client.HTTPConnection(u.hostname, u.port, timeout=timeout)
            c.request(self.command, self.path, body=body, headers=headers)
            r = c.getresponse()
            if can_fb and r.status >= 500:
                r.read(); c.close()
                return self.proxy(tenant, tenant["prod"], "prod", source, cookies, True)
            inject = tenant.get("badge_inject") and mode == "preview" and "text/html" in (r.getheader("Content-Type") or "") and self.command != "HEAD"
            if c.sock: c.sock.settimeout(body_timeout)
            data = r.read() if inject else None
        except Exception:
            if can_fb:
                return self.proxy(tenant, tenant["prod"], "prod", source, cookies, True)
            return self.send_bytes(502, b"host-router: upstream unavailable\n", "text/plain",
                {"x-served-from": mode, "x-env-source": source})
        out = {}
        for k, v in r.getheaders():
            lk = k.lower()
            if lk in HOP | {"content-length"}: continue
            if mode == "preview" and lk == "x-robots-tag": continue
            if lk == "set-cookie": out.setdefault(k, []).append(v)
            else: out[k] = v
        out["x-served-from"] = "prod-fallback" if fallback else mode
        out["x-env-source"] = source
        out["x-router"] = "host-router"
        if tenant.get("no_store"): out["cache-control"] = "no-store"
        if inject:
            data = inject_badge(data.decode("utf8","replace")).encode()
            out.pop("Content-Encoding", None); c.close()
        self.send_response(r.status)
        for k, v in out.items():
            for one in (v if isinstance(v, list) else [v]):
                self.send_header(k, one)
        for ck in cookies: self.send_header("Set-Cookie", ck)
        try:
            if inject:
                self.send_header("Content-Length", str(len(data))); self.end_headers()
                if self.command != "HEAD": self.wfile.write(data)
            else:
                self.send_header("Transfer-Encoding", "chunked"); self.end_headers()
                self.wfile.flush()
                if self.command != "HEAD":
                    while True:
                        chunk = r.read1(65536) if hasattr(r, "read1") else r.read(65536)
                        if not chunk: break
                        self.wfile.write(b"%x\r\n" % len(chunk) + chunk + b"\r\n"); self.wfile.flush()
                self.wfile.write(b"0\r\n\r\n"); self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:
            # mid-stream upstream failure: abort, no terminator
            self.close_connection = True
            try: self.connection.shutdown(2)
            except OSError: pass
        c.close()

    def proxy_lazy(self, route, remainder, query, force_env=None,
                   query_override=None, source=None, cookies=None,
                   fallback_env=None, body=None, served_from=None,
                   canonical_preview=None, no_store=False,
                   timeout_s=None, preview_timeout_s=None):
        """wave 2 lazy tenant dispatch: env derived here (?env >
        prod default), asserted in x-casu-tenant/x-casu-env; any
        client copies are stripped, never forwarded. accounting
        stays loopback-direct on the host, not router-reachable.
        wave 3b canonical host dispatch forces env=prod (parity
        with the vercel-shim, whose api was always prod; the
        switch governs the shell bundle only) and strips ?env=
        from the forwarded query so a canonical url can never
        reach a preview tenant instance.

        streaming dispatch (wave 3b aohell unblock): headers and
        body chunks forward as the tenant emits them, chunked,
        flush per chunk — a streaming tenant (aohell generation
        at baud rate) is progressive end to end, never buffered
        whole. timeouts are socket inactivity bounds, split:
        header wait (preview fallback budget when fallback_env
        is armed, else the tenant timeout) vs body inactivity
        (tenant timeout; route `timeouts` per tenant, default
        30s; `streaming_paths` long-lived streams keep no body
        timeout). fallback decides at header time (error, header
        timeout, or 5xx on GET/HEAD) before any client byte.
        a mid-stream upstream failure aborts the client
        connection without the terminating chunk; a client
        disconnect closes the upstream. tenants named in route
        `strip_env_query` never see ?env= (env is the router
        assertion, not tenant input — aohell artifact keys
        would otherwise fork on it)."""
        env = (query.get("env") or [None])[0]
        if force_env is None and env is not None and env not in (
                "prod", "preview", "dev"):
            return self.send_bytes(400, b"host-router: unknown env\n",
                "text/plain", {"x-router": "host-router"})
        env = force_env or env or "prod"
        if remainder.startswith("/__lazy/accounting"):
            return self.send_bytes(403,
                b"host-router: accounting is loopback-only\n",
                "text/plain", {"x-router": "host-router"})
        segment = remainder.lstrip("/").split("/", 1)[0]
        tenant = segment if segment in route.get("tenants", []) else ""
        if segment and not tenant and segment not in (
                ".deploy-token", "__lazy"):
            return self.send_bytes(404,
                b"host-router: unknown lazy tenant\n",
                "text/plain", {"x-router": "host-router"})
        u = urlsplit(route["upstream"])
        if body is None:
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else None
        headers = {k: v for k, v in self.headers.items()
                   if k.lower() not in HOP | {"host", "content-length",
                   "x-casu-tenant", "x-casu-env", "x-canonical-preview"}}
        headers["x-casu-tenant"] = tenant
        headers["x-casu-env"] = env
        if canonical_preview is not None:
            # shell parity (blog pill/noindex key on it): always
            # router-set, client copy stripped above
            headers["x-canonical-preview"] = canonical_preview
        headers["x-forwarded-host"] = self.headers.get("Host", "")
        headers["host"] = u.netloc
        path = remainder
        fwd_query = query_override
        if fwd_query is None:
            fwd_query = urlsplit(self.path).query
            if tenant in (route.get("strip_env_query") or []):
                fwd_query = "&".join(
                    p for p in fwd_query.split("&")
                    if p and not p.startswith("env="))
        if fwd_query:
            path += "?" + fwd_query
        long_lived = remainder in (route.get("streaming_paths")
                                   or [])
        tenant_timeout = timeout_s or (route.get("timeouts")
                                       or {}).get(tenant) or 30
        can_fb = bool(fallback_env) and self.command in (
            "GET", "HEAD")
        header_timeout = (10 if long_lived else
                          (preview_timeout_s or 30) if can_fb else
                          tenant_timeout)
        try:
            c = http.client.HTTPConnection(
                u.hostname, u.port, timeout=header_timeout)
            c.request(self.command, path, body=body, headers=headers)
            r = c.getresponse()
            if can_fb and r.status >= 500:
                r.read(); c.close()
                return self.proxy_lazy(
                    route, remainder, query, force_env=fallback_env,
                    query_override=query_override, source=source,
                    cookies=cookies, body=body,
                    served_from="prod-fallback",
                    canonical_preview=("0" if canonical_preview
                                       is not None else None),
                    no_store=no_store, timeout_s=timeout_s,
                    preview_timeout_s=preview_timeout_s)
        except Exception:
            if can_fb:
                return self.proxy_lazy(
                    route, remainder, query, force_env=fallback_env,
                    query_override=query_override, source=source,
                    cookies=cookies, body=body,
                    served_from="prod-fallback",
                    canonical_preview=("0" if canonical_preview
                                       is not None else None),
                    no_store=no_store, timeout_s=timeout_s,
                    preview_timeout_s=preview_timeout_s)
            return self.send_bytes(502,
                b"host-router: lazy host unavailable\n", "text/plain",
                {"x-served-from": env, "x-router": "host-router"})
        if c.sock:
            c.sock.settimeout(None if long_lived else tenant_timeout)
        out = {}
        for k, v in r.getheaders():
            lk = k.lower()
            if lk in HOP | {"content-length", "x-served-from",
                            "x-env-source", "x-router"}:
                continue
            if lk == "set-cookie":
                out.setdefault(k, []).append(v)
            else:
                out[k] = v
        if cookies:
            out.setdefault("Set-Cookie", []).extend(cookies)
        if canonical_preview == "1":
            # preview serving canonically: origin noindex stripped
            # (shell parity; the pill is the marker, not robots)
            for k in list(out):
                if k.lower() == "x-robots-tag":
                    out.pop(k)
        if no_store:
            for k in list(out):
                if k.lower() == "cache-control":
                    out.pop(k)
            out["cache-control"] = "no-store"
        out["x-served-from"] = served_from or env
        out["x-env-source"] = source or ("host" if force_env else
            "query" if query.get("env") else "default")
        out["x-router"] = "host-router"
        no_body = r.status in (204, 304)
        self.send_response(r.status)
        for k, v in out.items():
            for one in (v if isinstance(v, list) else [v]):
                self.send_header(k, one)
        if not no_body:
            self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        try:
            self.wfile.flush()
            if self.command != "HEAD" and not no_body:
                while True:
                    chunk = (r.read1(65536)
                             if hasattr(r, "read1")
                             else r.read(65536))
                    if not chunk:
                        break
                    self.wfile.write(
                        b"%x\r\n" % len(chunk) + chunk + b"\r\n")
                    self.wfile.flush()
            if not no_body:
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            # client disconnect closes the upstream
            self.close_connection = True
        except Exception:
            # mid-stream upstream failure/timeout: abort without
            # the terminating chunk, truncation stays visible
            self.close_connection = True
            try:
                self.connection.shutdown(2)
            except OSError:
                pass
        c.close()
        return

    def serve_file_root(self, root, inner, cache=None, extra=None):
        """caddy file_server parity for canonical statics: exact
        file or dir index.html, else 404 (no spa fallback)."""
        norm = posixpath.normpath("/" + unquote(inner).lstrip("/"))
        target = os.path.normpath(os.path.join(root, norm.lstrip("/")))
        if target != root and not target.startswith(root + os.sep):
            return self.send_bytes(400, b"bad path\n", "text/plain")
        if os.path.isdir(target):
            target = os.path.join(target, "index.html")
        if not os.path.isfile(target):
            return self.send_bytes(404, b"not found\n", "text/plain",
                {"x-router": "host-router"})
        ctype = TYPES.get(os.path.splitext(target)[1].lower(),
                          "application/octet-stream")
        hdrs = {"x-router": "host-router"}
        if cache: hdrs["cache-control"] = cache
        hdrs.update(extra or {})
        return self.send_bytes(200, open(target, "rb").read(),
                               ctype, hdrs)

    def proxy_raw(self, upstream, path_qs, extra=None):
        """plain loopback proxy (shell ssr bundle origin, bouncer
        relay): headers passthrough minus hop/client assertions,
        streamed chunked with a 30s inactivity bound."""
        u = urlsplit(upstream)
        length = int(self.headers.get("Content-Length") or 0)
        body = self.rfile.read(length) if length else None
        headers = {k: v for k, v in self.headers.items()
                   if k.lower() not in HOP | {"host", "content-length",
                   "x-casu-tenant", "x-casu-env"}}
        headers["x-forwarded-host"] = self.headers.get("Host", "")
        headers["host"] = u.netloc
        try:
            c = http.client.HTTPConnection(u.hostname, u.port,
                                           timeout=30)
            c.request(self.command, path_qs, body=body,
                      headers=headers)
            r = c.getresponse()
        except Exception:
            return self.send_bytes(502,
                b"host-router: upstream unavailable\n", "text/plain",
                {"x-router": "host-router"})
        out = {}
        for k, v in r.getheaders():
            lk = k.lower()
            if lk in HOP | {"content-length", "x-router"}:
                continue
            if lk == "set-cookie":
                out.setdefault(k, []).append(v)
            else:
                out[k] = v
        out["x-router"] = "host-router"
        out.update(extra or {})
        no_body = r.status in (204, 304)
        self.send_response(r.status)
        for k, v in out.items():
            for one in (v if isinstance(v, list) else [v]):
                self.send_header(k, one)
        if not no_body:
            self.send_header("Transfer-Encoding", "chunked")
        self.end_headers()
        try:
            self.wfile.flush()
            if self.command != "HEAD" and not no_body:
                while True:
                    chunk = (r.read1(65536)
                             if hasattr(r, "read1")
                             else r.read(65536))
                    if not chunk:
                        break
                    self.wfile.write(
                        b"%x\r\n" % len(chunk) + chunk + b"\r\n")
                    self.wfile.flush()
            if not no_body:
                self.wfile.write(b"0\r\n\r\n")
                self.wfile.flush()
        except (BrokenPipeError, ConnectionResetError):
            self.close_connection = True
        except Exception:
            self.close_connection = True
            try:
                self.connection.shutdown(2)
            except OSError:
                pass
        c.close()
        return

    def handle_host_tenant(self, ht, url, query):
        if ht.get("lazy_shell"):
            # wave 3b ransom flip: canonical host is the tenant
            # itself (shell+api one process); env resolves
            # query>cookie>switch exactly like the cloudzy unit,
            # asserted to the lazy tenant; preview host forces
            # preview. ?env= is stripped from the forwarded
            # query (env is the assertion, not tenant input);
            # the shell js still reads it from location.
            path = url.path
            if (path == "/.deploy-token" and not query.get("env")
                    and ht.get("token_file")
                    and os.path.isfile(ht["token_file"])):
                return self.send_bytes(
                    200, open(ht["token_file"], "rb").read(),
                    "text/plain", {"cache-control": "no-store"})
            slug = ht.get("slug") or ht["tenant"]
            if ht.get("force_env"):
                mode, source, cookies = ht["force_env"], "host", []
            else:
                mode, source, set_cookie = resolve_override(
                    slug, query, self.headers.get("Cookie"))
                if mode is None:
                    mode = switch_mode(
                        {"slug": slug,
                         "mode_url": ht.get("mode_url")})
                cookies = [set_cookie] if set_cookie else []
                if ht.get("badge_cookie"):
                    # shell pill cookie (aohell-env-mode): the
                    # served mode, every canonical response;
                    # forced-env origin hosts never set it
                    cookies.append(
                        f"{ht['badge_cookie']}={mode}; Path=/; "
                        "SameSite=Lax")
                if ht.get("expire_cookie"):
                    cookies.append(
                        f"{ht['expire_cookie']}=; Max-Age=0; "
                        "Path=/; SameSite=Lax")
            fwd = "&".join(p for p in url.query.split("&")
                           if p and not p.startswith("env="))
            route = {"upstream": ht.get(
                         "lazy_upstream", "http://127.0.0.1:8146"),
                     "tenants": [ht["tenant"]]}
            return self.proxy_lazy(
                route, "/" + ht["tenant"] + path, query,
                force_env=mode, query_override=fwd, source=source,
                cookies=cookies,
                fallback_env=("prod" if mode == "preview"
                              and not ht.get("force_env") else None),
                canonical_preview=(
                    ("1" if mode == "preview"
                     and not ht.get("force_env") else "0")
                    if ht.get("canonical_preview") else None),
                no_store=bool(ht.get("no_store")),
                timeout_s=ht.get("timeout_s"),
                preview_timeout_s=ht.get("preview_timeout_s"))
        """wave 3b canonical host -> lazy tenant dispatch, the
        ec2 replacement for the cloudzy vercel-shim vhosts:
        fn paths to the lazy node tenant (env=prod forced),
        statics from canonical-statics roots, everything else
        to the switch-aware ssr shell bundle (budget :8008
        /ssr/<slug>) or a static shell root. route shapes are
        the cloudzy caddy blocks, verbatim."""
        path = url.path
        qs = ("?" + url.query) if url.query else ""
        for red in ht.get("redirects") or []:
            if red.get("exact") == path or (
                    red.get("prefix") and
                    path.startswith(red["prefix"])):
                loc = red["to"].replace("{uri}", path + qs)
                return self.send_bytes(red.get("status", 308), b"",
                    "text/plain", {"Location": loc,
                                   "x-router": "host-router"})
        dq = ht.get("direct_query_redirect")
        if dq and path == "/" and query.get(dq["param"]) == [dq["value"]]:
            loc = dq["to"] + qs
            return self.send_bytes(302, b"", "text/plain",
                {"Location": loc, "x-router": "host-router"})
        for st in ht.get("statics") or []:
            if path in (st.get("exact") or []) or any(
                    path.startswith(p)
                    for p in st.get("prefixes") or []):
                return self.serve_file_root(st["root"], path,
                                            st.get("cache"))
        for px in ht.get("proxy_prefixes") or []:
            if path.startswith(px["prefix"]):
                extra = ({"cache-control": "no-store"}
                         if px.get("no_store") else None)
                return self.proxy_raw(px["upstream"], path + qs,
                                      extra)
        is_fn = path in (ht.get("fn_exact") or []) or any(
            path.startswith(p) for p in ht.get("fn_prefixes") or [])
        if is_fn and ht.get("tenant"):
            fwd = "&".join(p for p in url.query.split("&")
                           if p and not p.startswith("env="))
            route = {"upstream": ht.get(
                         "lazy_upstream", "http://127.0.0.1:8147"),
                     "tenants": [ht["tenant"]]}
            return self.proxy_lazy(route,
                "/" + ht["tenant"] + path, query,
                force_env="prod", query_override=fwd)
        if ht.get("shell_ssr"):
            inner = (ht.get("shell_path_map") or {}).get(path, path)
            return self.proxy_raw(
                ht.get("shell_upstream", "http://127.0.0.1:8008"),
                "/ssr/" + ht["shell_ssr"] + inner + qs)
        if ht.get("shell_static_root"):
            return self.serve_file_root(ht["shell_static_root"], path)
        return self.send_bytes(404, b"not found\n", "text/plain",
            {"x-router": "host-router"})

    def serve_static(self, cfg, label, inner):
        dist = os.path.join(cfg["preview_root"], label, "dist")
        norm = posixpath.normpath("/" + unquote(inner).lstrip("/"))
        target = os.path.normpath(os.path.join(dist, norm.lstrip("/")))
        if target != dist and not target.startswith(dist + os.sep):
            return self.send_bytes(400, b"bad path\n", "text/plain")
        extra = {"x-robots-tag":"noindex, nofollow","x-router":"host-router","x-served-from":"preview"}
        if os.path.isdir(target): target = os.path.join(target, "index.html")
        if os.path.isfile(target):
            ctype = TYPES.get(os.path.splitext(target)[1].lower(), "application/octet-stream")
            extra["cache-control"] = "no-cache, must-revalidate" if ctype.startswith("text/html") else "no-cache"
            return self.send_bytes(200, open(target,"rb").read(), ctype, extra)
        index = os.path.join(dist, "index.html")
        if not os.path.isfile(index):
            canon = cfg["preview_labels"].get(label)
            body = (f'<!doctype html><meta name="robots" content="noindex, nofollow">'
                    f'<title>{label} preview — nothing deployed yet</title>'
                    f'<h1>{label} preview — nothing deployed yet</h1>'
                    + (f'<p>canonical: <a href="{canon}">{canon}</a></p>' if canon else "")).encode()
            return self.send_bytes(200 if inner == "/" else 404, body, "text/html; charset=utf-8", extra)
        if "." not in posixpath.basename(inner):
            extra["cache-control"] = "no-cache, must-revalidate"
            return self.send_bytes(200, open(index,"rb").read(), "text/html; charset=utf-8", extra)
        return self.send_bytes(404, b"not found\n", "text/plain", extra)

    def handle_req(self):
        cfg = self.server.cfg
        url = urlsplit(self.path)
        query = parse_qs(url.query)
        host = (self.headers.get("Host","") or "").split(":")[0].lower()
        by_host = {t["host"]: t for t in cfg["tenants"]}
        if url.path == "/.router-health":
            return self.send_bytes(200, json.dumps({"ok":True,"service":"host-router",
                "tenants":len(cfg["tenants"]),"preview_labels":len(cfg["preview_labels"])}).encode(), "application/json")
        for route in cfg.get("lazy_routes") or []:
            prefix = route["prefix"]
            if url.path == prefix or url.path.startswith(prefix + "/"):
                return self.proxy_lazy(
                    route, url.path[len(prefix):] or "/", query)
        for ht in cfg.get("host_tenants") or []:
            if ht["host"] == host:
                return self.handle_host_tenant(ht, url, query)
        tenant = by_host.get(host)
        if url.path == "/.deploy-token" and not tenant and cfg.get("token_file") and os.path.isfile(cfg["token_file"]):
            return self.send_bytes(200, open(cfg["token_file"],"rb").read(), "text/plain", {"cache-control":"no-store"})
        if tenant and tenant["kind"] == "shell":
            if url.path == "/.deploy-token" and tenant.get("token_file") and not query.get("env") and os.path.isfile(tenant["token_file"]):
                return self.send_bytes(200, open(tenant["token_file"],"rb").read(), "text/plain", {"cache-control":"no-store"})
            mode, source, set_cookie = resolve_override(tenant["slug"], query, self.headers.get("Cookie"))
            mode = mode or switch_mode(tenant)
            cookies = [c for c in [set_cookie] if c]
            if tenant.get("badge_cookie"): cookies.append(f"{tenant['badge_cookie']}={mode}; Path=/; SameSite=Lax")
            if tenant.get("expire_cookie"): cookies.append(f"{tenant['expire_cookie']}=; Max-Age=0; Path=/; SameSite=Lax")
            served = "prod" if any(url.path.startswith(p) for p in tenant.get("always_prod_prefixes") or []) else mode
            return self.proxy(tenant, tenant["preview" if served=="preview" else "prod"], served, source, cookies)
        if tenant and tenant["kind"] == "proxy":
            return self.proxy(tenant, tenant["upstream"], "preview", "host", [])
        label, inner = None, url.path
        if host.endswith(".preview.casuconsulto.click"):
            l = host[:-len(".preview.casuconsulto.click")]
            if l in cfg["preview_labels"] and "." not in l: label = l
        elif host == "preview.casuconsulto.click":
            parts = url.path.split("/")
            if len(parts) > 1 and parts[1] in cfg["preview_labels"]:
                label, inner = parts[1], "/" + "/".join(parts[2:])
        if label: return self.serve_static(cfg, label, inner)
        return self.send_bytes(404, b"not found\n", "text/plain", {"x-router":"host-router"})

def make_server(cfg, port=PORT):
    srv = ThreadingHTTPServer(("127.0.0.1", port), Handler)
    srv.cfg = cfg
    srv.daemon_threads = True
    return srv

if __name__ == "__main__":
    cfg = json.load(open(CONFIG))
    print(f"host-router :{PORT} tenants={len(cfg['tenants'])}", flush=True)
    make_server(cfg).serve_forever()
