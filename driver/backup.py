#!/usr/bin/env python3
"""backup cli — trigger, status, restore drill.

oz dec 12 2026: durable storage outside the cloud boxes, both
destinations (s3 + r2), either sufficient to restore. the
service runs hourly on ec2 (systemd timer); this cli is the
human/agent surface:

    driver/backup.py run [--reason "..."]   POST /budget/backup
    driver/backup.py status                 GET /budget/backup
    driver/backup.py drill --dest s3|r2 [--target DIR]
        restore latest from that destination ONLY into a scratch
        dir, boot the service against restored data on a scratch
        port, verify ledger counts / active bundles / switches /
        token data, print evidence. credentials from env
        (BACKUP_S3_* / BACKUP_R2_*) or ~/.aws for s3.

exit codes: 0 ok, 4 api/credential unreachable, 5 backup or
drill failed, 6 usage.
"""

import configparser
import json
import os
import sqlite3
import subprocess
import sys
import tempfile
import time
import urllib.error
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
sys.path.insert(0, os.path.join(ROOT, "service"))
import backup as backup_channel  # noqa: E402

API = os.environ.get("BUDGET_API", "https://api.casuconsulto.click")


def _token():
    path = os.path.expanduser("~/.config/deploy-budget/token")
    if os.path.isfile(path):
        with open(path) as fh:
            return fh.read().strip()
    return os.environ.get("BUDGET_TOKEN", "")


def _api_transport():
    """shared curl transport (driver/api_transport.py beside
    this file), loaded by path under a stable name: driver
    scripts are run/imported by file path, so a plain sibling
    import may not resolve."""
    import importlib.util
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


def _api(method, path, payload=None):
    """(http_status, parsed_json) for any http response, error
    statuses included (empty error body -> {}). transport
    failure raises TransportError; main maps it to exit 4.
    no retries: a lost run POST may have landed.

    curl transport via driver/api_transport.py (shared with
    deploy/ingest/switch): the vm egress proxy truncates large
    urllib responses (proven dec 14 2026). token rides stdin
    config, body a temp file; neither ever argv. the drill's
    localhost checks below stay urllib — 127.0.0.1 never
    crosses the proxy."""
    tok = _token()
    transport = _api_transport()
    status, body = transport.curl_call(
        method, path, API + path,
        [("Authorization", f"Bearer {tok}"),
         ("Content-Type", "application/json")],
        json.dumps(payload).encode() if payload else None,
        180, redact=tok or None, body_prefix="backup-body-")
    if not body and status >= 400:
        return status, {}
    return status, json.loads(body)


def _ensure_s3_env():
    """Fill BACKUP_S3_* from ~/.aws when not already set (vm
    drill convenience; values never printed)."""
    if os.environ.get("BACKUP_S3_BUCKET"):
        return
    os.environ.setdefault(
        "BACKUP_S3_BUCKET",
        "casuconsulto-deploy-backup-016650686221")
    creds = os.path.expanduser("~/.aws/credentials")
    if os.path.isfile(creds) and not os.environ.get(
            "AWS_ACCESS_KEY_ID"):
        parser = configparser.ConfigParser()
        parser.read(creds)
        if parser.has_section("default"):
            os.environ["AWS_ACCESS_KEY_ID"] = parser.get(
                "default", "aws_access_key_id", fallback="")
            os.environ["AWS_SECRET_ACCESS_KEY"] = parser.get(
                "default", "aws_secret_access_key", fallback="")


def drill(dest_name, target=None):
    """Restore from one destination only + boot + verify."""
    _ensure_s3_env()
    dests = backup_channel.destinations_from_env()
    if dest_name not in dests:
        print(json.dumps({"ok": False, "error":
                          f"destination {dest_name} not "
                          "configured (credentials missing)"}))
        return 4
    target = target or tempfile.mkdtemp(prefix="restore-drill-")
    evidence = backup_channel.restore_from(dests[dest_name],
                                           target)
    manifest = evidence["manifest"]
    db = os.path.join(target, "data", "budget.db")
    conn = sqlite3.connect(f"file:{db}?mode=ro", uri=True)
    counts = {}
    for table in ("ledger", "ingest_bundles",
                  "ingest_activations"):
        counts[table] = conn.execute(
            f"SELECT COUNT(*) FROM {table}").fetchone()[0]
    switches = [dict(zip(("slug", "mode"), row)) for row in
                conn.execute("SELECT slug, mode FROM env_switches "
                             "ORDER BY slug")]
    tokens = conn.execute(
        "SELECT COUNT(*) FROM ledger WHERE deploy_token "
        "IS NOT NULL").fetchone()[0]
    conn.close()
    counts_match = all(
        counts[t] == manifest["counts"].get(t) for t in counts)
    # boot the real service against restored data, scratch port
    port = 18099
    env = dict(os.environ, BUDGET_PORT=str(port), BUDGET_DB=db,
               INGEST_ROOT=os.path.join(target, "data", "ingest"),
               BUDGET_TOKEN="drill-token")
    proc = subprocess.Popen(
        [sys.executable, os.path.join(ROOT, "service", "app.py")],
        env=env, stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL)
    checks = {}
    try:
        deadline = time.time() + 20
        while time.time() < deadline:
            try:
                with urllib.request.urlopen(
                        f"http://127.0.0.1:{port}/budget/health",
                        timeout=2) as resp:
                    checks["health"] = resp.status
                break
            except Exception:
                time.sleep(0.5)
        for project in sorted(manifest["pointers"]):
            # .deploy-token proves token-era bundles; older
            # bundles (projects-hub seed) have none, so fall
            # back to the bundle root / registry file serving.
            status = None
            for rel in (".deploy-token", "", "registry.json",
                        "index.html"):
                url = (f"http://127.0.0.1:{port}/ingest/"
                       f"{project}/active/{rel}")
                try:
                    with urllib.request.urlopen(
                            url, timeout=5) as r:
                        status = r.status
                        checks[f"active:{project}:via"] = \
                            rel or "(root)"
                        break
                except urllib.error.HTTPError as exc:
                    status = exc.code
            checks[f"active:{project}"] = status
        req = urllib.request.Request(
            f"http://127.0.0.1:{port}/budget/switch",
            headers={"Authorization": "Bearer drill-token"})
        with urllib.request.urlopen(req, timeout=5) as resp:
            checks["switch_api"] = json.loads(
                resp.read())["switches"]
    finally:
        proc.terminate()
        proc.wait(timeout=10)
    ok = (counts_match and checks.get("health") == 200 and all(
        v == 200 for k, v in checks.items()
        if k.startswith("active:") and not k.endswith(":via")))
    print(json.dumps({
        "ok": ok, "destination": dest_name, "target": target,
        "manifest_created_at": manifest["created_at"],
        "manifest_sha256": manifest.get("manifest_sha256"),
        "ledger_sha256": manifest["ledger_sha256"],
        "counts_restored": counts,
        "counts_in_manifest": manifest["counts"],
        "counts_match": counts_match,
        "objects_restored": evidence["objects_restored"],
        "pointers": manifest["pointers"],
        "switches": switches,
        "ledger_rows_with_deploy_token": tokens,
        "boot_checks": checks,
    }, indent=1))
    return 0 if ok else 5


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if not argv:
        print(__doc__, file=sys.stderr)
        return 6
    cmd = argv[0]
    try:
        if cmd == "status":
            code, body = _api("GET", "/budget/backup")
            print(json.dumps(body, indent=1))
            return 0 if code == 200 else 4
        if cmd == "run":
            reason = None
            if "--reason" in argv:
                reason = argv[argv.index("--reason") + 1]
            code, body = _api("POST", "/budget/backup", {
                "requester": "driver/backup.py",
                "reason": reason})
            print(json.dumps(body, indent=1))
            return 0 if body.get("ok") else 5
    except _api_transport().TransportError as exc:
        print(json.dumps({"ok": False, "error": str(exc)}))
        return 4
    if cmd == "drill":
        dest = target = None
        args = argv[1:]
        while args:
            flag = args.pop(0)
            if flag == "--dest":
                dest = args.pop(0)
            elif flag == "--target":
                target = args.pop(0)
        if not dest:
            print("drill needs --dest s3|r2", file=sys.stderr)
            return 6
        return drill(dest, target)
    print(__doc__, file=sys.stderr)
    return 6


if __name__ == "__main__":
    raise SystemExit(main())
