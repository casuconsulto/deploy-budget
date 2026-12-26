# one-box wave4 slice A — always-on units to ec2, capped

2026-12-25. spec: `~/workspace/specs/one-box-optimization-plan.md`
wave4. A bucket budget 205mb; cap sum before slice 213.

## the 8mb

harness-gate demoted A -> K socket-activated (cap8, idle exit
10m, an open sse stream counts as active): 5 req/14.5h in the
cloudzy caddy log. A cap sum 213 - 8 = **205**.
bidipoqo evaluated, stays A (bridge sse stream held + wake
spool). up evaluated, stays A (screenshot describe worker queue
+ transcode/describe in-flight; idle exit would drop queued
jobs). tailscaled stays where it is (cloudzy, active) per plan
open-call resolution; not touched by this slice.

## moves (flips authorized, token-verified)

- **up** cloudzy -> ec2 :8045 (ec2 :8005 is tasks). files/
  (42 files, 6.8M) + screenshots.db + up.env migrated copy-first,
  secret lines hash-verified, never printed; final delta sync
  after stopping cloudzy up. /deck/* deck-edge mirror (149M) +
  per-minute sync cron moved with the site; cloudzy cron removed,
  ec2 cron installed. dns up CNAME -> ec2 hostname. driver token
  observed live post-flip (long verify window: capped cold start
  ~24s). source pulled from cloudzy local-only git into
  ~/workspace/up-service, history preserved; github enrollment
  still oz's call.
- **harness-gate** cloudzy -> ec2 socket-activated :8099,
  upstream ec2 343-harness :18085 (heavy slice flipped harness
  direct; tunnel retired). passkey store copied, hash-verified,
  enrolled=4 before and after flip, rp unchanged. dns harness
  A -> 54.204.96.124. driver token observed live post-flip.
  driver gained a `socket` service spec for this (render +
  validate + payload install/enable/restart, stops running
  service instance first) and `memory_swap_max_mb`.
- cloudzy up + harness-gate stopped and disabled, units and
  trees left in place as rollback.

rollback: up — dns CNAME cloud.casuconsulto.click +
`systemctl enable --now up` on cloudzy + restore deck-edge cron
there (uploads after flip live only on ec2: copy files/ +
screenshots.db back first). gate — dns A 172.86.85.253 +
`systemctl enable --now harness-gate` on cloudzy (passkeys
enrolled after flip live only on ec2: copy store back first).
caps — remove `/etc/systemd/system/<unit>.service.d/10-one-box-cap.conf`
+ daemon-reload + restart (holder: deliberate restart only).

## caps

already-ec2 A units got drop-ins (`caps/*.conf` here, installed
as `10-one-box-cap.conf`): MemoryHigh = cap (steady resident
target), MemoryMax = spike wall sized from measured peak,
MemorySwapMax bounds footprint growth, runtime hygiene env
(MALLOC_ARENA_MAX=2 python/ruby, NODE_OPTIONS heap cap relay,
GOMEMLIMIT/GOGC go units). bouncer-holder capped runtime-only
via set-property, no restart (irc presence); drop-in lands on
its next deliberate restart. up/gate caps ride their driver
unit renders (up High15/Max224/Swap96, gate High8/Max32/Swap16).

| tenant | cap | fresh foot | capped pss | settled pss/foot |
|---|---:|---:|---:|---:|
| casu-mcp | 40 | 47 | 37.4 | 40/89 |
| tcpbot | 30 | 67 | 30.4 | 30/63 |
| hardchats-relay | 25 | 34 | 26.5 | 26/26 |
| casu-clown | 20 | 40 | 19.3 | 19/38 |
| bownser brain+holder | 18 | 19 | 18.3 | 18/21 |
| bidipoqo | 15 | 38 | 15.1 | 14/33 |
| up | 15 | 38 | 14.6 | 15/38 |
| casu-gitlog | 11 | 13.5 | 10.6 | 8/8 |
| casu-discord-admin | 9 | 12.4 | 10.2 | 8/8 |
| 343-harness (heavy slice) | 22 | — | — | 12/12 |
| **A sum** | **205** | | | **190 pss** |
| harness-gate (K) | 8 | 12 | 7.6 | 7/12, idle-exits |

smaps_rollup per unit on ec2, 2026-12-26 ~04:15 utc settled
measurement; capped column is minutes after restart under
MemoryHigh reclaim. footprint (pss+swap-pss) exceeds cap for
the python/ruby tenants: the interpreter base lives in swap
under MemoryHigh, resident pss meets the ledger. that is the
named defect shape for A python units; the lazy host is how L
tenants avoid it. mem_available 231mb after, swap used ~937mb.

cost named: capped cold starts — casu-mcp ~54s to listening
(was ~23s uncapped), up ~24s. warm mcp root 0.8s. if that
bites in the 24h observation, the drop-in rollback above is
the lever, per unit.

## owed / observation

- 24h observation per plan: canonical 5xx, swap-in rate,
  mcp/up cold-start pain, gate idle exit + re-activation in
  the wild, deck-edge sync cron on ec2 keeping mirror current.
- sizing measurement >=1h post-restart per plan ledger rules;
  settled column above is ~15m, re-measure at observation end.
