#!/usr/bin/env bun
// generate systemd units for the spike pool from tenants.json.
// javascript/bun port of generate_units.py (2026-12-31).
//
// per tenant: <name>.socket + <name>-spike-proxy.service +
// <name>.service.d/20-spike-pool.conf (backend drop-in: admission
// wrapper, shifted backend port, slice, MemoryMax/MemoryHigh, PartOf).
// plus spike-pool.slice, spike-reaper.{service,timer}, tmpfiles.
// held tenants' units are generated ready but install.sh only installs
// flipped=true tenants unless named explicitly.
import fs from "node:fs";
import path from "node:path";

const HERE = path.dirname(path.resolve(import.meta.path));
const OUT = path.join(HERE, "units");
const LIB = "/usr/local/lib/spike-pool";
const BUN = "/home/ubuntu/.bun/bin/bun";
const GATE = `${BUN} ${LIB}/spike-pool.mjs`;

// backend exec per tenant: [environment lines, argv after admit wrapper]
const BACKENDS = {
  "gigglebitch-renderer": [
    ["Environment=GIGGLE_RENDERER_PORT=28081"],
    "/home/ubuntu/gigglebitch-api/bin/gigglebitch-renderer"],
  "bgutil-pot": [
    [],
    "/usr/bin/node build/main.js --host 127.0.0.1 --port 14416"],
  "kinesys": [
    [],
    "/home/ubuntu/kinesys/venv/bin/uvicorn server:app " +
    "--host 127.0.0.1 --port 18002"],
  // tunes-add reads PORT only from its .env file (app.py ENV dict),
  // systemd Environment= cannot shift it; held until app reads
  // process.env PORT. drop-in below is the target shape.
  "tunes-add": [
    ["Environment=PORT=18471"],
    "/home/ubuntu/tunes-add/venv/bin/python /home/ubuntu/tunes-add/app.py"],
  "casu-dl": [
    ["Environment=CASU_DL_PORT=18028"],
    "/home/ubuntu/casu-dl/venv/bin/python service.py"],
};

function write(p, text) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, text);
  console.log("wrote", path.relative(HERE, p));
}

const config = JSON.parse(fs.readFileSync(path.join(HERE, "tenants.json"),
                                          "utf8"));
const pool = config.pool_mb;

write(path.join(OUT, "spike-pool.slice"), `\
[Unit]
Description=one-box socket-activated spike pool (wave4 slice K)
Before=slices.target

[Slice]
MemoryMax=${pool}M
`);
write(path.join(OUT, "spike-reaper.service"), `\
[Unit]
Description=spike pool idle reaper (wave4 slice K)

[Service]
Type=oneshot
ExecStart=${GATE} reap --config ${LIB}/tenants.json
`);
write(path.join(OUT, "spike-reaper.timer"), `\
[Unit]
Description=spike pool idle reaper every minute

[Timer]
OnBootSec=2min
OnUnitActiveSec=1min

[Install]
WantedBy=timers.target
`);
write(path.join(OUT, "spike-pool.tmpfiles"), `\
d /run/spike-pool 2775 root ubuntu -
d /run/spike-pool/admitted 2775 root ubuntu -
d /run/spike-pool/queue 2775 root ubuntu -
`);

for (const tenant of config.tenants) {
  const name = tenant.name;
  const cap = tenant.cap_mb;
  const high = Math.max(8, Math.floor(cap * 0.75));
  const heavy = tenant.heavy ? " --heavy" : "";
  const [envLines, argv] = BACKENDS[name];
  write(path.join(OUT, `${name}.socket`), `\
[Unit]
Description=${name} socket activation (spike pool, wave4 slice K)

[Socket]
ListenStream=127.0.0.1:${tenant.public_port}
Service=${name}-spike-proxy.service
Accept=no
Backlog=64

[Install]
WantedBy=sockets.target
`);
  write(path.join(OUT, `${name}-spike-proxy.service`), `\
[Unit]
Description=${name} spike-pool proxy :${tenant.public_port} -> :${tenant.backend_port}
Requires=${name}.service
BindsTo=${name}.service
After=${name}.service

[Service]
Type=simple
ExecStartPre=${GATE} wait-port ${tenant.backend_port} --timeout-s 1200
ExecStart=/usr/lib/systemd/systemd-socket-proxyd 127.0.0.1:${tenant.backend_port}
TimeoutStartSec=1300
`);
  const env = [...envLines, "Environment=MALLOC_ARENA_MAX=2"].join("\n");
  write(path.join(OUT, `${name}.service.d`, "20-spike-pool.conf"), `\
# spike pool backend (wave4 slice K): admission-gated, shifted port,
# pool slice wall. rollback: remove this drop-in + socket/proxy units,
# systemctl enable --now ${name}.service (see spike-pool/README.md).
[Unit]
PartOf=${name}-spike-proxy.service
StartLimitIntervalSec=300
StartLimitBurst=5

[Service]
Slice=spike-pool.slice
${env}
ExecStart=
ExecStart=${GATE} admit ${name} --cap-mb ${cap}${heavy} -- ${argv}
ExecStopPost=${GATE} release ${name}
Restart=on-failure
RestartSec=5
TimeoutStartSec=1300
MemoryHigh=${high}M
MemoryMax=${cap}M
`);
}
