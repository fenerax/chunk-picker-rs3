# Incremental unlock A/B — December 12, 2026

Performance measurement for [#296](https://github.com/fenerax/chunk-picker-rs3/issues/296).
It compares the default calculation with `RS3_INCREMENTAL_UNLOCKS=1` on the same
synthetic progressed Members unlocks. No application code changed. Raw numbers,
hashes and per-evaluation path diagnostics are in
[incremental-unlock-ab-2026-12.json](incremental-unlock-ab-2026-12.json).

## Result

**Keep the flag off.** In the production solver configuration, compact play
replies take the cold-solver play fast path and never reach the incremental
code, so the flag changes nothing there. Without the solver, the incremental
path does reuse checks: about 99.7% of them. Even so, it is **2.4–3.0× slower**
than the default, because enabling it switches off the monotone closure seed
the default relies on.

| Lane (solver off, 8 rolls, s: median / max) | Default | Incremental |
| --- | ---: | ---: |
| Owner: calculator task-ready | 3.771 / 5.089 | 9.178 / 12.741 |
| Owner: worker total | 3.339 / 4.478 | 8.111 / 11.870 |
| Owner: engine (`engineMs`) | 3.082 / 3.554 | 7.742 / 11.455 |
| Owner: worker less engine | 0.299 / 1.109 | 0.383 / 0.452 |
| Partner: calculator task-ready | 3.155 / 5.790 | 9.570 / 14.599 |
| Partner: engine (`engineMs`) | 2.465 / 4.333 | 8.106 / 12.762 |
| Selected path | `full` (`disabled-or-proof`) 16/16 | `incremental` (`ownership-addition`) 16/16 |
| Processing passes per evaluation | 1 (roll `13356`: 2) | 10 |
| Checks reused / calculated (owner, all rolls) | — | 3,772,687 / 15,723 |

With n = 8, nearest-rank p95 equals the maximum, so the table shows only
median and maximum. All 32 normalized `play-v1` results matched between
variants, for both members at every step. Task counts were 20,699–20,768.

With the production solver configuration (warm store present, pack published
before timing), every evaluation in both variants reported
`path: full, reason: play-fast-path` with a cold-solver result and zero reused
checks. That covered both warm-ups and the first roll's owner and partner
calculations. Engine time was 0.48–0.67 s per roll calculation. This lane is a
one-roll smoke check, not a latency population.

## Why incremental is slower

`computeEligibility` in `app/tasks/engine.mjs` sets
`canSeedClosure = … && !dependencyMemo && …`. Turning on incremental reuse
therefore disables the stored closure seed (the monotone warm-start
continuation from PR #411). The default seeds the previous admissions, verifies
monotone growth and finishes in one processing pass. The incremental path
starts staged discovery from an empty admission set and needs ten passes. Each
pass validates hundreds of thousands of cached predicates, so cheap reuse
repeated ten times costs more than one full pass. Worker time outside the engine
is about the same in both variants (0.30 s and 0.38 s median for the owner), so
nearly all of the difference is engine time. Time outside the worker's own
measurement is also larger (0.43 s and 0.80 s median). That covers state
transfer, any wait behind the previous request's deferred memo bookkeeping, and
parsing; this run does not separate them.

## Recommendation

1. Leave `incrementalUnlocks` off by default. This measurement gives no reason
   to enable it.
2. The one actionable change worth testing is to let the dependency memo run
   inside the seeded closure. That means removing `!dependencyMemo` from
   `canSeedClosure` and letting the seeded `evaluatePass` share
   `replay.dependencyMemo`. The memo validates each predicate against the inputs
   it read, so its correctness should not depend on how admissions were
   ordered. However, the design document deliberately avoided seeding, so this
   needs the opt-in full-game differential
   (`tests/opt-in/incremental-unlock-full.test.mjs`), the Q2 supervisor gate and
   this A/B again. The best possible result is one validated pass instead of
   one fresh pass. This A/B cannot show whether that beats the default.
3. Any production benefit also requires the incremental memo to run when the
   play fast path declines or is out of scope. In the measured configuration it
   was always in scope. The fast path already gives roughly 0.5 s engine time
   on these rolls, so the remaining production gap is likely outside the
   engine.

## Method

```sh
node scripts/perf/incremental-unlock-ab.mjs --out .local/perf/incremental-ab-solver-off --rolls 8 --order AB --solver off
node scripts/perf/incremental-unlock-ab.mjs --out .local/perf/incremental-ab-smoke --rolls 1 --order AB --think-ms 100
```

- Baseline `2081ae322eb01bd901171ae1cc95f9978748c965`, Node v26.13.1, Windows 11,
  i7-8700K (12 logical CPUs), about 32 GiB RAM (7.7 GiB free at start).
  Both scripts and their children ran at BelowNormal priority, in sequence,
  under a heavy-work lock with a lease shorter than ten minutes.
- Full game dataset `duo-legacy`, digest
  `0aa92d6582646b7553686525995b150e61b959e0807be26730fc24ba91a76c2a`, prepared
  as the server prepares it (`prepareServerDefinitions`, reviewed overlays).
- Fixture: `createGroupState` with `player1`/`player2`, `content.f2p: false`,
  and 100 surface chunks each by numerically sorted BFS from `12850` and `12854`
  (the December 1 Members fixture construction). Normalized fixture SHA-256:
  `fff7cbca4671157b553a9cf0d93d7d8e675f8f76c7bf9a7d70d4d564e01c8c6d`. No saves
  were read.
- Rolls: the first eight of the December 1 Members order (`13877, 11059, 13613,
  13614, 13622, 12344, 13356, 13612`), added cumulatively to `player1`.
- Each variant runs in a fresh child process with the production calculator
  (`app/tasks/worker.mjs`) as a worker thread, using the server's worker inputs.
  After both members warm up on the starting map, each roll requests the
  owner's compact `play-v1` reply, then the partner's, with 250 ms of idle time
  before each request so deferred bookkeeping can run as it would between user
  actions.
- `--solver off` sets `RS3_WASM_SOLVER=0`. `--solver pack` (the default) gives
  the worker a temporary warm store and publishes the cold-solver pack before
  timing, which matches what a server with a warm store does.
- A preload (`incremental-unlock-ab-probe.mjs`) records only the engine's
  nonenumerable `unlockCalculation`, cache-hit, solver and pass counters for
  each evaluation.

## Timing boundaries

- **Calculator task-ready**: from serializing the state in the parent through
  the parsed `playJSON` reply. It includes worker queueing behind deferred
  bookkeeping. It is **not** browser roll-to-`tasks-shown`: it excludes HTTP,
  the command save, scheduler admission, browser adoption and drawing. Earlier
  reports put those at roughly 0.3–0.6 s on top.
- **Worker total**: the worker's `evaluationMs`. **Engine**: `timingMs.engineMs`.
  Worker less engine covers collection, equipment, presentation and
  serialization.

## Limitations

- One AB pass per variant, not ABBA. The 2.4× gap is far larger than the run
  variation seen in earlier reports, but treat the absolute values as one-machine
  observations.
- The solver-on lane covers one roll. The bypass follows from the code, since
  compact `play-v1` requests always ask for `playFastPath`, and every observed
  evaluation confirmed it. Rolls where the fast path declines were not covered.
- Eight rolls, owner and partner both on the same map. Group view, disconnected
  partners and the non-monotone fallback chunk `12345` were not measured.
- No browser or HTTP end-to-end measurement. The prediction/prewarm lane was not
  used.
