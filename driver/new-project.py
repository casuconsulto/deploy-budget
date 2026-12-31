#!/usr/bin/env python3
"""new-project bootstrap: how a casuconsulto project starts.

usage:
    new-project.py <label> [--canonical <host>] [--slug <slug>]
        [--source-dir <dir>] [--dry-run] [--skip-box]

oz, dec 11 2026: future projects start ready to deploy to.
this makes that executable: registry entry (label = root
subdomain), /srv/preview/<label>/dist/ on the cloudzy box, and
a caddy vhost block for <label>.preview.casuconsulto.click
pointing at the generic preview-host service (127.0.0.1:8013)
when one is missing — backup, validate, graceful reload,
neighbors verified. wildcard dns already resolves the label;
no dns step. after this, preview deploys are:

    driver/deploy.py <slug> --channel preview --what ... \
        --why-prod ... --verified ...

a bare driver deploy defaults to that preview channel, never
vercel (prod channel retired dec 18 2026; new entries are
born box-shaped: channels ["preview"], no vercel_project).
canonical ships later via driver/ingest.py bundle and/or a
service spec + --channel service, added to the manifest
when the project grows one. every deployment mints a deploy
token and is only successful when the token is observed
live at /.deploy-token.

--dry-run prints the plan and writes nothing. --skip-box does
registry only. $DEPLOY_BUDGET_PREVIEW_TARGET_ROOT=<dir> replaces
the box with a local root (tests). stdout is one json object.
"""

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.error
import urllib.request
from pathlib import Path

SSH_HOST = "tacitus@cloud.casuconsulto.click"
SSH_KEY = "/home/hatch/.ssh/id_ed25519"
PREVIEW_HOST_PORT = 8013
LABEL_RE = re.compile(r"^[a-z0-9][a-z0-9-]*$")


def note(msg):
    print(f"new-project: {msg}", file=sys.stderr)


def emit(obj):
    print(json.dumps(obj, indent=2, sort_keys=True))


def ssh_cmd():
    key = os.environ.get("DEPLOY_BUDGET_PREVIEW_SSH_KEY", SSH_KEY)
    return ["ssh", "-i", key, "-o", "IdentitiesOnly=yes",
            "-o", "StrictHostKeyChecking=accept-new",
            "-o", "ProxyCommand=none", "-p", "22",
            os.environ.get("DEPLOY_BUDGET_PREVIEW_HOST", SSH_HOST)]


def box_run(script):
    proc = subprocess.run(ssh_cmd() + [script], capture_output=True,
                          text=True, timeout=120)
    if proc.stdout:
        print(proc.stdout, file=sys.stderr, end="")
    if proc.returncode != 0:
        raise RuntimeError(
            f"box command failed ({proc.returncode}): "
            f"{proc.stderr.strip()}")
    return proc.stdout


def fetch_status(url):
    req = urllib.request.Request(url, method="GET")
    req.add_header("user-agent", "deploy-budget new-project verify")
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            resp.read(512)
            return resp.status
    except urllib.error.HTTPError as e:
        return e.code
    except (urllib.error.URLError, OSError, TimeoutError):
        return None


def main(argv=None):
    parser = argparse.ArgumentParser(
        prog="new-project",
        description="bootstrap a project's preview vhost + registry")
    parser.add_argument("label", help="root subdomain, e.g. tunes")
    parser.add_argument("--canonical",
                        help="canonical host (default <label>."
                             "casuconsulto.click)")
    parser.add_argument("--slug", help="registry slug (default label)")
    parser.add_argument("--source-dir")
    parser.add_argument("--vercel-project",
                        help="retired (vercel exit dec 18 2026); "
                             "refused if supplied")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--skip-box", action="store_true")
    parser.add_argument("--registry", default=os.environ.get(
        "DEPLOY_BUDGET_REGISTRY",
        str(Path(__file__).resolve().parent.parent / "registry.json")))
    args = parser.parse_args(argv)

    if args.vercel_project:
        emit({"ok": False,
              "error": "--vercel-project is retired (vercel "
                       "exit dec 18 2026); new projects are "
                       "born box-shaped (preview channel, no "
                       "vercel_project)"})
        return 6
    label = args.label.strip().lower()
    slug = (args.slug or label).strip()
    canonical = args.canonical or f"{label}.casuconsulto.click"
    preview_host = f"{label}.preview.casuconsulto.click"
    result = {"label": label, "slug": slug, "canonical_host": canonical,
              "preview_host": preview_host, "dry_run": args.dry_run,
              "steps": []}
    if not LABEL_RE.match(label):
        result.update(ok=False, error=f"bad label {label!r}")
        emit(result)
        return 6

    registry_path = Path(args.registry).expanduser()
    data = json.loads(registry_path.read_text()) \
        if registry_path.is_file() else {"projects": {}}
    projects = data.setdefault("projects", {})
    entry = {
        "label": label,
        "source_dir": args.source_dir,
        "components": [{
            "name": slug, "kind": "frontend",
            "source_dir": args.source_dir,
            "environments": {
                "prod": {"host": canonical, "declared_only": True,
                         "tenancy": "resident",
                         "placement": {"pool": "shared-services",
                                       "host": None},
                         "verify_urls": [f"https://{canonical}/"]},
                "preview": {"host": preview_host, "label": label,
                            "mode": "generic", "tenancy": "on-demand",
                            "placement": {"pool": "shared-services",
                                          "host": "ec2",
                                          "dir": f"/srv/preview/{label}"}},
            },
        }],
    }
    if slug in projects:
        result["steps"].append(
            f"registry: {slug} already present, left as-is")
        result["registry_entry"] = projects[slug]
    else:
        result["steps"].append(f"registry: add {slug} -> {preview_host}")
        result["registry_entry"] = entry
        if not args.dry_run:
            projects[slug] = entry
            registry_path.write_text(
                json.dumps(data, indent=2) + "\n")

    local_root = os.environ.get("DEPLOY_BUDGET_PREVIEW_TARGET_ROOT")
    if args.skip_box:
        result["steps"].append("box: skipped (--skip-box)")
    elif local_root:
        target = Path(local_root).expanduser() / label / "dist"
        result["steps"].append(f"box(local): mkdir -p {target}")
        if not args.dry_run:
            target.mkdir(parents=True, exist_ok=True)
    elif args.dry_run:
        result["steps"].append(
            f"box: mkdir -p /srv/preview/{label}/dist; add caddy "
            f"block {preview_host} -> 127.0.0.1:{PREVIEW_HOST_PORT} "
            f"if missing (backup/validate/reload); verify "
            f"https://{preview_host}/ + neighbors")
    else:
        # one box script: dir, caddy block if missing, validate,
        # reload. cert issuance is caddy's job on first request.
        script = f"""
set -euo pipefail
mkdir -p /srv/preview/{label}/dist
if grep -q '^{preview_host} ' /etc/caddy/Caddyfile; then
  echo "caddy block already present"
else
  sudo cp /etc/caddy/Caddyfile \\
    /etc/caddy/Caddyfile.bak-$(date +%Y%m%d%H%M%S)-new-project-{label}
  printf '\\n{preview_host} {{\\n\\treverse_proxy 127.0.0.1:{PREVIEW_HOST_PORT}\\n}}\\n' \\
    | sudo tee -a /etc/caddy/Caddyfile >/dev/null
  sudo caddy validate --config /etc/caddy/Caddyfile
  sudo systemctl reload caddy
  echo "caddy block added + reloaded"
fi
"""
        out = box_run(script)
        result["steps"].append(f"box: {out.strip()}")
        result["verify"] = {
            f"https://{preview_host}/":
                fetch_status(f"https://{preview_host}/"),
            "https://trackist.preview.casuconsulto.click/":
                fetch_status(
                    "https://trackist.preview.casuconsulto.click/"),
            "https://up.casuconsulto.click/":
                fetch_status("https://up.casuconsulto.click/"),
        }

    result["next_steps"] = [
        f"fill source_dir/deploy_set for {slug} in registry.json "
        f"(preview staging falls back to source copy until then)",
        f"preview deploy: driver/deploy.py {slug} --channel preview "
        f"--what ... --why-prod ... --verified ...",
        f"canonical: ship a bundle via driver/ingest.py, or "
        f"add a service spec to the manifest and deploy "
        f"driver/deploy.py {slug} --channel service --what ... "
        f"--why-prod ... --verified ... (token verified at "
        f"https://{canonical}/.deploy-token); there is no "
        f"vercel prod channel",
        "commit registry.json; create the github repo under "
        "casuconsulto if it does not exist yet",
    ]
    result["ok"] = True
    emit(result)
    return 0


if __name__ == "__main__":
    sys.exit(main())
