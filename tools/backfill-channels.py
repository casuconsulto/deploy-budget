#!/usr/bin/env python3
"""backfill inherent channels (oz 2027-01-01): every property
is one property; dev/preview/prod are channels of it, inherent
from birth. a registry entry missing a channel is the defect.
this adds the missing environment to the primary component:
generic (deployable) when a sibling channel already deploys
generic, else declared_only + mode manual — channel exists,
deploy refuses clearly until filled, nothing silently ships.
--dry-run reports only. stdout one json object."""
import argparse
import json
from pathlib import Path

ENVS = ("dev", "preview", "prod")


def backfill(data):
    added = {}
    for name, entry in data.get("projects", {}).items():
        comps = entry.setdefault("components", [])
        label = entry.get("label") or name
        if not comps:
            comps.append({"name": name, "kind": "frontend",
                          "source_dir": entry.get("source_dir"),
                          "environments": {}})
        comp = next((c for c in comps if c.get("name") == name),
                    comps[0])
        envs = comp.setdefault("environments", {})
        generic_sibling = any(
            (envs.get(e) or {}).get("mode") == "generic"
            for e in ("dev", "preview"))
        for env in ENVS:
            if env in envs:
                continue
            host = (f"{label}.casuconsulto.click" if env == "prod"
                    else f"{label}.{env}.casuconsulto.click")
            if env == "prod":
                envs[env] = {"host": host, "declared_only": True,
                             "tenancy": "resident",
                             "placement": {"pool": "shared-services",
                                           "host": None},
                             "verify_urls": [f"https://{host}/"]}
            elif generic_sibling:
                envs[env] = {"host": host, "label": label,
                             "mode": "generic",
                             "tenancy": "on-demand",
                             "placement": {
                                 "pool": "shared-services",
                                 "host": "ec2",
                                 "dir": f"/srv/{env}/{label}"},
                             "verify_urls": [f"https://{host}/"]}
            else:
                envs[env] = {"host": host, "label": label,
                             "mode": "manual",
                             "declared_only": True,
                             "tenancy": "on-demand",
                             "placement": {
                                 "pool": "shared-services",
                                 "host": "ec2",
                                 "dir": f"/srv/{env}/{label}"},
                             "verify_urls": [f"https://{host}/"]}
            added.setdefault(name, []).append(env)
    return added


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--registry", default=str(
        Path(__file__).resolve().parent.parent / "registry.json"))
    ap.add_argument("--dry-run", action="store_true")
    args = ap.parse_args()
    path = Path(args.registry).expanduser()
    data = json.loads(path.read_text())
    added = backfill(data)
    if added and not args.dry_run:
        path.write_text(json.dumps(data, indent=2) + "\n")
    print(json.dumps({"ok": True, "dry_run": args.dry_run,
                      "properties_touched": len(added),
                      "channels_added": sum(map(len, added.values())),
                      "added": added}, indent=2, sort_keys=True))


if __name__ == "__main__":
    main()
