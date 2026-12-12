#!/usr/bin/env bash
# deploy the deployment budget api to the ec2 box (mounted under
# /budget on api.casuconsulto.click, the general-purpose api
# router; /ingest* routes to the same service for the companion
# ingest channel). modeled on cads-api/deploy.sh. run from the vm.
#
# steps: rsync code (service/app.py + service/ingest.py +
# projects.json; driver/ stays vm-side, the box never runs it)
# -> .env (bearer token from ~/.config/deploy-budget/token on
# the vm, mode 600, generated if absent; optional vercel
# token/team id + ingest ci secret from sibling files; assembled
# on the box, mode 600, never printed) -> systemd
# install/enable/restart -> caddy: /budget* + /ingest* handles
# ahead of the gigglebitch fallback (backup, validate, reload)
# -> smoke test. does NOT touch gigglebitch (:8000), kinesys,
# bidipoqo, tasks, cads (:8006), or dns. port 8008. the box db
# is the ledger once live; redeploys never overwrite it.
set -euo pipefail

BOX=ubuntu@54.204.96.124
KEY=/home/hatch/.ssh/bouncer-aws.pem
REMOTE=/home/ubuntu/deploy-budget
HERE="$(cd "$(dirname "$0")" && pwd)"
SSH="ssh -i $KEY -o StrictHostKeyChecking=accept-new"

echo "== token (vm-side, mode 600) =="
mkdir -p "$HOME/.config/deploy-budget"
chmod 700 "$HOME/.config/deploy-budget"
if [ ! -f "$HOME/.config/deploy-budget/token" ]; then
  python3 -c "import secrets; print(secrets.token_urlsafe(32))" \
    > "$HOME/.config/deploy-budget/token"
  chmod 600 "$HOME/.config/deploy-budget/token"
  echo "bearer token generated"
else
  echo "bearer token exists, reusing"
fi
for optional in vercel-token vercel-team-id ingest-ci-secret; do
  if [ -f "$HOME/.config/deploy-budget/$optional" ]; then
    chmod 600 "$HOME/.config/deploy-budget/$optional"
    echo "$optional present, will include in .env"
  else
    echo "$optional absent (optional; see README runbook)"
  fi
done

echo "== rsync code =="
$SSH "$BOX" "mkdir -p $REMOTE/service $REMOTE/data/ingest"
rsync -az --delete --exclude __pycache__/ \
  -e "$SSH" "$HERE/service/" "$BOX:$REMOTE/service/"
rsync -az -e "$SSH" \
  "$HERE/budget.service" "$HERE/README.md" "$BOX:$REMOTE/"

echo "== .env (assembled on the box, nothing printed) =="
scp -i "$KEY" -o StrictHostKeyChecking=accept-new \
  "$HOME/.config/deploy-budget/token" "$BOX:$REMOTE/.token-pending"
for optional in vercel-token vercel-team-id ingest-ci-secret; do
  if [ -f "$HOME/.config/deploy-budget/$optional" ]; then
    scp -i "$KEY" -o StrictHostKeyChecking=accept-new \
      "$HOME/.config/deploy-budget/$optional" \
      "$BOX:$REMOTE/.$optional-pending"
  fi
done
$SSH "$BOX" bash -s <<'REMOTE_EOF'
set -euo pipefail
cd /home/ubuntu/deploy-budget
python3 - <<'PYEOF'
import os

def take(name):
    """Read a pending secret file, overwrite + remove it."""
    path = ".%s-pending" % name
    if not os.path.exists(path):
        return None
    value = open(path).read().strip()
    open(path, "w").write("x" * 64)
    os.unlink(path)
    return value or None

token = take("token")
assert token, "empty bearer token"
lines = ["# deploy-budget secrets - mode 600, never in git.",
         "# written by deploy.sh.",
         "BUDGET_TOKEN=%s" % token]
vercel_token = take("vercel-token")
if vercel_token:
    lines.append("VERCEL_TOKEN=%s" % vercel_token)
team_id = take("vercel-team-id")
if team_id:
    lines.append("VERCEL_TEAM_ID=%s" % team_id)
ci_secret = take("ingest-ci-secret")
if ci_secret:
    lines.append("INGEST_CI_SECRET=%s" % ci_secret)
open(".env", "w").write("\n".join(lines) + "\n")
os.chmod(".env", 0o600)
print(".env written, mode 600; pending secret files removed")
PYEOF
REMOTE_EOF

echo "== systemd =="
$SSH "$BOX" bash -s <<'REMOTE_EOF'
set -euo pipefail
sudo cp /home/ubuntu/deploy-budget/budget.service \
  /etc/systemd/system/budget.service
sudo systemctl daemon-reload
sudo systemctl enable budget.service >/dev/null
sudo systemctl restart budget.service
sleep 2
sudo systemctl status budget.service --no-pager | head -8
curl -s http://127.0.0.1:8008/budget/health; echo
curl -s http://127.0.0.1:8008/ingest/health; echo
REMOTE_EOF

echo "== caddy: /budget + /ingest on api.casuconsulto.click =="
$SSH "$BOX" bash -s <<'REMOTE_EOF'
set -euo pipefail
sudo python3 - <<'PYEOF'
import shutil
import time

path = "/etc/caddy/Caddyfile"
text = open(path).read()
orig = text
# inserted directly under the api site block opening, ahead of
# every existing handle and the gigglebitch fallback, so
# /budget* and /ingest* can never fall through to :8000. no
# prefix strip: public and backend paths match.
block = ""
if "handle /budget*" not in text:
    block += ("\t# deployment budget api (dec 11, 2026) - backend\n"
              "\t# on :8008. no prefix strip.\n"
              "\thandle /budget* {\n"
              "\t\treverse_proxy 127.0.0.1:8008\n\t}\n\n")
if "handle /ingest*" not in text:
    block += ("\t# ingest channel (dec 11, 2026) - same service,\n"
              "\t# :8008. no prefix strip.\n"
              "\thandle /ingest* {\n"
              "\t\treverse_proxy 127.0.0.1:8008\n\t}\n\n")
if block:
    anchor = "api.casuconsulto.click {\n"
    assert anchor in text, "api site block not found"
    text = text.replace(anchor, anchor + block, 1)
if text != orig:
    backup = "%s.bak-%s" % (path, time.strftime("%Y%m%d%H%M%S"))
    shutil.copy2(path, backup)
    open(path, "w").write(text)
    print("caddyfile updated; backup at", backup)
else:
    print("caddyfile already has /budget and /ingest")
PYEOF
caddy validate --config /etc/caddy/Caddyfile --adapter caddyfile
sudo systemctl reload caddy
echo "caddy validated + reloaded"
REMOTE_EOF

echo "== smoke test =="
curl -s https://api.casuconsulto.click/budget/health; echo
code=$(curl -s -o /dev/null -w '%{http_code}' \
  https://api.casuconsulto.click/budget)
echo "unauthed GET /budget -> $code (want 401)"
[ "$code" = "401" ]
curl -s -H "Authorization: Bearer $(cat \
  "$HOME/.config/deploy-budget/token")" \
  https://api.casuconsulto.click/budget \
  | python3 -c "import json,sys; s=json.load(sys.stdin); \
print('rolling', s['rolling_count'], '/', s['limit'], \
'denominator', s['denominator'], s['denominator_source'], \
'allotment', s['allotment'], 'reserve', s['reserve_remaining'], \
'shadow', s['shadow'])"
curl -s https://api.casuconsulto.click/ingest/health; echo
code=$(curl -s -o /dev/null -w '%{http_code}' \
  https://api.casuconsulto.click/ingest)
echo "unauthed GET /ingest -> $code (want 401)"
[ "$code" = "401" ]
echo "deploy done: https://api.casuconsulto.click/budget + /ingest"
