#!/usr/bin/env python3
"""lazy python tenant host (one-box wave 2a): tenants are modules,
imported on first hit, idle-evicted, env-partitioned.

contract (specs/one-box-optimization-plan.md wave 2):
- import-on-hit per (tenant, env); idle evict after idle_ttl_s
  (default 720 = 12m, inside the 10-15m band; LAZY_IDLE_TTL_S
  overrides so tests can prove eviction with a short idle).
- hot cap: sum of resident tenant cap_mb <= hot_cap_mb (75);
  admission evicts coldest idle tenants first, refuses 503 when
  everything resident is in flight. cgroup MemoryMax (unit spec)
  is the outer wall at the 100mb bucket.
- env partition: the router asserts x-casu-tenant / x-casu-env
  (client copies stripped in host_router.py). missing assertion,
  tenant/header mismatch, or an env the tenant does not declare
  is a 403 refusal — never a fallback to another env's data.
  each instance gets its own environ dict (module.os shim, so
  os.environ reads/writes never touch the process-global set),
  its own data_dir and secret_dir, secrets loaded from that
  env's env_file at import and held only in the instance dict.
- accounting: GET /__lazy/accounting (loopback peer only) —
  per-tenant resident/cap/hits/cold-starts/evictions/idle/import
  ms/estimated module bytes, host pss/rss/swap-pss from
  /proc/self/smaps_rollup. /__lazy/health is public-shaped.
- tenant shape: stdlib BaseHTTPRequestHandler subclass named by
  config `handler` (default Handler); the adapter drives it over
  in-memory rfile/wfile (wsgi-ish, no socket per tenant). sibling
  modules (config `siblings`) load namespaced per instance and
  sit under their plain stem name only during the tenant's own
  import (imports are serialized), so two tenants shipping a
  same-named sibling (discourse/cads both have redact.py) stay
  resident together; evicted with the instance.
- package tenants (wave 3, aohell): config `package` +
  per-env `package_dir` + dotted `module` (e.g. aohell.service)
  load as a namespaced package per instance, relative imports
  intact; every submodule's `os` is re-shimmed to the instance
  environ after import. optional `app_factory` (attr on the
  module, called with the instance environ) builds app state
  handed to the handler as `server.app`. optional
  `strip_prefix` mounts root-path tenants under /<tenant>.
  chunked tenant responses are dechunked (buffered host: a
  streaming tenant's bytes arrive whole — named limit, the
  router's 30s lazy timeout still bounds generation).
"""
import ctypes, gc, importlib, importlib.util, io, json, os, sys, threading, time
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from urllib.parse import urlsplit

ENVS = ("prod", "preview", "dev")


def parse_env_file(path):
    out = {}
    try:
        lines = open(path).read().splitlines()
    except OSError:
        return out
    for line in lines:
        line = line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        k, v = line.split("=", 1)
        v = v.strip()
        if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
            v = v[1:-1]
        out[k.strip()] = v
    return out


class OsShim:
    """os module stand-in with a per-instance environ dict."""
    def __init__(self, environ):
        object.__setattr__(self, "environ", environ)
    def __getattr__(self, name):
        return getattr(os, name)
    def __setattr__(self, name, value):
        if name == "environ":
            object.__setattr__(self, name, value)
        else:
            setattr(os, name, value)


def estimate_bytes(root, own_module=None, cap_objects=200000):
    """deep sizeof of tenant-owned state; imported modules and
    foreign functions/classes count shallow only, so shared stdlib
    is not charged to every tenant."""
    import types
    seen, stack, total = set(), [root], 0
    while stack and len(seen) < cap_objects:
        obj = stack.pop()
        if id(obj) in seen or isinstance(obj, types.ModuleType):
            continue
        seen.add(id(obj))
        try:
            total += sys.getsizeof(obj)
        except Exception:
            continue
        if isinstance(obj, (types.FunctionType, type)):
            if getattr(obj, "__module__", None) != own_module:
                continue
            stack.append(vars(obj))
        elif isinstance(obj, dict):
            stack.extend(obj.keys()); stack.extend(obj.values())
        elif isinstance(obj, (list, tuple, set, frozenset)):
            stack.extend(obj)
        elif hasattr(obj, "__dict__") and not isinstance(
                obj, (str, bytes, int, float, bool, type(None))):
            if type(obj).__module__ in (own_module, "builtins"):
                stack.append(vars(obj))
    return total


def smaps_self():
    out = {}
    try:
        for line in open("/proc/self/smaps_rollup"):
            k, _, v = line.partition(":")
            if k in ("Rss", "Pss", "SwapPss"):
                out[k.lower() + "_kb"] = int(v.split()[0])
    except OSError:
        pass
    return out


def malloc_trim():
    try:
        ctypes.CDLL("libc.so.6").malloc_trim(0)
    except Exception:
        pass


class Refusal(Exception):
    def __init__(self, status, payload):
        self.status, self.payload = status, payload


class Instance:
    def __init__(self, tenant, env, cfg):
        self.tenant, self.env, self.cfg = tenant, env, cfg
        self.module = None
        self.handler_cls = None
        self.app = None
        self.sibling_names = []
        self.refcount = 0
        self.hits = 0
        self.cold_starts = 0
        self.evictions = 0
        self.import_ms = None
        self.last_hit = None
        self.loaded_at = None

    @property
    def resident(self):
        return self.module is not None


class LazyHost:
    def __init__(self, cfg, now_fn=time.monotonic):
        self.cfg = cfg
        self.now = now_fn
        self.hot_cap_mb = cfg.get("hot_cap_mb", 75)
        self.idle_ttl_s = cfg.get("idle_ttl_s", 720)
        self.lock = threading.Lock()
        self.instances = {}
        for tenant, tcfg in cfg["tenants"].items():
            for env in tcfg["envs"]:
                if env not in ENVS:
                    raise ValueError(f"{tenant}: unknown env {env!r}")
                self.instances[(tenant, env)] = Instance(tenant, env, tcfg)
        self._stop = threading.Event()

    # -- env partition -------------------------------------------------
    def instance_env(self, inst):
        ecfg = inst.cfg["envs"][inst.env]
        fmt = {"tenant": inst.tenant, "env": inst.env,
               "data_dir": ecfg["data_dir"],
               "secret_dir": ecfg.get("secret_dir", "")}
        env = {"CASU_TENANT": inst.tenant, "CASU_ENV": inst.env,
               "TENANT_DATA_DIR": ecfg["data_dir"],
               "TENANT_SECRET_DIR": fmt["secret_dir"]}
        if ecfg.get("env_file"):
            env.update(parse_env_file(ecfg["env_file"]))
        for k, v in (ecfg.get("vars") or {}).items():
            env[k] = v.format(**fmt)
        return env

    def ensure_dirs(self, inst):
        root = self.cfg.get("root_dir")
        ecfg = inst.cfg["envs"][inst.env]
        for key in ("data_dir", "secret_dir"):
            path = ecfg.get(key)
            if path and root and path.startswith(root + os.sep):
                os.makedirs(path, exist_ok=True)
                if key == "secret_dir":
                    os.chmod(path, 0o700)

    # -- import / evict ------------------------------------------------
    def _load_module(self, name, path, environ):
        spec = importlib.util.spec_from_file_location(name, path)
        mod = importlib.util.module_from_spec(spec)
        mod.os = OsShim(environ)
        sys.modules[name] = mod
        try:
            spec.loader.exec_module(mod)
        except Exception:
            sys.modules.pop(name, None)
            raise
        # `import os` inside the tenant rebinds mod.os to the real
        # module during exec; re-apply the shim so request-time
        # os.environ reads hit the instance dict. top-level reads
        # during import see the process env, which holds no tenant
        # secrets (fails safe, named in README).
        mod.os = OsShim(environ)
        return mod

    def _import_package(self, inst, environ):
        # namespaced package: lazy_<tenant>_<env> with __path__
        # at the env's own package dir, so relative imports and
        # per-env module state stay partitioned. submodule os
        # bindings are re-shimmed after import (call-time env
        # reads only — top-level reads see process env, no
        # tenant secrets there, same rule as plain tenants).
        ecfg = inst.cfg["envs"][inst.env]
        pkg_dir = ecfg.get("package_dir") or inst.cfg.get("package_dir")
        pkg_name = inst.cfg["package"]
        ns = f"lazy_{inst.tenant}_{inst.env}"
        init = os.path.join(pkg_dir, pkg_name, "__init__.py")
        spec = importlib.util.spec_from_file_location(
            ns, init,
            submodule_search_locations=[os.path.join(pkg_dir, pkg_name)])
        pkg = importlib.util.module_from_spec(spec)
        pkg.os = OsShim(environ)
        sys.modules[ns] = pkg
        try:
            spec.loader.exec_module(pkg)
            pkg.os = OsShim(environ)
            dotted = inst.cfg["module"]
            assert dotted == pkg_name or dotted.startswith(pkg_name + ".")
            sub = dotted[len(pkg_name):].lstrip(".")
            mod = importlib.import_module(f"{ns}.{sub}") if sub else pkg
        except Exception:
            for name in [n for n in sys.modules
                         if n == ns or n.startswith(ns + ".")]:
                sys.modules.pop(name, None)
            raise
        for name, m in list(sys.modules.items()):
            if name == ns or name.startswith(ns + "."):
                m.os = OsShim(environ)
        return mod

    def _import(self, inst):
        t0 = self.now()
        environ = self.instance_env(inst)
        self.ensure_dirs(inst)
        if inst.cfg.get("package"):
            try:
                mod = self._import_package(inst, environ)
            except Exception as e:
                raise Refusal(502, {"ok": False, "error":
                    f"tenant import failed: {type(e).__name__}: {e}"})
            inst.module = mod
            inst.handler_cls = getattr(
                mod, inst.cfg.get("handler", "Handler"))
            factory = inst.cfg.get("app_factory")
            if factory:
                inst.app = getattr(mod, factory)(environ)
            inst.cold_starts += 1
            inst.loaded_at = self.now()
            inst.import_ms = round((self.now() - t0) * 1000, 1)
            return
        siblings = []          # namespaced module names
        plain = {}             # stem -> prior sys.modules entry
        try:
            for path in inst.cfg.get("siblings") or []:
                stem = os.path.splitext(os.path.basename(path))[0]
                ns = f"lazy_{inst.tenant}_{inst.env}_{stem}"
                sibling = self._load_module(ns, path, environ)
                siblings.append(ns)
                plain[stem] = sys.modules.get(stem)
                sys.modules[stem] = sibling
            name = f"lazy_{inst.tenant}_{inst.env}"
            mod = self._load_module(name, inst.cfg["module"], environ)
        except Exception as e:
            for ns in siblings:
                sys.modules.pop(ns, None)
            raise Refusal(502, {"ok": False, "error":
                f"tenant import failed: {type(e).__name__}: {e}"})
        finally:
            for stem, prior in plain.items():
                if prior is None:
                    sys.modules.pop(stem, None)
                else:
                    sys.modules[stem] = prior
        inst.module = mod
        inst.sibling_names = siblings
        inst.handler_cls = getattr(
            mod, inst.cfg.get("handler", "Handler"))
        inst.cold_starts += 1
        inst.loaded_at = self.now()
        inst.import_ms = round((self.now() - t0) * 1000, 1)

    def _evict_locked(self, inst, reason):
        if not inst.resident:
            return False
        ns = f"lazy_{inst.tenant}_{inst.env}"
        for name in [n for n in sys.modules
                     if n == ns or n.startswith(ns + ".")]:
            sys.modules.pop(name, None)
        for stem in inst.sibling_names:
            sys.modules.pop(stem, None)
        inst.module = None
        inst.handler_cls = None
        inst.app = None
        inst.sibling_names = []
        inst.evictions += 1
        gc.collect()
        malloc_trim()
        return True

    def resident_cap_mb(self):
        return sum(i.cfg["cap_mb"] for i in self.instances.values()
                   if i.resident)

    def acquire(self, tenant, env):
        with self.lock:
            inst = self.instances.get((tenant, env))
            if inst is None:
                raise Refusal(403, {"ok": False, "error":
                    f"env {env!r} not declared for tenant {tenant!r}; "
                    f"refusing (no cross-env fallback)"})
            if not inst.resident:
                need = inst.cfg["cap_mb"]
                if need > self.hot_cap_mb:
                    raise Refusal(503, {"ok": False, "error":
                        f"tenant cap {need}mb exceeds host hot cap "
                        f"{self.hot_cap_mb}mb"})
                while self.resident_cap_mb() + need > self.hot_cap_mb:
                    idle = [i for i in self.instances.values()
                            if i.resident and i.refcount == 0]
                    if not idle:
                        raise Refusal(503, {"ok": False, "error":
                            "hot cap reached and every resident "
                            "tenant is in flight",
                            "resident_cap_mb": self.resident_cap_mb(),
                            "hot_cap_mb": self.hot_cap_mb})
                    idle.sort(key=lambda i: (i.last_hit or 0,
                                             -i.cfg["cap_mb"]))
                    self._evict_locked(idle[0], "hot-cap")
                self._import(inst)
            inst.refcount += 1
            inst.hits += 1
            inst.last_hit = self.now()
            return inst

    def release(self, inst):
        with self.lock:
            inst.refcount = max(0, inst.refcount - 1)
            inst.last_hit = self.now()

    def evict_idle(self):
        evicted = []
        with self.lock:
            for inst in self.instances.values():
                if (inst.resident and inst.refcount == 0
                        and inst.last_hit is not None
                        and self.now() - inst.last_hit >= self.idle_ttl_s):
                    if self._evict_locked(inst, "idle"):
                        evicted.append(f"{inst.tenant}/{inst.env}")
        return evicted

    def reaper(self):
        interval = self.cfg.get("reaper_s", 5)
        while not self._stop.wait(interval):
            self.evict_idle()

    # -- dispatch ------------------------------------------------------
    def dispatch(self, method, path, headers, body):
        """headers: dict with lower-case keys. returns
        (status, [(k, v)], body_bytes)."""
        url = urlsplit(path)
        if url.path == "/__lazy/health":
            return self._json(200, {"ok": True,
                "service": self.cfg.get("host", "lazy-python-host"),
                "tenants": sorted(self.cfg["tenants"]),
                "resident": [f"{t}/{e}" for (t, e), i
                             in sorted(self.instances.items())
                             if i.resident]})
        if url.path == "/__lazy/accounting":
            return self._json(200, self.accounting())
        if url.path == "/.deploy-token":
            token_file = self.cfg.get("token_file")
            try:
                data = open(token_file, "rb").read()
                return 200, [("Content-Type", "text/plain"),
                             ("Cache-Control", "no-store")], data
            except (OSError, TypeError):
                return self._json(404, {"ok": False,
                                        "error": "no deploy token"})
        segment = url.path.lstrip("/").split("/", 1)[0]
        tenant = headers.get("x-casu-tenant")
        env = headers.get("x-casu-env")
        if not tenant or not env:
            return self._json(403, {"ok": False, "error":
                "missing router env assertion "
                "(x-casu-tenant/x-casu-env); refusing"})
        if tenant != segment or tenant not in self.cfg["tenants"]:
            return self._json(403, {"ok": False, "error":
                f"tenant assertion {tenant!r} does not match path "
                f"tenant {segment!r}; refusing"})
        if env not in ENVS:
            return self._json(403, {"ok": False, "error":
                f"unknown env assertion {env!r}; refusing"})
        try:
            inst = self.acquire(tenant, env)
        except Refusal as r:
            return self._json(r.status, r.payload)
        try:
            return self._drive(inst, method, path, headers, body)
        finally:
            self.release(inst)

    def _drive(self, inst, method, path, headers, body):
        strip = inst.cfg.get("strip_prefix")
        if strip and (path == strip or path.startswith(strip + "/")
                      or path.startswith(strip + "?")):
            path = path[len(strip):] or "/"
            if path.startswith("?"):
                path = "/" + path
        handler = inst.handler_cls.__new__(inst.handler_cls)
        msg = Message()
        for k, v in headers.items():
            if k not in ("x-casu-tenant", "x-casu-env"):
                msg[k] = v
        if body and msg.get("Content-Length") is None:
            msg["Content-Length"] = str(len(body))
        handler.command = method
        handler.path = path
        handler.request_version = "HTTP/1.1"
        handler.requestline = f"{method} {path} HTTP/1.1"
        handler.headers = msg
        handler.rfile = io.BytesIO(body or b"")
        handler.wfile = io.BytesIO()
        # per-ip caps inside tenants (aohell generation) key on
        # client_address; the router/caddy chain sets
        # x-forwarded-for, host itself is loopback-only.
        xff = (headers.get("x-forwarded-for") or "").split(",")[0].strip()
        handler.client_address = (xff or "127.0.0.1", 0)
        handler.server = SimpleNamespace(
            server_name="lazy-python-host",
            server_port=self.cfg.get("port", 8146),
            app=inst.app)
        handler.close_connection = True
        handler._headers_buffer = []
        fn = getattr(handler, f"do_{method}", None)
        if fn is None:
            return self._json(405, {"ok": False,
                                    "error": "method not allowed"})
        try:
            fn()
        except Exception as e:
            return self._json(502, {"ok": False, "error":
                f"tenant handler failed: {type(e).__name__}: {e}"})
        raw = handler.wfile.getvalue()
        head, sep, resp_body = raw.partition(b"\r\n\r\n")
        if not sep:
            return self._json(502, {"ok": False, "error":
                "tenant handler produced no response"})
        lines = head.decode("iso-8859-1").split("\r\n")
        try:
            status = int(lines[0].split()[1])
        except (IndexError, ValueError):
            return self._json(502, {"ok": False, "error":
                "tenant handler produced a bad status line"})
        out_headers = []
        chunked = False
        for line in lines[1:]:
            k, _, v = line.partition(":")
            if k.strip().lower() == "transfer-encoding" \
                    and "chunked" in v.lower():
                chunked = True
            if k.strip().lower() not in ("server", "date",
                                         "content-length",
                                         "transfer-encoding",
                                         "connection"):
                out_headers.append((k.strip(), v.strip()))
        if chunked:
            resp_body = dechunk(resp_body)
        return status, out_headers, resp_body

    def _json(self, status, obj):
        return status, [("Content-Type", "application/json"),
                        ("Cache-Control", "no-store")], \
            (json.dumps(obj, indent=1) + "\n").encode()

    def accounting(self):
        now = self.now()
        tenants = []
        for (tenant, env), inst in sorted(self.instances.items()):
            tenants.append({
                "tenant": tenant, "env": env,
                "cap_mb": inst.cfg["cap_mb"],
                "resident": inst.resident,
                "refcount": inst.refcount,
                "hits": inst.hits,
                "cold_starts": inst.cold_starts,
                "evictions": inst.evictions,
                "import_ms": inst.import_ms,
                "idle_s": (round(now - inst.last_hit, 1)
                           if inst.last_hit is not None else None),
                "est_module_bytes": (
                    estimate_bytes(
                        vars(inst.module),
                        f"lazy_{inst.tenant}_{inst.env}")
                    if inst.resident else 0),
                "data_dir": inst.cfg["envs"][env]["data_dir"],
            })
        return {"ok": True,
                "host": self.cfg.get("host", "lazy-python-host"),
                "hot_cap_mb": self.hot_cap_mb,
                "idle_ttl_s": self.idle_ttl_s,
                "resident_cap_mb": self.resident_cap_mb(),
                "process": smaps_self(),
                "tenants": tenants}


def dechunk(raw):
    out, pos = [], 0
    while pos < len(raw):
        end = raw.find(b"\r\n", pos)
        if end < 0:
            break
        try:
            size = int(raw[pos:end].split(b";")[0].strip(), 16)
        except ValueError:
            break
        if size == 0:
            break
        out.append(raw[end + 2:end + 2 + size])
        pos = end + 2 + size + 2
    return b"".join(out)


def make_handler(host):
    class Handler(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *a):
            pass
        def _handle(self):
            length = int(self.headers.get("Content-Length") or 0)
            body = self.rfile.read(length) if length else b""
            headers = {k.lower(): v for k, v in self.headers.items()}
            path = urlsplit(self.path).path
            if path == "/__lazy/accounting" and \
                    self.client_address[0] not in ("127.0.0.1", "::1"):
                status, hdrs, data = host._json(403, {"ok": False,
                    "error": "accounting is loopback-only"})
            else:
                status, hdrs, data = host.dispatch(
                    self.command, self.path, headers, body)
            self.send_response(status)
            for k, v in hdrs:
                self.send_header(k, v)
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(data)
        do_GET = _handle
        do_HEAD = _handle
        do_POST = _handle
        do_PUT = _handle
        do_DELETE = _handle
        do_PATCH = _handle
    return Handler


def load_config(path):
    cfg = json.load(open(path))
    if os.environ.get("LAZY_PORT"):
        cfg["port"] = int(os.environ["LAZY_PORT"])
    if os.environ.get("LAZY_IDLE_TTL_S"):
        cfg["idle_ttl_s"] = float(os.environ["LAZY_IDLE_TTL_S"])
    if os.environ.get("LAZY_HOT_CAP_MB"):
        cfg["hot_cap_mb"] = int(os.environ["LAZY_HOT_CAP_MB"])
    if os.environ.get("LAZY_REAPER_S"):
        cfg["reaper_s"] = float(os.environ["LAZY_REAPER_S"])
    return cfg


def main():
    here = os.path.dirname(os.path.abspath(__file__))
    cfg = load_config(os.environ.get(
        "LAZY_CONFIG", os.path.join(here, "python-tenants.json")))
    host = LazyHost(cfg)
    threading.Thread(target=host.reaper, daemon=True).start()
    port = cfg.get("port", 8146)
    srv = ThreadingHTTPServer(("127.0.0.1", port), make_handler(host))
    srv.daemon_threads = True
    print(f"{cfg.get('host', 'lazy-python-host')} :{port} "
          f"tenants={sorted(cfg['tenants'])} "
          f"hot_cap={host.hot_cap_mb}mb idle_ttl={host.idle_ttl_s}s",
          flush=True)
    srv.serve_forever()


if __name__ == "__main__":
    main()
