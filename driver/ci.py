#!/usr/bin/env python3
"""ci runner: tests green -> bundle; tests red -> nothing.

usage:
    ci.py --project X --dir DIR --test-cmd "..." --kind data \
        [--requester NAME] [--what "..."] [--why-now "..."] \
        [--commit SHA] [--parity-passed] \
        [--tests-suite NAME] [--tests-passed N --tests-failed N] \
        [--verify-url URL [--verify-contains STR]]... \
        [--exclude GLOB]... [--out bundle.tar.gz] [--ship]

runs --test-cmd in --dir (shell, output to stderr so stdout
stays one json object). a green run builds the bundle with
provenance carrying the test results; --ship also submits and
activates it through the ingest api. a red run exits 5 and
produces no bundle, no ingest, no deploy request — a report and
nothing else, per INGEST-SPEC.md.

test counts: --tests-passed/--tests-failed when the caller knows
them (a wrapper that parsed the suite output); otherwise the
exit code is the whole result — passed 1, failed 0, suite named
by --tests-suite or the test command itself. this runner does
not parse suite output; pretending counts it did not measure
would poison the provenance the form exists to carry.

trigger honesty: nothing invokes this automatically yet. the
webhook endpoint (POST /ingest/ci/webhook) records events and
queues them but executes nothing; until an executor lands, ci
runs where a human/agent/cron invokes it, or a poller watches
repos and calls this. docs/ingest.md has the remaining steps.

exit codes match the other drivers: 0 green (and shipped, when
--ship), 4 api unreachable/auth, 5 red tests or shipment failed,
6 usage.
"""

import argparse
import importlib.util
import json
import subprocess
import sys
import urllib.parse
from pathlib import Path

EXIT_OK, EXIT_API, EXIT_RED, EXIT_USAGE = 0, 4, 5, 6


def _load_client():
    """driver/ingest.py beside this file, under a unique name."""
    path = Path(__file__).resolve().parent / "ingest.py"
    spec = importlib.util.spec_from_file_location(
        "ingest_client", path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


client = _load_client()


def note(msg):
    print(f"ci-runner: {msg}", file=sys.stderr)


def emit(obj):
    print(json.dumps(obj, indent=2, sort_keys=True))


class Parser(argparse.ArgumentParser):
    def error(self, message):
        emit({"ok": False, "error": f"usage: {message}",
              "exit_code": EXIT_USAGE})
        self.print_usage(sys.stderr)
        sys.exit(EXIT_USAGE)


def build_parser():
    parser = Parser(prog="ci",
                    description="ci runner: green tests -> ingest "
                                "bundle (see docs/ingest.md)")
    parser.add_argument("--project", required=True)
    parser.add_argument("--dir", required=True,
                        help="repo/source dir; tests run here and "
                             "its files form the bundle")
    parser.add_argument("--test-cmd", required=True,
                        help="shell command; exit 0 is green")
    parser.add_argument("--kind", action="append", required=True,
                        help="data|template|assets|fragment; "
                             "repeat or comma-separate")
    parser.add_argument("--requester", default="ci",
                        help="provenance requester (default ci)")
    parser.add_argument("--what",
                        help="provenance reason_what (default: ci "
                             "bundle for <project>)")
    parser.add_argument("--why-now",
                        help="provenance reason_why_now (default: "
                             "ci green, shipping via ingest)")
    parser.add_argument("--commit",
                        help="source commit (default: git HEAD)")
    parser.add_argument("--parity-passed", action="store_true",
                        help="green parity diff (template kind)")
    parser.add_argument("--tests-suite",
                        help="suite name (default: the test cmd)")
    parser.add_argument("--tests-passed", type=int,
                        help="measured pass count, when known")
    parser.add_argument("--tests-failed", type=int,
                        help="measured fail count, when known")
    parser.add_argument("--verify-url", action="append", default=[])
    parser.add_argument("--verify-contains", action="append",
                        default=[])
    parser.add_argument("--verify-status", action="append",
                        type=int, default=[])
    parser.add_argument("--entrypoint", action="append", default=[])
    parser.add_argument("--exclude", action="append", default=[])
    parser.add_argument("--out",
                        help="write the bundle tarball here "
                             "(green runs only)")
    parser.add_argument("--ship", action="store_true",
                        help="submit + activate after a green run")
    return parser


def run_tests(directory, test_cmd):
    """Run the test command in the dir; output to stderr.

    returns the exit code. the command is a shell string on
    purpose: suites are `python3 -m unittest ... && npm test`
    shaped, and the caller (whoever wired ci for the project)
    owns that string.
    """
    note(f"running tests in {directory}: {test_cmd}")
    proc = subprocess.run(test_cmd, shell=True, cwd=directory,
                          stdout=sys.stderr, stderr=sys.stderr)
    return proc.returncode


def main(argv=None):
    args = build_parser().parse_args(argv)
    directory = str(Path(args.dir).expanduser())
    if not Path(directory).is_dir():
        emit({"ok": False, "error": f"--dir is not a directory: "
                                    f"{directory}",
              "exit_code": EXIT_USAGE})
        return EXIT_USAGE
    if (args.tests_passed is None) != (args.tests_failed is None):
        emit({"ok": False,
              "error": "--tests-passed and --tests-failed go "
                       "together or not at all",
              "exit_code": EXIT_USAGE})
        return EXIT_USAGE

    test_exit = run_tests(directory, args.test_cmd)
    if test_exit != 0:
        # red: a report and nothing else. no bundle file is
        # written even when --out was given.
        emit({"ok": False, "project": args.project,
              "tests": {"suite": args.tests_suite or args.test_cmd,
                        "exit_code": test_exit, "green": False},
              "bundled": False, "shipped": False,
              "error": f"tests red (exit {test_exit}); no bundle, "
                       "no ingest, no deploy request",
              "exit_code": EXIT_RED})
        return EXIT_RED

    # green. counts from flags when measured, else exit-code-only.
    if args.tests_passed is not None:
        passed, failed = args.tests_passed, args.tests_failed
    else:
        passed, failed = 1, 0
    # reuse the client's flag validation/pairing by shaping args
    # the way bundle_kwargs expects.
    args.what = args.what or f"ci bundle for {args.project}"
    args.why_now = args.why_now or "ci green; shipping via ingest"
    args.tests_suite = args.tests_suite or args.test_cmd
    args.tests_passed, args.tests_failed = passed, failed
    try:
        summary, raw = client.build_bundle(
            directory, out=args.out, excludes=args.exclude,
            **client.bundle_kwargs(args))
    except client.UsageError as exc:
        emit({"ok": False, "error": str(exc),
              "exit_code": EXIT_USAGE})
        return EXIT_USAGE
    result = {
        "ok": True, "project": args.project,
        "tests": {"suite": args.tests_suite, "passed": passed,
                  "failed": failed, "green": True},
        "bundled": True, "bundle_id": summary["bundle_id"],
        "file_count": summary["file_count"],
        "total_bytes": summary["total_bytes"],
        "shipped": False,
    }
    if args.out:
        result["bundle_file"] = summary["bundle_file"]
    if not args.ship:
        result["exit_code"] = EXIT_OK
        emit(result)
        return EXIT_OK
    api = client.Api()
    try:
        status, body = api.call(
            "POST", f"/{urllib.parse.quote(args.project)}", raw=raw)
        shipped, code = client._api_result(status, body)
        if code != EXIT_OK:
            result.update(shipped, exit_code=code)
            emit(result)
            return code
        status, body = api.call(
            "POST", f"/{urllib.parse.quote(args.project)}/activate",
            payload={"bundle_id": body["bundle_id"]})
        shipped, code = client._api_result(status, body,
                                           ok_statuses=(200,))
    except client.ApiUnreachable as exc:
        result.update(ok=False, error=str(exc),
                      exit_code=EXIT_API)
        emit(result)
        return EXIT_API
    result.update(shipped)
    result["shipped"] = code == EXIT_OK
    result["exit_code"] = code
    emit(result)
    return code


if __name__ == "__main__":
    sys.exit(main())
