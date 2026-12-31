#!/bin/bash
# spike pool install/flip on ec2 (run as root on the box, from a synced
# copy of this directory). usage:
#   install.sh [tenant...]     default: tenants with flipped=true
#   install.sh --rollback <tenant>
# flip = backend unit kept, drop-in moves it behind socket+proxy+gate;
# backend disabled at boot, socket enabled. rollback reverses exactly.
set -euo pipefail
cd "$(dirname "$0")"
LIB=/usr/local/lib/spike-pool
SYS=/etc/systemd/system
STAMP=$(date +%Y%m%d%H%M%S)

install_common() {
  install -d "$LIB"
  install -m 755 spike-pool.mjs "$LIB/spike-pool.mjs"
  # spike_pool.py kept on box from before = rollback (units point at .mjs)
  install -m 644 tenants.json "$LIB/tenants.json"
  install -m 644 units/spike-pool.slice "$SYS/spike-pool.slice"
  install -m 644 units/spike-reaper.service "$SYS/spike-reaper.service"
  install -m 644 units/spike-reaper.timer "$SYS/spike-reaper.timer"
  install -m 644 units/spike-pool.tmpfiles /etc/tmpfiles.d/spike-pool.conf
  systemd-tmpfiles --create /etc/tmpfiles.d/spike-pool.conf
  systemctl daemon-reload
  systemctl enable --now spike-reaper.timer
}

flip() {
  local name=$1
  echo "== flip $name (backup stamp $STAMP)"
  [ -f "$SYS/$name.service" ] && cp -a "$SYS/$name.service" \
    "$SYS/$name.service.bak-spike-$STAMP" || true
  systemctl stop "$name-spike-proxy.service" 2>/dev/null || true
  systemctl stop "$name.socket" 2>/dev/null || true
  systemctl stop "$name.service"
  install -m 644 "units/$name.socket" "$SYS/$name.socket"
  install -m 644 "units/$name-spike-proxy.service" \
    "$SYS/$name-spike-proxy.service"
  install -d "$SYS/$name.service.d"
  install -m 644 "units/$name.service.d/20-spike-pool.conf" \
    "$SYS/$name.service.d/20-spike-pool.conf"
  systemctl daemon-reload
  systemctl disable "$name.service"
  systemctl enable --now "$name.socket"
  systemctl is-active "$name.socket"
  echo "flipped: $name socket listening, backend cold until first hit"
}

rollback() {
  local name=$1
  echo "== rollback $name"
  systemctl disable --now "$name.socket" 2>/dev/null || true
  systemctl stop "$name-spike-proxy.service" 2>/dev/null || true
  systemctl stop "$name.service" 2>/dev/null || true
  rm -f "$SYS/$name.socket" "$SYS/$name-spike-proxy.service" \
        "$SYS/$name.service.d/20-spike-pool.conf"
  systemctl daemon-reload
  systemctl enable --now "$name.service"
  systemctl is-active "$name.service"
  echo "rolled back: $name resident unit restored (pre-spike shape;"
  echo "any 10-one-box-cap.conf drop-in from the A-cap slice remains)"
}

if [ "${1:-}" = "--rollback" ]; then
  rollback "$2"
  exit 0
fi
install_common
tenants=("$@")
if [ ${#tenants[@]} -eq 0 ]; then
  mapfile -t tenants < <(/home/ubuntu/.bun/bin/bun -e "
const c = JSON.parse(require('fs').readFileSync('tenants.json','utf8'));
console.log(c.tenants.filter(t => t.flipped).map(t => t.name).join('\n'))")
fi
for name in "${tenants[@]}"; do flip "$name"; done
