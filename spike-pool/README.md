# spike pool — socket-activated K tenants (one-box wave 4, slice K)

plan: `specs/one-box-optimization-plan.md` socket-activated (K) table,
pool 96mb, one heavy (cap ≥48) at a time, idle shutdown 10m,
`MemoryMax` per tenant. registry lazy declarations already carry
these caps; this directory is the mechanism.

shape per tenant, no resident gate daemon (steady cost = socket units
+ 1m reaper timer):

- `<tenant>.socket` — public loopback port, systemd socket activation,
  `Accept=no`, backlog 64. connections queue in the backlog while the
  backend cold-starts or waits for gate admission; never refused.
- `<tenant>-spike-proxy.service` — `systemd-socket-proxyd` to the
  shifted backend port, `Requires`+`BindsTo` backend,
  `ExecStartPre` waits for the backend port (admission queue happens
  behind it). backend crash/OOM stops the proxy and re-arms the socket.
- `<tenant>.service` — original unit + `20-spike-pool.conf` drop-in:
  `Slice=spike-pool.slice` (pool wall `MemoryMax=96M`), admission
  wrapper `spike-pool.mjs admit` (bun; `spike_pool.py` kept as rollback) as ExecStart, backend port env,
  `MemoryHigh` 75% / `MemoryMax` = plan cap, `PartOf` proxy,
  `MALLOC_ARENA_MAX=2`. backend disabled at boot; socket enabled.
- admission gate (`spike-pool.mjs`, state files in `/run/spike-pool`,
  flock decisions, dead-pid pruning): heavy admits only with no other
  heavy resident; any tenant admits only if measured pool pss + its
  cap ≤ 96; lights may pass a queued heavy unless it has aged >60s
  and passing would starve it. queue wait cap 1200s, then exit 75
  (proxy stops, client connection resets — named, not silent).
- idle reaper (`spike-reaper.timer`, 1m): tenant active if established
  connections to its backend port, job-probe busy (tunes/kinesys
  queue), cgroup cpu delta >2s/min, or resident <10m. idle ≥10m →
  stop proxy (backend follows via `PartOf`). writes
  `/run/spike-pool/pool.json` (pool pss, admitted, queue, stopped)
  for doctor. status: `/home/ubuntu/.bun/bin/bun /usr/local/lib/spike-pool/spike-pool.mjs status`.

units are generated: `bun spike-pool/generate-units.mjs` from
`tenants.json`. install/flip on ec2: sync this directory to
`~/spike-pool` on the box, `sudo bash ~/spike-pool/install.sh`
(flips `flipped=true` tenants only; named tenants flip explicitly).
tests: `bun test spike-pool/spike-pool.test.mjs` (13 tests; python suite kept for rollback parity).

## flipped: gigglebitch-renderer (cap 64, heavy) — 2026-12-25

- cold hit through socket: health 200 in 0.19s, backend+proxy active,
  pool pss 1.1mb. api `/health` reports sidecar available,
  mode `rust-sidecar` (fallback chain untouched).
- render through api (demo-tower, edges+invert+blur, seed 343):
  200, 44615B, backend `MemoryPeak` 50.8M < cap 64M. earlier
  pre-flip render peak 50.6M at the A-slice cap drop-in
  (`10-one-box-cap.conf` MemoryHigh 48M/Max 64M, left in place;
  spike drop-in sets the same values).
- gate proof (two heavies together, one queues): synthetic heavy
  fixture (cap 64, sleep, in pool slice — synthetic because the other
  plan heavy, bgutil-pot, is held below) admitted; renderer triggered
  against it queued in the socket backlog 6.5s (`queue` in status,
  pool pss 0.2mb ≤96), admitted on fixture stop, health 200 on the
  same connection. light fixture (cap 32) admitted beside resident
  renderer immediately, pool pss 1.3mb.
- idle shutdown proof: backdated reaper state → real reaper stopped
  proxy+backend, socket stayed listening, next hit cold-started in
  0.20s. natural 10m idle path is the same code on the timer.
- rollback: `sudo bash ~/spike-pool/install.sh --rollback
  gigglebitch-renderer` — removes socket/proxy/drop-in, re-enables
  resident backend on :18081. pre-flip unit backup on box:
  `/etc/systemd/system/gigglebitch-renderer.service.bak-spike-20261226040034`.
  no dns/caddy/caller change was made, so rollback is unit-local.

## held, units ready, measured blockers (2026-12-25 probes, ec2)

plan caps are app-footprint ceilings; `MemoryMax` charges the whole
cgroup including subprocess trees. four of five tenants bust their
cap doing real work — flipping them at plan caps breaks the work
(plan abort criteria), so they are held with the cap-work named.
options per tenant are oz's call: (a) cap semantics
`MemoryHigh`=plan cap / `MemoryMax`=measured floor, gate accounting
unchanged; (b) subprocess job scopes admitted as pool work;
(c) delegate/vm placement (consolidation spec wave 4 alternative).

- **bgutil-pot (cap 48, heavy)** — refuted: node aborts at
  `MemoryMax=48M` (also with `--max-old-space-size=32`), survives
  64M only swapping 84M, working set ~100–120M (128M cap peak
  119.9M), unit peak since dec 24: 149M. cold ping ~11s at every
  cap ≥64M; yt-dlp plugin ping timeout is 5s
  (`getpot_bgutil_http.py _GET_SERVER_VSN_TIMEOUT`), so a cold
  socket activation reads as server-unavailable and the pot is
  skipped — cold start breaks its use, reclassification candidate
  per plan. caller is tunes-add's yt-dlp plugin (:4416).
- **tunes-add = retention-pond (cap 32)** — one unit, not two:
  `tunes-add.service` is the retention pond behind
  add.casuconsulto.click :8471; registry `retention-pond` and the
  plan's `tunes-add` row are the same tenant, cap counted once.
  refuted: yt-dlp+node(ejs)+ffmpeg audio download probe peak 268M
  cgroup; unit `MemoryPeak` 119M since dec 24. also `PORT` is read
  only from its `.env` file (`app.py` ENV dict), systemd
  `Environment=` cannot shift the backend port until the app reads
  `os.environ`. `/api/library/events` SSE is held by the player, so
  it is resident while held regardless.
- **kinesys (cap 40)** — refuted: idle uvicorn alone sits at
  `MemoryCurrent` 41.8M under a 40M cap probe; unit `MemoryPeak`
  57.8M since dec 21 (pipeline subprocesses: transcribe/render/
  ffmpeg). `/events` SSE is held by the VM WhisperX align
  subscriber — resident while held, and startup
  `mark_interrupted_failed` makes idle-stop mid-job destructive
  unless the reaper's queue probe is proven against active (not
  just queued) jobs first.
- **casu-dl (cap 32)** — refuted: download probe hit the 32M cap
  with 56M swap peak and the yt-dlp fetch failed. clown health
  poller hits `/toy/healthz` every 30s, so socket activation wakes
  it within 30s of any idle stop; idle gain ~0 until the poller is
  socket-aware (poll the socket, or accept cold healthz latency —
  cold is 0.30s, inside the clown's 3s probe timeout).

## cold starts recorded (parallel instances, plan caps, ec2)

| tenant | cold to first http response | note |
|---|---|---|
| gigglebitch-renderer | 0.19s | through flipped socket, health 200 |
| casu-dl | 0.30s | 401 unsigned healthz, `MemoryCurrent` 13.3M |
| tunes-add | 0.39s | empty-state copy, status 200, 24.3M |
| kinesys | 1.13s | health 200, 41.8M current at cap 40 |
| bgutil-pot | ~11s | ping, caps 64–128M; never at cap 48 |

## debt / next

- doctor ledger checks for pool (resident past idle, spike
  concurrency >1, pool pss vs 96) read `/run/spike-pool/pool.json`;
  not wired into casu doctor in this slice.
- held tenants flip only after the cap-semantics call above;
  `install.sh <tenant>` flips explicitly once resolved.
- renderer renders at larger sizes than the proof render may hit
  cap 64 (unit comment peak target 60–160M at 4096px/heavy stacks);
  OOM kills the renderer alone, api falls back to in-process rust,
  socket re-arms. watch `MemoryPeak`/OOM in journal.
