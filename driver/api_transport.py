#!/usr/bin/env python3
"""shared curl transport for driver api clients (deploy, ingest,
switch, backup).

curl, not urllib: the vm egress proxy truncates/resets large
urllib responses mid-body (proven dec 12 + dec 14 2026 — ingest
ship reported failure after activate had succeeded server-side).
curl gets the whole body (same fix as blog/client.py).

url/method/headers ride curl's stdin config (`-K -`), so a bearer
token never appears in argv; the body goes via a temp file,
likewise never argv, removed after the call.

contract: returns (http_status, body_bytes) for any http response
the server actually sent, including 4xx/5xx — status policy is
the caller's. transport failure (curl nonzero exit incl. partial
transfer, timeout, no http code) raises TransportError.
"""

import os
import subprocess
import tempfile


class TransportError(Exception):
    """no http response was reliably received."""


def curl_escape(value, what):
    """escape a value for a double-quoted curl config string.

    backslash/quote are escaped; control characters (newlines
    above all) are refused outright — they have no legitimate
    place in a url/method/header here, and a raw newline in the
    stdin config would inject a whole extra config directive."""
    if any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value):
        raise TransportError(
            f"unsafe {what} for curl config: control character")
    return value.replace("\\", "\\\\").replace('"', '\\"')


def curl_call(method, path, url, headers, data, timeout,
              redact=None, body_prefix="api-body-"):
    """one http call over curl. headers: [(name, value)];
    data: bytes or None. redact: secret scrubbed from error
    detail. raises TransportError on transport failure."""
    config = [
        f'url = "{curl_escape(url, "url")}"',
        f'request = "{curl_escape(method, "method")}"',
        *(f'header = "{curl_escape(f"{name}: {value}", "header")}"'
          for name, value in headers),
        "silent",
        "show-error",
        f"max-time = {timeout:g}",
        'write-out = "\\n%{http_code}"',
    ]
    tmp = None
    try:
        if data is not None:
            fd, tmp = tempfile.mkstemp(
                prefix=body_prefix, suffix=".bin")
            with os.fdopen(fd, "wb") as fh:
                fh.write(data)
            config.append(
                f'data-binary = "@{curl_escape(tmp, "body path")}"')
        try:
            proc = subprocess.run(
                ["curl", "-K", "-"],
                input="\n".join(config).encode(),
                capture_output=True,
                timeout=timeout + 10)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise TransportError(
                f"api unreachable on {method} {path}: {exc}")
    finally:
        if tmp:
            try:
                os.unlink(tmp)
            except OSError:
                pass
    body, sep, code = proc.stdout.rpartition(b"\n")
    if proc.returncode != 0 or not sep or not code.isdigit() \
            or int(code) == 0:
        detail = proc.stderr.decode(errors="replace").strip()
        if redact:
            detail = detail.replace(redact, "<redacted>")
        raise TransportError(
            f"api unreachable on {method} {path}: "
            f"curl exit {proc.returncode}, "
            f"http {code.decode(errors='replace') or 'none'}"
            + (f": {detail[:500]}" if detail else ""))
    return int(code), body


def load():
    """load this module under a stable sys.modules name, for
    driver scripts imported by file path (tests, ci.py) where a
    plain sibling import may not resolve. callers in driver/
    use their own copy of this loader; this one exists so tests
    can reach the same module object the drivers use."""
    import importlib.util
    import sys
    from pathlib import Path
    name = "deploy_budget_api_transport"
    if name in sys.modules:
        return sys.modules[name]
    path = Path(__file__).resolve().parent / "api_transport.py"
    spec = importlib.util.spec_from_file_location(name, path)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[name] = mod
    spec.loader.exec_module(mod)
    return mod
