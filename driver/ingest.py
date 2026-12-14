#!/usr/bin/env python3
"""ingest client: build, submit, activate, roll back bundles.

usage:
    ingest.py bundle  --dir DIR --project X --kind data \
        --requester NAME --what "..." --why-now "..." \
        --tests-suite "..." --tests-passed N --tests-failed N \
        [--commit SHA] [--parity-passed] [--out bundle.tar.gz] \
        [--verify-url URL [--verify-contains STR]]... \
        [--entrypoint name=path]... [--exclude GLOB]...
    ingest.py submit  <bundle.tar.gz> [--project X]
    ingest.py activate <project> <bundle_id>
    ingest.py rollback <project>
    ingest.py status  [project]
    ingest.py ship    (bundle flags)   # bundle + submit + activate

the bundle is the standard form (docs/ingest.md): tar.gz with
manifest.json at the root, files hashed into the manifest,
provenance (requester + reason fields + test results) part of
the form. every bundle mints a deploy token
(`<project>-<128-bit base32>`, oz dec 11 2026): provenance
carries it, `.deploy-token` in the bundle serves it at
/ingest/<project>/active/.deploy-token, and activation records
it verified in the ledger. public nonce, not a credential. `bundle` walks --dir recursively, skipping .git,
__pycache__, and .harness; --exclude adds fnmatch globs over
relative paths. a root manifest.json in --dir is refused (the
generated manifest owns that name) unless excluded.

api: $INGEST_API_URL, default https://api.casuconsulto.click/ingest.
bearer token: $BUDGET_TOKEN or ~/.config/deploy-budget/token.
stdout is one json object; human notes go to stderr. exit codes
match driver/deploy.py: 0 ok, 4 api unreachable/auth, 5 shipment
failed (validation rejected, verify failed + rolled back),
6 usage error, 8 authority refused.

acting-tier enforcement (agent-onboarding spec 9, oz dec 14 2026):
ingest is a prod channel (oz-approved). --as <identity> defaults
to tacitus; mutating commands (ship/submit/activate/rollback)
refuse any non-operator identity always, exit 8, audit-logged to
the operator-repo audit log. a bundle/ship --requester of
agent:<name> is likewise refused at ship. local `bundle` builds
are not gated. default tacitus path unchanged.
"""

import argparse
import base64
import fnmatch
import gzip
import hashlib
import io
import json
import os
import secrets
import subprocess
import sys
import tarfile
import tempfile
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path

DEFAULT_API_URL = "https://api.casuconsulto.click/ingest"
KINDS = ("data", "template", "assets", "fragment")
SKIP_DIRS = {".git", "__pycache__", ".harness"}
EXIT_OK, EXIT_API, EXIT_SHIP, EXIT_USAGE, EXIT_AUTHORITY = 0, 4, 5, 6, 8
OPERATOR_IDENTITIES = {"oz", "tacitus"}


def note(msg):
    print(f"ingest-driver: {msg}", file=sys.stderr)


def emit(obj):
    print(json.dumps(obj, indent=2, sort_keys=True))


class UsageError(Exception):
    pass


class ApiUnreachable(Exception):
    """transport failure, auth failure, or 5xx: nothing was decided."""


# ------------------------------------------------------------------- api

class Api:
    """Thin client over the ingest api (see docs/ingest.md)."""

    def __init__(self, base=None, token=None, timeout=None):
        self.base = (base or os.environ.get(
            "INGEST_API_URL", DEFAULT_API_URL)).rstrip("/")
        self.token = token if token is not None else load_token()
        self.timeout = timeout or float(
            os.environ.get("INGEST_API_TIMEOUT", "30"))

    def call(self, method, path, payload=None, raw=None):
        """returns (http_status, parsed_json). 4xx bodies come back
        to the caller (validation/verify reports live there);
        transport/auth/5xx raise ApiUnreachable.

        curl transport, not urllib: the vm egress proxy
        truncates/resets large urllib responses mid-body — ship
        submit/activate responses failed twice dec 14 2026 while
        activate had already succeeded server-side, so the client
        reported failure for a shipment that landed. curl gets the
        whole body (same fix as blog/client.py). url/method/headers
        ride curl's stdin config (`-K -`), so the bearer token
        never appears in argv; the body (json payload or raw gzip
        bundle, which can be large) goes via a temp file, likewise
        never argv, removed after the call."""
        data = raw
        if payload is not None:
            data = json.dumps(payload).encode()
        headers = [
            ("content-type",
             "application/gzip" if raw is not None
             else "application/json"),
            ("user-agent", "deploy-budget ingest-driver"),
        ]
        if self.token:
            headers.append(("authorization",
                            f"Bearer {self.token}"))
        config = [
            f'url = "{_curl_escape(self.base + path, "url")}"',
            f'request = "{_curl_escape(method, "method")}"',
            *(f'header = "{_curl_escape(f"{name}: {value}", "header")}"'
              for name, value in headers),
            "silent",
            "show-error",
            f"max-time = {self.timeout:g}",
            'write-out = "\\n%{http_code}"',
        ]
        tmp = None
        try:
            if data is not None:
                fd, tmp = tempfile.mkstemp(
                    prefix="ingest-body-", suffix=".bin")
                with os.fdopen(fd, "wb") as fh:
                    fh.write(data)
                config.append(
                    f'data-binary = "@{_curl_escape(tmp, "body path")}"')
            try:
                proc = subprocess.run(
                    ["curl", "-K", "-"],
                    input="\n".join(config).encode(),
                    capture_output=True,
                    timeout=self.timeout + 10)
            except (OSError, subprocess.TimeoutExpired) as exc:
                raise ApiUnreachable(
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
            if self.token:
                detail = detail.replace(self.token, "<redacted>")
            raise ApiUnreachable(
                f"api unreachable on {method} {path}: "
                f"curl exit {proc.returncode}, "
                f"http {code.decode(errors='replace') or 'none'}"
                + (f": {detail[:500]}" if detail else ""))
        status = int(code)
        parsed = _parse_json(body)
        if status in (401, 403) or status >= 500:
            raise ApiUnreachable(
                f"api http {status} on {method} {path}: {parsed}")
        return status, parsed


def _curl_escape(value, what):
    """Escape a value for a double-quoted curl config string.

    backslash/quote are escaped; control characters (newlines
    above all) are refused outright — they have no legitimate
    place in a url/method/header here, and a raw newline in the
    stdin config would inject a whole extra config directive."""
    if any(ord(ch) < 0x20 or ord(ch) == 0x7f for ch in value):
        raise ApiUnreachable(
            f"unsafe {what} for curl config: control character")
    return value.replace("\\", "\\\\").replace('"', '\\"')


def _parse_json(raw):
    try:
        value = json.loads(raw.decode()
                           if isinstance(raw, bytes) else raw)
        return value if isinstance(value, dict) else {"value": value}
    except (ValueError, UnicodeDecodeError):
        return {}


def load_token():
    """Bearer token: $BUDGET_TOKEN, else the vm token file."""
    token = os.environ.get("BUDGET_TOKEN")
    if token:
        return token.strip()
    path = Path(os.environ.get(
        "INGEST_TOKEN_FILE",
        "~/.config/deploy-budget/token")).expanduser()
    if path.is_file():
        return path.read_text().strip() or None
    return None


# ---------------------------------------------------------------- bundle

def collect_files(directory, excludes=()):
    """{relative posix path: bytes} for a bundle source dir.

    skips .git/__pycache__/.harness anywhere in the tree and any
    path matching an --exclude glob. symlinks are refused rather
    than followed: a bundle must be self-contained bytes, and a
    link target outside the dir would smuggle unhashed content
    past the manifest's intent.
    """
    root = Path(directory).expanduser()
    if not root.is_dir():
        raise UsageError(f"--dir is not a directory: {root}")
    files = {}
    for path in sorted(root.rglob("*")):
        rel = path.relative_to(root).as_posix()
        if any(part in SKIP_DIRS for part in rel.split("/")):
            continue
        if any(fnmatch.fnmatch(rel, glob) for glob in excludes):
            continue
        if path.is_symlink():
            raise UsageError(
                f"symlink in bundle dir: {rel} (bundles carry "
                "bytes, not links; copy the target in or "
                "--exclude it)")
        if path.is_dir():
            continue
        if rel == "manifest.json":
            raise UsageError(
                "bundle dir has a root manifest.json; the "
                "generated manifest owns that name — rename it or "
                "--exclude manifest.json")
        files[rel] = path.read_bytes()
    if not files:
        raise UsageError(f"no files to bundle under {root}")
    return files


def git_commit(directory):
    """Short HEAD of the source dir's repo, or None."""
    try:
        out = subprocess.run(
            ["git", "-C", str(Path(directory).expanduser()),
             "rev-parse", "--short", "HEAD"],
            capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return None
    return out.stdout.strip() or None if out.returncode == 0 else None


def mint_token(project):
    raw = base64.b32encode(secrets.token_bytes(16)).decode()
    return f"{project}-{raw.rstrip('=').lower()}"


def build_manifest(files, project, kinds, requester, what, why_now,
                   tests_suite, tests_passed, tests_failed,
                   commit=None, parity_passed=False, verify=(),
                   entrypoints=None, built_at=None,
                   deploy_token=None, token_minted_at=None):
    """The form-1 manifest over {path: bytes} (docs/ingest.md)."""
    kinds = sorted({k.strip() for kind in kinds
                    for k in str(kind).split(",") if k.strip()})
    bad = [k for k in kinds if k not in KINDS]
    if not kinds or bad:
        raise UsageError(
            f"--kind must name one or more of {', '.join(KINDS)}"
            + (f"; got {bad}" if bad else ""))
    provenance = {
        "deploy_token": deploy_token,
        "token_minted_at": token_minted_at,
        "requester": requester,
        "reason_what": what,
        "reason_why_now": why_now,
        "tests": {"suite": tests_suite, "passed": tests_passed,
                  "failed": tests_failed},
    }
    if parity_passed:
        provenance["parity"] = {"passed": True}
        provenance["tests"]["parity_passed"] = True
    manifest = {
        "form": 1,
        "project": project,
        "commit": commit,
        "built_at": built_at or datetime.now().astimezone()
                    .isoformat(timespec="seconds"),
        "kind": kinds[0] if len(kinds) == 1 else None,
        "files": [{"path": path,
                   "sha256": hashlib.sha256(data).hexdigest(),
                   "bytes": len(data)}
                  for path, data in sorted(files.items())],
        "entrypoints": entrypoints or {},
        "verify": list(verify),
        "provenance": provenance,
    }
    if len(kinds) > 1:
        manifest["kinds"] = kinds
        del manifest["kind"]
    return manifest


def bundle_id_for(manifest):
    """sha256 of the canonical manifest — same rule as the service."""
    canonical = json.dumps(manifest, sort_keys=True,
                           separators=(",", ":"),
                           ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(canonical).hexdigest()


def pack_bundle(files, manifest):
    """tar.gz bytes: manifest.json at root + files, sorted, with
    zeroed mtimes/owners so the same input packs byte-identically
    (built_at in the manifest is the only clock)."""
    buf = io.BytesIO()
    with gzip.GzipFile(fileobj=buf, mode="wb", mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w") as tar:
            members = {"manifest.json": json.dumps(
                manifest, indent=1, sort_keys=True).encode(),
                **files}
            for name in sorted(members):
                data = members[name]
                info = tarfile.TarInfo(name)
                info.size = len(data)
                info.mtime = 0
                info.uid = info.gid = 0
                info.uname = info.gname = ""
                info.mode = 0o644
                tar.addfile(info, io.BytesIO(data))
    return buf.getvalue()


def build_bundle(directory, out=None, excludes=(), **manifest_kw):
    """Build a bundle from a directory.

    returns (summary, tar_bytes). writes the tarball when `out`
    is given. manifest_kw goes to build_manifest (project, kinds,
    provenance fields, ...); commit defaults to the dir's git HEAD.
    """
    files = collect_files(directory, excludes)
    if not manifest_kw.get("commit"):
        manifest_kw["commit"] = git_commit(directory)
    if not manifest_kw.get("deploy_token"):
        manifest_kw["deploy_token"] = mint_token(
            manifest_kw["project"])
        manifest_kw["token_minted_at"] = datetime.now(
            timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
    token = manifest_kw["deploy_token"]
    files[".deploy-token"] = (
        f"token={token}\nproject={manifest_kw['project']}\n"
        f"channel=ingest\n"
        f"minted_at={manifest_kw.get('token_minted_at')}\n"
        f"commit={manifest_kw.get('commit')}\n"
        "proof-of-deployment nonce minted by the deployment "
        "driver; grants no access\n").encode()
    manifest = build_manifest(files, **manifest_kw)
    raw = pack_bundle(files, manifest)
    summary = {
        "ok": True,
        "bundle_id": bundle_id_for(manifest),
        "project": manifest["project"],
        "kinds": manifest.get("kinds") or [manifest["kind"]],
        "commit": manifest["commit"],
        "deploy_token": manifest["provenance"].get("deploy_token"),
        "file_count": len(files),
        "total_bytes": sum(len(d) for d in files.values()),
        "bundle_bytes": len(raw),
        "manifest": manifest,
    }
    if out:
        Path(out).expanduser().write_bytes(raw)
        summary["bundle_file"] = str(Path(out).expanduser())
    return summary, raw


def read_bundle_manifest(raw):
    """Manifest out of tar.gz bundle bytes (for submit inference)."""
    try:
        with tarfile.open(fileobj=io.BytesIO(raw), mode="r:gz") as tar:
            member = tar.extractfile("manifest.json")
            if member is None:
                raise UsageError("bundle has no manifest.json")
            return json.loads(member.read().decode())
    except (tarfile.TarError, EOFError, OSError, ValueError) as exc:
        raise UsageError(f"cannot read bundle manifest: {exc}")


# -------------------------------------------------------------------- cli

class Parser(argparse.ArgumentParser):
    def error(self, message):
        emit({"ok": False, "error": f"usage: {message}",
              "exit_code": EXIT_USAGE})
        self.print_usage(sys.stderr)
        sys.exit(EXIT_USAGE)


def add_bundle_flags(parser):
    """Flags shared by bundle/ship (and mirrored by ci.py)."""
    parser.add_argument("--dir", required=True,
                        help="directory whose files form the bundle")
    parser.add_argument("--project", required=True)
    parser.add_argument("--kind", action="append", required=True,
                        help="data|template|assets|fragment; repeat "
                             "or comma-separate for several")
    parser.add_argument("--commit",
                        help="source commit (default: git HEAD of "
                             "--dir, else null)")
    parser.add_argument("--requester", required=True,
                        help="chat/agent/cron name shipping this")
    parser.add_argument("--what", required=True,
                        help="provenance: what ships, concretely")
    parser.add_argument("--why-now", required=True,
                        help="provenance: why now")
    parser.add_argument("--tests-suite", required=True)
    parser.add_argument("--tests-passed", type=int, required=True)
    parser.add_argument("--tests-failed", type=int, required=True)
    parser.add_argument("--parity-passed", action="store_true",
                        help="green parity diff (required by the "
                             "service for template kind)")
    parser.add_argument("--verify-url", action="append", default=[],
                        help="post-activation check url; repeatable")
    parser.add_argument("--verify-contains", action="append",
                        default=[],
                        help="substring the matching --verify-url "
                             "body must contain, paired by order")
    parser.add_argument("--verify-status", action="append",
                        type=int, default=[],
                        help="expected status for the matching "
                             "--verify-url (default 200), by order")
    parser.add_argument("--entrypoint", action="append", default=[],
                        help="name=path into the bundle; repeatable")
    parser.add_argument("--exclude", action="append", default=[],
                        help="fnmatch glob over relative paths to "
                             "leave out; repeatable")
    parser.add_argument("--out",
                        help="write the tarball here (bundle: "
                             "default <project>-bundle.tar.gz; "
                             "ship: only when given)")


def bundle_kwargs(args):
    """argparse namespace -> build_bundle kwargs, validated."""
    if len(args.verify_contains) > len(args.verify_url):
        raise UsageError("--verify-contains without a matching "
                         "--verify-url")
    if len(args.verify_status) > len(args.verify_url):
        raise UsageError("--verify-status without a matching "
                         "--verify-url")
    verify = []
    for i, url in enumerate(args.verify_url):
        check = {"url": url}
        if i < len(args.verify_status):
            check["expect_status"] = args.verify_status[i]
        if i < len(args.verify_contains):
            check["expect_contains"] = args.verify_contains[i]
        verify.append(check)
    entrypoints = {}
    for item in args.entrypoint:
        if "=" not in item:
            raise UsageError(f"--entrypoint must be name=path: {item}")
        name, path = item.split("=", 1)
        entrypoints[name] = path
    return {
        "project": args.project, "kinds": args.kind,
        "requester": args.requester, "what": args.what,
        "why_now": args.why_now, "tests_suite": args.tests_suite,
        "tests_passed": args.tests_passed,
        "tests_failed": args.tests_failed,
        "commit": args.commit, "parity_passed": args.parity_passed,
        "verify": verify, "entrypoints": entrypoints,
    }


def build_parser():
    parser = Parser(prog="ingest",
                    description="ingest channel client "
                                "(see docs/ingest.md)")
    sub = parser.add_subparsers(dest="command", required=True)
    add_bundle_flags(sub.add_parser(
        "bundle", help="build tarball + manifest from a directory"))
    submit = sub.add_parser("submit", help="submit a bundle tarball")
    submit.add_argument("bundle_file")
    submit.add_argument("--project",
                        help="default: manifest's project")
    activate = sub.add_parser("activate", help="activate a bundle")
    activate.add_argument("project")
    activate.add_argument("bundle_id")
    rollback = sub.add_parser("rollback",
                              help="roll back to previous bundle")
    rollback.add_argument("project")
    status = sub.add_parser("status",
                            help="one project, or all with no arg")
    status.add_argument("project", nargs="?")
    add_bundle_flags(sub.add_parser(
        "ship", help="bundle + submit + activate"))
    for name, sp in sub.choices.items():
        sp.add_argument("--as", dest="as_identity",
                        default=os.environ.get("DEPLOY_BUDGET_AS",
                                               "tacitus"),
                        help="acting identity (default tacitus; "
                             "mutating ingest commands refuse "
                             "non-operator identities always)")
    return parser


def _audit_refusal(identity, command, project, why):
    """best-effort audit append; refusal stands regardless."""
    try:
        base = Path(os.environ.get(
            "AGENT_ONBOARDING_OPERATOR_DIR",
            "~/workspace/agent-onboarding-operator")).expanduser()
        path = Path(os.environ.get(
            "AGENT_ONBOARDING_AUDIT_LOG",
            base / "audit" / "audit.log")).expanduser()
        path.parent.mkdir(parents=True, exist_ok=True)
        ev = {"at": datetime.now(timezone.utc).strftime(
                  "%Y-%m-%dT%H:%M:%SZ"),
              "agent": identity, "capability": "prod-deploy",
              "action": f"ingest-{command}", "target": project or "?",
              "result": "refused", "grant_id": None, "detail": why}
        with path.open("a") as f:
            f.write(json.dumps(ev, sort_keys=True) + "\n")
    except Exception:
        pass


def _api_result(status, body, ok_statuses=(200, 201)):
    """(result_dict, exit_code) for one api call's response."""
    ok = status in ok_statuses and body.get("ok", True)
    return {**body, "http_status": status, "ok": bool(ok)}, \
        EXIT_OK if ok else EXIT_SHIP


def main(argv=None):
    args = build_parser().parse_args(argv)
    # acting-tier enforcement: ingest mutates prod; non-operator
    # identities refused always (see docstring).
    if args.command in ("ship", "submit", "activate", "rollback"):
        identity = args.as_identity
        requester = getattr(args, "requester", None)
        if identity in OPERATOR_IDENTITIES and \
                (requester or "").startswith(("agent:", "human:")):
            identity = requester
        if identity not in OPERATOR_IDENTITIES:
            why = (f"ingest {args.command} is a prod channel "
                   f"(oz-approved); non-operator identity "
                   f"{identity} refused always (operator executes "
                   "when oz approves)")
            _audit_refusal(identity, args.command,
                           getattr(args, "project", None), why)
            emit({"ok": False, "error": f"authority refused: {why}",
                  "as": identity, "exit_code": EXIT_AUTHORITY})
            return EXIT_AUTHORITY
    try:
        if args.command == "bundle":
            out = args.out or f"{args.project}-bundle.tar.gz"
            summary, _ = build_bundle(
                args.dir, out=out, excludes=args.exclude,
                **bundle_kwargs(args))
            summary["exit_code"] = EXIT_OK
            emit(summary)
            return EXIT_OK
        api = Api()
        if args.command == "ship":
            summary, raw = build_bundle(
                args.dir, out=args.out, excludes=args.exclude,
                **bundle_kwargs(args))
            note(f"bundled {summary['file_count']} files, "
                 f"bundle {summary['bundle_id'][:12]}")
            status, body = api.call(
                "POST", f"/{urllib.parse.quote(args.project)}",
                raw=raw)
            result, code = _api_result(status, body)
            result["bundle"] = {k: summary[k] for k in (
                "bundle_id", "file_count", "total_bytes")}
            if code != EXIT_OK:
                result["exit_code"] = code
                emit(result)
                return code
            status, body = api.call(
                "POST",
                f"/{urllib.parse.quote(args.project)}/activate",
                payload={"bundle_id": body["bundle_id"]})
            result, code = _api_result(status, body,
                                       ok_statuses=(200,))
            result["bundle"] = {k: summary[k] for k in (
                "bundle_id", "file_count", "total_bytes")}
            result["exit_code"] = code
            emit(result)
            return code
        if args.command == "submit":
            raw = Path(args.bundle_file).expanduser().read_bytes()
            project = args.project or read_bundle_manifest(
                raw).get("project")
            if not project:
                raise UsageError("no --project and manifest has none")
            status, body = api.call(
                "POST", f"/{urllib.parse.quote(project)}", raw=raw)
            result, code = _api_result(status, body)
        elif args.command == "activate":
            status, body = api.call(
                "POST",
                f"/{urllib.parse.quote(args.project)}/activate",
                payload={"bundle_id": args.bundle_id})
            result, code = _api_result(status, body,
                                       ok_statuses=(200,))
        elif args.command == "rollback":
            status, body = api.call(
                "POST",
                f"/{urllib.parse.quote(args.project)}/rollback",
                payload={})
            result, code = _api_result(status, body,
                                       ok_statuses=(200,))
        elif args.command == "status":
            path = f"/{urllib.parse.quote(args.project)}" \
                if args.project else ""
            status, body = api.call("GET", path)
            result, code = _api_result(status, body,
                                       ok_statuses=(200,))
        result["exit_code"] = code
        emit(result)
        return code
    except UsageError as exc:
        emit({"ok": False, "error": str(exc),
              "exit_code": EXIT_USAGE})
        return EXIT_USAGE
    except ApiUnreachable as exc:
        emit({"ok": False, "error": str(exc),
              "exit_code": EXIT_API})
        return EXIT_API
    except OSError as exc:
        emit({"ok": False, "error": str(exc),
              "exit_code": EXIT_USAGE})
        return EXIT_USAGE


if __name__ == "__main__":
    sys.exit(main())
