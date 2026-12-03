# Cold closure solver (Rust WASM)

The task engine's processing discovery repeats `evaluatePass` until the admitted
and Multi Step recipe sets stop changing. On an unprepared roll that loop costs
several full passes. The cold solver computes the same fixpoint in a
WebAssembly module, then the engine runs one ordinary final pass seeded with the
proposed sets.

## How a proposal is used

- `app/tasks/cold-solver/pack-compiler.mjs` compiles the default catalogue
  variant's prepared tables into a binary pack (about 10 MB and 600,000 gates
  on the native dataset, 5 s to compile). The pack is loaded into its own WASM
  instance at worker `prepare-rules` or on the first in-scope evaluation.
  How it is obtained depends on the mode below.
- `app/tasks/engine.mjs` (`proposeClosure`) binds the state to the pack and
  solves it. The admitted and Multi Step sets it returns are only a proposal.
  The engine runs the final `evaluatePass` with them and accepts the result only
  if that pass reproduces exactly the same sets. Otherwise the proposal is
  discarded and JS discovery runs as before.
- Cycle, bounded-pass and full-discovery restart cases are never proposed; they
  publish JS-specific diagnostics.

The result contract is the JS one. `metrics.processingPasses` is 1 and
`metrics.coldSolver` holds the solve time and solver counters; both are
non-enumerable, so serialized results match the JS discovery.

## Modes and the pack cache

`RS3_WASM_SOLVER` selects the mode (`wasmSolverMode` in
`app/tasks/cold-solver/solver.mjs`):

- `0`: kill switch. No pack is loaded, compiled or published, and nothing is
  proposed.
- `1`: force. A calculator loads the cached pack, or compiles and stores it
  synchronously on preparation (the C2a behaviour, plus the cache).
- unset (any other value): cached. A calculator only loads a pack that is
  already in the warm store and never compiles. Without one, it keeps JS
  discovery, reports `coldSolverPack: 'missing'` in its ready message and
  rechecks the store at most every 2 s on later evaluations.

Packs live in `<warm store>/cold-solver` (`WARM_COLD_SOLVER_LIMITS`: two
entries, 96 MiB, separate from calculator results so result churn never evicts
them). An entry holds the pack bytes, the bind-name tables, the literal binding
and the catalogue task ids. Its key (`packCacheKey`) is the SHA-256 of the
cache version, the worker's warm-result namespace (dataset digest, all semantic
worker inputs, application sources and runtime), the variant key, the WASM
module digest and the Node and V8 versions. The warm store verifies the entry's
SHA-256; `decodePackEntry` then refuses an entry stored under another key or of
another version or shape, and opening it refuses task ids that differ from the
engine catalogue (the solver then fails closed). Loading a cached pack takes
about 25 ms to read and verify plus 45-60 ms to instantiate on the native
dataset.

Publication (`app/tasks/cold-solver/pack-publication.mjs`) is non-blocking. On
the first `missing` ready message in cached mode, the scheduler waits
`RS3_COLD_SOLVER_PUBLISH_DELAY_MS` (default 30 s, also forwarded by
`scripts/linux/runtime.mjs`), then runs `cold-solver-pack` (never routed from
HTTP) through the calculator pool (`calculatorPool.runMaintenance`) when
pooled — respecting `maxCalculators`, pool RSS accounting, interactive yielding
and a publication deadline — or in one temporary calculator when unpooled, then
retires temporary advisory workers. Lanes pick the pack up on a later
evaluation without a restart. A successful publication can re-arm after a short
cooldown if the cached entry later expires or is invalidated; publication is
skipped under an enforced service memory budget or a custom worker factory, is
cancelled immediately when `scheduler.close()` begins, and is disabled for the
scheduler's lifetime after any failure or refusal, including the calculator's
memory ceiling or deadline. Calculations are unaffected either way.

## Scope and fallback

The solver proposes nothing, and JS discovery runs, for:

- the kill switch, and cached mode before a pack is published;
- How requests and transport baselines;
- catalogue variants (skill guide tasks, corrections, milestones, Early Travel
  Unlocks), custom transport routes, lodestones or transport facts in the
  engine options, and datasets without a retained cache-surface index;
- more than five members, unknown bases, legacy map migration, and members with
  personal progress, completions, backlogs or overrides (`PERSONAL_FIELDS` in
  `state-bind.mjs`). Records the closure never reads
  (`CLOSURE_NEUTRAL_FIELDS`: achievement and item progress, RuneMetrics and
  original-picker sync records, task alternatives) are admitted; everything
  else stays fail-closed;
- a missing, malformed or import-requiring module, a rejected pack or input, or
  a trap (the instance is then released);
- memory pressure. With `RS3_ENGINE_VARIANT_BYTES` set, a pack is admitted only
  if the variants still fit with it. Over the cap, solvers are released before
  any variant is evicted, and no later pack is compiled in that engine.

`engine.coldSolverState()` reports admission and per-variant status and counts.
Pack roots and the WASM memory are part of `retentionRoots()`, and the solver
status is part of `retentionState().structural`.

## Direct projection (not implemented)

The proposal replaces the discovery passes only. Every accepted evaluation still
runs the JS final pass, which proves the proposal and builds every view, NoXp,
How, complete-task and Why caches and Show Blocked output. On the native
dataset, a warm `evaluate` with an accepted proposal takes about 480-570 ms
against 640-680 ms for JS discovery alone. The final pass's capability loop
(about 130 ms), row building (about 190 ms), unknown-requirement pruning (about
55 ms) and access checks (about 40 ms) make up nearly all of it. A play view
within 100 ms with exact parity needs those stages, with their safety
invariants, computed in the module; that is the remaining work.

## Building the module

The crate is `rust/cold-solver` (no dependencies). The committed module
`app/tasks/cold-solver/cold-solver.wasm` is a reproducible build from rustc
1.99.0 with the `wasm32-unknown-unknown` target:

```sh
rustup toolchain install 1.99.0 --profile minimal --target wasm32-unknown-unknown
(cd rust/cold-solver && cargo test --locked)
node scripts/build-cold-solver-wasm.mjs          # rebuild and install
node scripts/build-cold-solver-wasm.mjs --check  # compare with the committed module
```

Commit the rebuilt module with any crate change. The `cold-solver` CI job runs
the crate tests, the byte check and `tests/cold-solver-wasm.test.mjs`, which
compares WASM and JS results on the native packs.
