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
- per-env code trees (wave 3b blog-web): an env may override
  `module`/`siblings`, so prod and preview run different code
  copies of one tenant (preview-first deploys, switch serves
  preview until prod catches up) with env vars partitioned as
  usual. tenant-level module/siblings remain the default.
- package tenants (wave 3, aohell): config `package` +
  per-env `package_dir` + dotted `module` (e.g. aohell.service)
  load as a namespaced package per instance, relative imports
  intact; every submodule's `os` is re-shimmed to the instance
  environ after import. optional `app_factory` (attr on the
  module, called with the instance environ) builds app state
  handed to the handler as `server.app`. optional
  `strip_prefix` mounts root-path tenants under /<tenant>.
- streaming dispatch (wave 3b aohell unblock): the tenant
  handler's wfile is a streaming writer, not a BytesIO. response
  headers are forwarded the moment the tenant emits them and
  body bytes are forwarded as written (chunked tenant framing
  is dechunked incrementally, payload pieces forwarded as they
  arrive), so a streaming tenant (aohell generation, baud
  throttle) reaches the client progressively instead of whole
  after generation completes. client disconnect surfaces as
  BrokenPipeError at the tenant's own wfile write/flush, exactly
  as on a socket, so tenants that drain-to-canonize on
  disconnect keep that behavior. a tenant failure after headers
  aborts the client connection without a terminating chunk
  (truncation is visible, never a fake-complete body); before
  headers it is a 502. request bodies stay buffered (small:
  connect json, form posts; chunked request bodies are not
  accepted). the instance refcount is held for the whole
  stream, so eviction/hot-cap admission see it in flight.
  timeouts live in the router (per-tenant inactivity bound);
  the host itself imposes none.
- asgi tenants (lane C, tasks): config `asgi_app` (attr on the
  module, e.g. fastapi `app`) instead of `handler`. each
  instance owns one event-loop thread for its whole residency:
  lifespan.startup runs at import (fail-closed startup checks
  and seeding happen before first hit, exactly as under
  uvicorn), lifespan.shutdown at eviction, and every request
  runs on that same loop — an app whose handlers notify
  in-process subscribers (bidipoqo bridge sse queues) keeps
  single-loop semantics; per-request loops would strand them.
  request bodies arrive buffered (host contract above), so
  asgi tenants are for small-body apis; response bodies stream
  through on_chunk as the app emits them, client disconnect
  raises BrokenPipeError at the app's send and queues
  http.disconnect for its receive. config `sys_path` (tenant
  or per-env) prepends dependency dirs (a tenant venv's
  site-packages) before import and stays inserted — shared
  deps are charged to the host, not the tenant cap, and a
  second asgi tenant reuses the same fastapi/starlette graph.
  env partition is the os-shim rule as usual: call-time
  os.environ reads see the instance dict (sync endpoints run
  in starlette's threadpool, the shim is a module attribute so
  threads do not matter); top-level reads at import see the
  process env, so an app that captures secrets at import time
  (up) is not partitionable here.
"""
import asyncio, ctypes, gc, importlib, importlib.util, io, json, os, sys, threading, time
from email.message import Message
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from types import SimpleNamespace
from urllib.parse import unquote, urlsplit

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
        self.asgi_app = None
        self.loop = None
        self.loop_thread = None
        self._lifespan = None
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


class TenantStreamError(Exception):
    """tenant failed after response headers were emitted; the
    client connection must abort (no terminating chunk) so the
    truncation is visible instead of a fake-complete body."""


class _TenantWriter:
    """streaming wfile for a tenant handler: parses the status
    line + headers as the tenant emits them, then forwards body
    bytes as written. chunked tenant framing is dechunked
    incrementally (payload pieces forwarded as they arrive, not
    per completed chunk); content-length and close-delimited
    bodies forward raw. HEAD payload is parsed but suppressed.
    on_headers(status, [(k, v)], content_length, chunked) fires
    once; on_chunk(bytes) per forwarded piece. callback
    BrokenPipeError propagates into the tenant handler at its
    write/flush point, socket-identical."""

    def __init__(self, method, on_headers, on_chunk):
        self.method = method
        self.on_headers = on_headers
        self.on_chunk = on_chunk
        self.buf = bytearray()
        self.headers_sent = False
        self.status = None
        self.chunked = False
        self.content_length = None
        self.body_bytes = 0
        self._chunk_left = None   # None = expecting a size line
        self._chunk_done = False  # terminal 0 chunk seen
        self._trailer = False

    def write(self, data):
        if isinstance(data, str):
            data = data.encode()
        self.buf += data
        self._pump()
        return len(data)

    def flush(self):
        self._pump()

    def _pump(self):
        if not self.headers_sent:
            end = self.buf.find(b"\r\n\r\n")
            if end < 0:
                if len(self.buf) > 65536:
                    raise TenantStreamError(
                        "tenant headers exceed 64k without "
                        "terminating")
                return
            head = bytes(self.buf[:end])
            del self.buf[:end + 4]
            lines = head.decode("iso-8859-1").split("\r\n")
            try:
                self.status = int(lines[0].split()[1])
            except (IndexError, ValueError):
                raise TenantStreamError(
                    "tenant handler produced a bad status line")
            out = []
            for line in lines[1:]:
                k, _, v = line.partition(":")
                lk = k.strip().lower()
                if lk == "transfer-encoding" \
                        and "chunked" in v.lower():
                    self.chunked = True
                elif lk == "content-length":
                    try:
                        self.content_length = int(v.strip())
                    except ValueError:
                        pass
                if lk not in ("server", "date", "content-length",
                              "transfer-encoding", "connection"):
                    out.append((k.strip(), v.strip()))
            self.headers_sent = True
            self.on_headers(self.status, out,
                            self.content_length, self.chunked)
        if self.chunked:
            self._pump_chunked()
        elif self.buf:
            data = bytes(self.buf)
            del self.buf[:]
            self._emit(data)

    def _emit(self, data):
        if not data:
            return
        self.body_bytes += len(data)
        if self.method != "HEAD":
            self.on_chunk(data)

    def _pump_chunked(self):
        while True:
            if self._chunk_done:
                # trailers up to the blank line, then ignore
                end = self.buf.find(b"\r\n\r\n")
                if end >= 0:
                    del self.buf[:end + 4]
                    self._trailer = True
                elif self.buf == b"\r\n":
                    del self.buf[:]
                    self._trailer = True
                return
            if self._chunk_left is None:
                end = self.buf.find(b"\r\n")
                if end < 0:
                    return
                line = bytes(self.buf[:end])
                del self.buf[:end + 2]
                try:
                    size = int(line.split(b";")[0].strip(), 16)
                except ValueError:
                    raise TenantStreamError(
                        "tenant chunked body: bad chunk size")
                if size == 0:
                    self._chunk_done = True
                    continue
                self._chunk_left = size
            if not self.buf:
                return
            take = min(len(self.buf), self._chunk_left)
            data = bytes(self.buf[:take])
            del self.buf[:take]
            self._chunk_left -= take
            self._emit(data)
            if self._chunk_left == 0:
                # chunk payload is followed by CRLF; it may not
                # have arrived yet (split write) — wait for it
                if len(self.buf) < 2:
                    return
                if self.buf[:2] == b"\r\n":
                    del self.buf[:2]
                self._chunk_left = None

    def finish(self):
        """handler returned: validate the body is complete.
        raises TenantStreamError on truncation (headers already
        emitted, so the caller aborts the client connection)."""
        self._pump()
        if not self.headers_sent:
            raise TenantStreamError(
                "tenant handler produced no response")
        if self.chunked and not self._chunk_done:
            raise TenantStreamError(
                "tenant chunked body ended without terminal "
                "chunk")
        if not self.chunked and self.content_length is not None \
                and self.method != "HEAD" \
                and self.body_bytes != self.content_length:
            raise TenantStreamError(
                f"tenant body {self.body_bytes} bytes != "
                f"content-length {self.content_length}")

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

    def _finish_import(self, inst, mod, environ, t0):
        """common tail of _import: handler class, app factory,
        or asgi app + loop thread + lifespan startup. raises
        Refusal on any failure; caller has already registered
        the module, so failure here must unregister it (the
        instance never becomes resident)."""
        inst.module = mod
        try:
            factory = inst.cfg.get("app_factory")
            if factory:
                inst.app = getattr(mod, factory)(environ)
            asgi_attr = inst.cfg.get("asgi_app")
            if asgi_attr:
                inst.asgi_app = getattr(mod, asgi_attr)
                self._asgi_start(inst)
            else:
                inst.handler_cls = getattr(
                    mod, inst.cfg.get("handler", "Handler"))
        except Refusal:
            self._unregister(inst)
            raise
        except Exception as e:
            self._unregister(inst)
            raise Refusal(502, {"ok": False, "error":
                f"tenant import failed: {type(e).__name__}: {e}"})
        inst.cold_starts += 1
        inst.loaded_at = self.now()
        inst.import_ms = round((self.now() - t0) * 1000, 1)

    def _unregister(self, inst):
        ns = f"lazy_{inst.tenant}_{inst.env}"
        for name in [n for n in sys.modules
                     if n == ns or n.startswith(ns + ".")]:
            sys.modules.pop(name, None)
        for stem in inst.sibling_names:
            sys.modules.pop(stem, None)
        inst.module = None
        inst.handler_cls = None
        inst.app = None
        inst.asgi_app = None
        inst.sibling_names = []

    # -- asgi tenants --------------------------------------------------
    def _asgi_start(self, inst):
        """one event-loop thread per resident asgi instance;
        lifespan.startup must complete (or the app must return
        from lifespan, the no-lifespan shape) before the
        instance serves. a startup failure is an import
        failure: the tenant refuses, it never half-serves."""
        loop = asyncio.new_event_loop()
        inst.loop = loop
        inst.loop_thread = threading.Thread(
            target=loop.run_forever, daemon=True,
            name=f"lazy-asgi-{inst.tenant}-{inst.env}")
        inst.loop_thread.start()

        async def lifespan():
            inbox, outbox = asyncio.Queue(), asyncio.Queue()
            inst._lifespan = (inbox, outbox)
            scope = {"type": "lifespan",
                     "asgi": {"version": "3.0",
                              "spec_version": "2.0"}}
            task = asyncio.ensure_future(
                inst.asgi_app(scope, inbox.get, outbox.put))
            await inbox.put({"type": "lifespan.startup"})
            done, _ = await asyncio.wait(
                {task, asyncio.ensure_future(outbox.get())},
                return_when=asyncio.FIRST_COMPLETED)
            if task in done:
                task.result()  # raises if lifespan blew up;
                # checked first so a startup.failed message
                # never leaves the task exception unretrieved
                return None  # app has no lifespan handling
            for d in done:
                msg = d.result()
                if msg["type"] == "lifespan.startup.failed":
                    raise RuntimeError(
                        msg.get("message") or "lifespan startup "
                        "failed")
            return task

        fut = asyncio.run_coroutine_threadsafe(lifespan(), loop)
        try:
            inst._lifespan_task = fut.result(
                timeout=inst.cfg.get("asgi_startup_timeout_s", 30))
        except Exception as e:
            self._asgi_stop(inst)
            raise Refusal(502, {"ok": False, "error":
                f"tenant asgi startup failed: "
                f"{type(e).__name__}: {e}"})

    def _asgi_stop(self, inst):
        """best-effort lifespan.shutdown, then stop the loop.
        called from eviction (refcount 0, nothing in flight)
        and from failed startup; never blocks eviction long."""
        loop, thread = inst.loop, inst.loop_thread
        inst.loop = inst.loop_thread = None
        if loop is None:
            return
        task = getattr(inst, "_lifespan_task", None)
        if task is not None and inst._lifespan is not None:
            inbox, outbox = inst._lifespan

            async def shutdown():
                await inbox.put({"type": "lifespan.shutdown"})
                try:
                    await asyncio.wait_for(outbox.get(), 2)
                except asyncio.TimeoutError:
                    pass
            try:
                asyncio.run_coroutine_threadsafe(
                    shutdown(), loop).result(timeout=3)
            except Exception:
                pass
        inst._lifespan = None
        inst._lifespan_task = None
        loop.call_soon_threadsafe(loop.stop)
        if thread is not None:
            thread.join(timeout=2)
        try:
            loop.close()
        except Exception:
            pass

    def _import(self, inst):
        t0 = self.now()
        environ = self.instance_env(inst)
        self.ensure_dirs(inst)
        ecfg = inst.cfg["envs"][inst.env]
        # dependency dirs (tenant venv site-packages) stay
        # inserted: request-time lazy imports resolve, and a
        # second asgi tenant shares the imported graph.
        for path in reversed(ecfg.get("sys_path") or
                             inst.cfg.get("sys_path") or []):
            if path not in sys.path:
                sys.path.insert(0, path)
        if inst.cfg.get("package"):
            try:
                mod = self._import_package(inst, environ)
            except Exception as e:
                raise Refusal(502, {"ok": False, "error":
                    f"tenant import failed: {type(e).__name__}: {e}"})
            self._finish_import(inst, mod, environ, t0)
            return
        siblings = []          # namespaced module names
        plain = {}             # stem -> prior sys.modules entry
        try:
            for path in ecfg.get("siblings") or \
                    inst.cfg.get("siblings") or []:
                stem = os.path.splitext(os.path.basename(path))[0]
                ns = f"lazy_{inst.tenant}_{inst.env}_{stem}"
                sibling = self._load_module(ns, path, environ)
                siblings.append(ns)
                plain[stem] = sys.modules.get(stem)
                sys.modules[stem] = sibling
            name = f"lazy_{inst.tenant}_{inst.env}"
            mod = self._load_module(
                name, ecfg.get("module") or inst.cfg["module"],
                environ)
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
        inst.sibling_names = siblings
        self._finish_import(inst, mod, environ, t0)

    def _evict_locked(self, inst, reason):
        if not inst.resident:
            return False
        if inst.asgi_app is not None:
            self._asgi_stop(inst)
        self._unregister(inst)
        inst.evictions += 1
        gc.collect()
        malloc_trim()
        return True

    def resident_cap_mb(self):
        return sum(i.cfg["cap_mb"] for i in self.instances.values()
                   if i.resident)

    def acquire(self, tenant, env):
        # bounded admission wait: when every resident tenant is
        # in flight (streaming generation, nested tenant calls
        # like blog-web -> blog api), a brief wait for one to go
        # idle beats an immediate 503 — wave 3b flips landing
        # together made hot-cap refusals canonical 502s while
        # actual host pss was ~28mb. still a hard refusal after
        # the wait; the cap itself does not move.
        deadline = time.monotonic() + self.cfg.get(
            "admission_wait_s", 3)
        while True:
            try:
                return self._acquire_once(tenant, env)
            except Refusal as r:
                if r.status != 503 or \
                        time.monotonic() >= deadline:
                    raise
                time.sleep(0.05)

    def _acquire_once(self, tenant, env):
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
        """buffered form (tests, in-process callers): headers is a
        dict with lower-case keys; returns
        (status, [(k, v)], body_bytes). collects the stream; a
        tenant failure after headers still collapses to 502 here
        because nothing reached a client yet."""
        got = {}

        def on_headers(status, hdrs, content_length, chunked):
            got["status"] = status
            got["headers"] = hdrs
            got["body"] = bytearray()

        def on_chunk(data):
            got["body"] += data

        try:
            self.dispatch_stream(method, path, headers, body,
                                 on_headers, on_chunk)
        except TenantStreamError as e:
            return self._json(502, {"ok": False, "error": str(e)})
        return got["status"], got["headers"], bytes(got["body"])

    def dispatch_stream(self, method, path, headers, body,
                        on_headers, on_chunk):
        """streaming form: on_headers(status, [(k, v)],
        content_length, chunked) fires when the tenant emits
        headers, on_chunk(bytes) as body bytes arrive. refusals
        and pre-header tenant failures emit a json response
        through the same callbacks; post-header failures raise
        TenantStreamError (caller aborts the client connection);
        client disconnect raises BrokenPipeError out of the
        callbacks, through the tenant, and out of here."""
        url = urlsplit(path)

        def emit(status, hdrs, data):
            on_headers(status, hdrs, len(data), False)
            if data and method != "HEAD":
                on_chunk(data)

        def emit_json(status, obj):
            _, hdrs, data = self._json(status, obj)
            emit(status, hdrs, data)

        if url.path == "/__lazy/health":
            return emit_json(200, {"ok": True,
                "service": self.cfg.get("host", "lazy-python-host"),
                "tenants": sorted(self.cfg["tenants"]),
                "resident": [f"{t}/{e}" for (t, e), i
                             in sorted(self.instances.items())
                             if i.resident]})
        if url.path == "/__lazy/accounting":
            return emit_json(200, self.accounting())
        if url.path == "/.deploy-token":
            token_file = self.cfg.get("token_file")
            try:
                data = open(token_file, "rb").read()
                return emit(200, [("Content-Type", "text/plain"),
                                  ("Cache-Control", "no-store")],
                            data)
            except (OSError, TypeError):
                return emit_json(404, {"ok": False,
                                       "error": "no deploy token"})
        segment = url.path.lstrip("/").split("/", 1)[0]
        tenant = headers.get("x-casu-tenant")
        env = headers.get("x-casu-env")
        if not tenant or not env:
            return emit_json(403, {"ok": False, "error":
                "missing router env assertion "
                "(x-casu-tenant/x-casu-env); refusing"})
        if tenant != segment or tenant not in self.cfg["tenants"]:
            return emit_json(403, {"ok": False, "error":
                f"tenant assertion {tenant!r} does not match path "
                f"tenant {segment!r}; refusing"})
        if env not in ENVS:
            return emit_json(403, {"ok": False, "error":
                f"unknown env assertion {env!r}; refusing"})
        try:
            inst = self.acquire(tenant, env)
        except Refusal as r:
            return emit_json(r.status, r.payload)
        try:
            self._drive_stream(inst, method, path, headers, body,
                               on_headers, on_chunk, emit_json)
        finally:
            self.release(inst)

    def _drive_stream(self, inst, method, path, headers, body,
                      on_headers, on_chunk, emit_json):
        strip = inst.cfg.get("strip_prefix")
        if strip and (path == strip or path.startswith(strip + "/")
                      or path.startswith(strip + "?")):
            path = path[len(strip):] or "/"
            if path.startswith("?"):
                path = "/" + path
        if inst.asgi_app is not None:
            return self._drive_asgi(inst, method, path, headers,
                                    body, on_headers, on_chunk,
                                    emit_json)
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
        writer = _TenantWriter(method, on_headers, on_chunk)
        handler.wfile = writer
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
            return emit_json(405, {"ok": False,
                                   "error": "method not allowed"})
        try:
            fn()
            writer.finish()
        except (BrokenPipeError, ConnectionResetError):
            # client gone; the tenant either caught it and
            # drained (aohell canonizes) or it propagated here.
            raise
        except TenantStreamError:
            if writer.headers_sent:
                raise
            return emit_json(502, {"ok": False, "error":
                "tenant handler produced no valid response"})
        except Exception as e:
            if writer.headers_sent:
                raise TenantStreamError(
                    f"tenant handler failed mid-stream: "
                    f"{type(e).__name__}: {e}")
            return emit_json(502, {"ok": False, "error":
                f"tenant handler failed: {type(e).__name__}: {e}"})


    def _drive_asgi(self, inst, method, path, headers, body,
                    on_headers, on_chunk, emit_json):
        """run one http scope on the instance loop; the calling
        host thread waits, response chunks forward as emitted.
        same failure contract as handler tenants: pre-header
        failure is a 502 json, post-header failure raises
        TenantStreamError, client disconnect raises
        BrokenPipeError through the app's send."""
        url = urlsplit(path)
        xff = (headers.get("x-forwarded-for") or "") \
            .split(",")[0].strip()
        raw_headers = []
        for k, v in headers.items():
            if k not in ("x-casu-tenant", "x-casu-env"):
                raw_headers.append(
                    (k.encode("latin-1"), v.encode("latin-1")))
        if body and not any(k == b"content-length"
                            for k, _ in raw_headers):
            raw_headers.append(
                (b"content-length", str(len(body)).encode()))
        host = (headers.get("x-forwarded-host")
                or headers.get("host") or "lazy-python-host")
        scope = {
            "type": "http", "asgi": {"version": "3.0"},
            "http_version": "1.1", "method": method,
            "scheme": headers.get("x-forwarded-proto") or "http",
            "path": unquote(url.path),
            "raw_path": url.path.encode("latin-1"),
            "query_string": url.query.encode("latin-1"),
            "root_path": "", "headers": raw_headers,
            "client": (xff or "127.0.0.1", 0),
            "server": (host.split(":")[0],
                       self.cfg.get("port", 8146)),
        }
        state = {"headers": False, "bytes": 0,
                 "content_length": None}

        async def run():
            inbox = asyncio.Queue()
            await inbox.put({"type": "http.request",
                             "body": body or b"",
                             "more_body": False})

            async def receive():
                return await inbox.get()

            async def send(msg):
                if msg["type"] == "http.response.start":
                    out = []
                    for k, v in msg.get("headers") or []:
                        lk = k.decode("latin-1").lower()
                        if lk == "content-length":
                            try:
                                state["content_length"] = int(v)
                            except ValueError:
                                pass
                        if lk not in ("content-length",
                                      "transfer-encoding",
                                      "connection"):
                            out.append((k.decode("latin-1"),
                                        v.decode("latin-1")))
                    state["headers"] = True
                    on_headers(
                        msg["status"], out,
                        state["content_length"],
                        state["content_length"] is None
                        and msg["status"] not in (204, 304))
                elif msg["type"] == "http.response.body":
                    data = msg.get("body") or b""
                    if data:
                        state["bytes"] += len(data)
                        if method != "HEAD":
                            try:
                                on_chunk(data)
                            except (BrokenPipeError,
                                    ConnectionResetError):
                                inbox.put_nowait(
                                    {"type": "http.disconnect"})
                                raise
                # http.response.trailers: dropped, host framing
                # has no trailer channel (handler tenants same)
            await inst.asgi_app(scope, receive, send)

        fut = asyncio.run_coroutine_threadsafe(run(), inst.loop)
        try:
            fut.result()
        except (BrokenPipeError, ConnectionResetError):
            raise
        except Exception as e:
            if state["headers"]:
                raise TenantStreamError(
                    f"tenant asgi app failed mid-stream: "
                    f"{type(e).__name__}: {e}")
            return emit_json(502, {"ok": False, "error":
                f"tenant asgi app failed: "
                f"{type(e).__name__}: {e}"})
        if not state["headers"]:
            return emit_json(502, {"ok": False, "error":
                "tenant asgi app produced no response"})
        if state["content_length"] is not None \
                and method != "HEAD" \
                and state["bytes"] != state["content_length"]:
            raise TenantStreamError(
                f"tenant body {state['bytes']} bytes != "
                f"content-length {state['content_length']}")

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
            state = {"headers": False, "chunked": False}

            def on_headers(status, hdrs, content_length, chunked):
                self.send_response(status)
                for k, v in hdrs:
                    self.send_header(k, v)
                if status in (204, 304):
                    pass
                elif chunked or content_length is None:
                    self.send_header("Transfer-Encoding", "chunked")
                    state["chunked"] = True
                else:
                    self.send_header("Content-Length",
                                     str(content_length))
                self.end_headers()
                self.wfile.flush()
                state["headers"] = True

            def on_chunk(data):
                if state["chunked"]:
                    self.wfile.write(
                        b"%x\r\n" % len(data) + data + b"\r\n")
                else:
                    self.wfile.write(data)
                self.wfile.flush()

            try:
                if path == "/__lazy/accounting" and \
                        self.client_address[0] not in ("127.0.0.1",
                                                       "::1"):
                    status, hdrs, data = host._json(403, {
                        "ok": False,
                        "error": "accounting is loopback-only"})
                    on_headers(status, hdrs, len(data), False)
                    if self.command != "HEAD":
                        on_chunk(data)
                else:
                    host.dispatch_stream(self.command, self.path,
                                         headers, body,
                                         on_headers, on_chunk)
            except TenantStreamError:
                # post-header tenant failure: abort without the
                # terminating chunk so truncation is visible.
                self.close_connection = True
                try:
                    self.wfile.flush()
                    self.connection.shutdown(2)
                except OSError:
                    pass
                return
            except (BrokenPipeError, ConnectionResetError):
                self.close_connection = True
                return
            if state["chunked"]:
                try:
                    self.wfile.write(b"0\r\n\r\n")
                    self.wfile.flush()
                except (BrokenPipeError, ConnectionResetError):
                    self.close_connection = True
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
