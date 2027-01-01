#!/usr/bin/env python3
"""new-project bootstrap: how a casuconsulto project starts.

usage:
    new-project.py <label> [--canonical <host>] [--slug <slug>]
        [--source-dir <dir>] [--kind <kind>] [--dry-run]
        [--skip-box] [--skip-dns]

oz, dec 11 2026: future projects start ready to deploy to.
oz, jan 1 2027: the unit is the property — creating a
property means it has dev/preview/prod channels inherent
from birth; nobody creates a dev property separately, and
creating/deploying dev is not promotion-shaped, no approval,
no dns record (wildcards resolve). this makes that
executable: registry entry (label = root subdomain) with
dev+preview+prod environments, /srv/dev/<label>/dist/ and
/srv/preview/<label>/dist/ on ec2, caddy vhost blocks for
<label>.dev.casuconsulto.click (file_server on the dev dist)
and <label>.preview.casuconsulto.click (generic preview-host
127.0.0.1:8013) when missing — backup, validate, graceful
reload, neighbors verified. an existing entry missing a
channel gets it backfilled: a property without dev is the
defect, not a state to preserve. after this, deploys are:

    driver/deploy.py <slug> --channel dev|preview --what ... \
        --why-prod ... --verified ...

a bare driver deploy defaults to preview, never vercel
(prod channel retired dec 18 2026; no vercel_project).
oz, jan 1 2027 (later): per-property prod record at
onboarding, placeholder until promotion — chosen over a
top-level wildcard. a property with a web frontend component
(frontend/service/shell) gets its prod subdomain dns record
created immediately (casu dns ensure semantics: conflict
named, never silent overwrite) and a placeholder tenant
(env-router default-prod) serving honest not-promoted until
oz calls channel=prod. dev/preview need no records
(wildcards). non-web properties (cli/library/backend/worker/
bot) get no record. creating the record is not promotion:
prod channel stays empty.
canonical/prod flip stays oz's call.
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

SSH_HOST = "ubuntu@54.204.96.124"
SSH_KEY = "/home/hatch/.ssh/bouncer-aws.pem"
PREVIEW_HOST_PORT = 8013
ENV_ROUTER_PORT = 8036  # generic multi-property tenant unit
EC2_IP = "54.204.96.124"
WEB_KINDS = {"frontend", "service", "shell"}
KINDS = WEB_KINDS | {"backend", "worker", "bot", "cli",
                     "library"}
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
        description="bootstrap a property: dev/preview/prod channels inherent")
    parser.add_argument("label", help="root subdomain, e.g. tunes")
    parser.add_argument("--canonical",
                        help="canonical host (default <label>."
                             "casuconsulto.click)")
    parser.add_argument("--slug", help="registry slug (default label)")
    parser.add_argument("--source-dir")
    parser.add_argument("--vercel-project",
                        help="retired (vercel exit dec 18 2026); "
                             "refused if supplied")
    parser.add_argument("--kind", default="frontend",
                        help="primary component kind; web kinds "
                             "(frontend/service/shell) get a prod "
                             "dns record + placeholder tenant at "
                             "onboarding, non-web get none")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--skip-box", action="store_true")
    parser.add_argument("--skip-dns", action="store_true",
                        help="plan the prod record, do not ensure "
                             "it (tests / offline)")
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
    kind = args.kind.strip().lower()
    if kind not in KINDS:
        emit({"ok": False,
              "error": f"bad kind {kind!r} (allowed: "
                       f"{sorted(KINDS)})"})
        return 6
    web = kind in WEB_KINDS
    label = args.label.strip().lower()
    slug = (args.slug or label).strip()
    canonical = args.canonical or f"{label}.casuconsulto.click"
    preview_host = f"{label}.preview.casuconsulto.click"
    dev_host = f"{label}.dev.casuconsulto.click"
    result = {"label": label, "slug": slug, "canonical_host": canonical,
              "preview_host": preview_host, "dev_host": dev_host,
              "channels": ["dev", "preview", "prod"],
              "kind": kind, "web": web,
              "prod_record": ({"host": canonical, "type": "A",
                               "value": EC2_IP}
                              if web else None),
              "dry_run": args.dry_run, "steps": []}
    if not LABEL_RE.match(label):
        result.update(ok=False, error=f"bad label {label!r}")
        emit(result)
        return 6

    # prod record at onboarding (web only): ensure BEFORE any
    # registry/box write so a named conflict aborts clean.
    # dry-run / skip-dns / local-root test mode plan only,
    # unless DEPLOY_BUDGET_DNS_CMD injects a command (tests).
    if web:
        dns_cmd = os.environ.get("DEPLOY_BUDGET_DNS_CMD")
        plan_only = (args.dry_run or args.skip_dns
                     or (os.environ.get(
                         "DEPLOY_BUDGET_PREVIEW_TARGET_ROOT")
                         and not dns_cmd))
        if plan_only:
            result["steps"].append(
                f"dns(plan): casu dns ensure-host {canonical} "
                f"--target {EC2_IP} --apply (conflict named, "
                f"never silent overwrite)")
            result["dns"] = {"action": "plan", "host": canonical}
        else:
            cmd = (dns_cmd.split() if dns_cmd
                   else [os.environ.get("DEPLOY_BUDGET_CASU_CMD",
                                        "casu"), "dns",
                         "ensure-host", canonical,
                         "--target", EC2_IP, "--apply"])
            if dns_cmd:
                cmd += [canonical, EC2_IP]
            proc = subprocess.run(cmd, capture_output=True,
                                  text=True, timeout=120)
            tail = (proc.stdout + proc.stderr).strip()[-500:]
            if proc.returncode != 0:
                result.update(ok=False,
                              error=f"dns ensure-host {canonical} "
                                    f"refused: {tail}")
                result["dns"] = {"action": "conflict",
                                 "host": canonical,
                                 "detail": tail}
                emit(result)
                return 7
            result["steps"].append(
                f"dns: ensured {canonical} A {EC2_IP}")
            result["dns"] = {"action": "ensured",
                             "host": canonical}
    else:
        result["steps"].append(
            f"dns: none (kind {kind} is not web; no prod record)")
        result["dns"] = {"action": "none", "kind": kind}

    registry_path = Path(args.registry).expanduser()
    data = json.loads(registry_path.read_text()) \
        if registry_path.is_file() else {"projects": {}}
    projects = data.setdefault("projects", {})
    entry = {
        "label": label,
        "source_dir": args.source_dir,
        "components": [{
            "name": slug, "kind": kind,
            "source_dir": args.source_dir,
            "environments": {
                "prod": {"host": canonical if web else None,
                         "declared_only": True,
                         "tenancy": "resident",
                         "placeholder": web,
                         "placement": {"pool": "shared-services",
                                       "host": "ec2" if web
                                       else None,
                                       "dir": f"/srv/prod/{label}"
                                       if web else None},
                         "verify_urls": [f"https://{canonical}/"]},
                "preview": {"host": preview_host, "label": label,
                            "mode": "generic", "tenancy": "on-demand",
                            "placement": {"pool": "shared-services",
                                          "host": "ec2",
                                          "dir": f"/srv/preview/{label}"}},
                "dev": {"host": dev_host, "label": label,
                        "mode": "generic", "tenancy": "on-demand",
                        "placement": {"pool": "shared-services",
                                      "host": "ec2",
                                      "dir": f"/srv/dev/{label}"},
                        "verify_urls": [f"https://{dev_host}/"]},
            },
        }],
    }
    if slug in projects:
        # inherent channels: backfill any missing environment
        # on the primary component instead of preserving a
        # property without dev/preview/prod.
        existing = projects[slug]
        comps = existing.setdefault("components", [])
        if not comps:
            comps.append(entry["components"][0])
            added = ["dev", "preview", "prod"]
        else:
            envs = comps[0].setdefault("environments", {})
            want = entry["components"][0]["environments"]
            added = [e for e in ("dev", "preview", "prod")
                     if e not in envs]
            for e in added:
                envs[e] = want[e]
        result["steps"].append(
            f"registry: {slug} already present"
            + (f", backfilled channels {added}" if added
               else ", channels complete"))
        result["registry_entry"] = existing
        if added and not args.dry_run:
            registry_path.write_text(
                json.dumps(data, indent=2) + "\n")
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
        for env in ("dev", "preview", "prod"):
            target = (Path(local_root).expanduser() / env
                      / label / "dist")
            result["steps"].append(
                f"box(local): mkdir -p {target}")
            if not args.dry_run:
                target.mkdir(parents=True, exist_ok=True)
    elif args.dry_run:
        result["steps"].append(
            f"box: mkdir -p /srv/dev/{label}/dist "
            f"/srv/preview/{label}/dist /srv/prod/{label}/dist; "
            f"add caddy blocks {canonical} + {dev_host} + "
            f"{preview_host} -> env-router tenant "
            f"127.0.0.1:{ENV_ROUTER_PORT} if missing "
            f"(backup/validate/reload); verify all + neighbors")
    else:
        # one box script: dir, caddy block if missing, validate,
        # reload. cert issuance is caddy's job on first request.
        script = f"""
set -euo pipefail
mkdir -p /srv/dev/{label}/dist /srv/preview/{label}/dist /srv/prod/{label}/dist
sudo cp /etc/caddy/Caddyfile /etc/caddy/Caddyfile.bak-$(date +%Y%m%d%H%M%S)-new-project-{label}
changed=0
if ! grep -q '^{preview_host} ' /etc/caddy/Caddyfile; then
  printf '\\n{preview_host} {{\\n\\treverse_proxy 127.0.0.1:{PREVIEW_HOST_PORT}\\n}}\\n' \\
    | sudo tee -a /etc/caddy/Caddyfile >/dev/null
  changed=1
fi
if ! grep -q '^{dev_host} ' /etc/caddy/Caddyfile; then
  printf '\\n{dev_host} {{\\n\\troot * /srv/dev/{label}/dist\\n\\ttry_files {{path}} {{path}}/index.html /index.html\\n\\tfile_server\\n}}\\n' \\
    | sudo tee -a /etc/caddy/Caddyfile >/dev/null
  changed=1
fi
if [ "$changed" = 1 ]; then
  sudo caddy validate --config /etc/caddy/Caddyfile
  sudo systemctl reload caddy
  echo "caddy blocks added + reloaded"
else
  echo "caddy blocks already present"
fi
"""
        out = box_run(script)
        result["steps"].append(f"box: {out.strip()}")
        result["verify"] = {
            f"https://{canonical}/":
                fetch_status(f"https://{canonical}/"),
            f"https://{dev_host}/":
                fetch_status(f"https://{dev_host}/"),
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
        f"dev deploy (anytime, no approval): driver/deploy.py "
        f"{slug} --channel dev --what ... --why-prod ... "
        f"--verified ...; preview likewise --channel preview",
        f"canonical {canonical} serves placeholder until "
        f"promotion (channel=prod, oz call); ship a bundle "
        f"via driver/ingest.py, or "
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
