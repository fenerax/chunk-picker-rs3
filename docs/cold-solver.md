# Cold closure solver (Rust WASM)

The task engine's processing discovery repeats `evaluatePass` until the admitted
and Multi Step recipe sets stop changing. On an unprepared roll that loop costs
several full passes. The cold solver computes the same fixpoint in a
WebAssembly module, then the engine runs one ordinary final pass seeded with the
proposed sets.

## How a proposal is used

- `app/tasks/cold-solver/pack-compiler.mjs` compiles the variant's prepared
  tables into a binary pack (about 10 MB on the native dataset). The pack is
  compiled once per engine variant, at worker `prepare-rules` or on the first
  in-scope evaluation, and loaded into its own WASM instance.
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

## Scope and fallback

The solver proposes nothing, and JS discovery runs, for:

- unless `RS3_WASM_SOLVER=1` is set (opt-in until direct WASM projection and
  pack caching eliminate the worker-startup compile cost);
- How requests and transport baselines;
- catalogue variants (skill guide tasks, corrections, milestones, Early Travel
  Unlocks), custom transport routes, lodestones or transport facts in the
  engine options, and datasets without a retained cache-surface index;
- more than five members, unknown bases, legacy map migration, and members with
  personal progress, completions, backlogs or overrides;
- a missing, malformed or import-requiring module, a rejected pack or input, or
  a trap (the instance is then released);
- memory pressure. With `RS3_ENGINE_VARIANT_BYTES` set, a pack is admitted only
  if the variants still fit with it. Over the cap, solvers are released before
  any variant is evicted, and no later pack is compiled in that engine.

`engine.coldSolverState()` reports admission and per-variant status and counts.
Pack roots and the WASM memory are part of `retentionRoots()`, and the solver
status is part of `retentionState().structural`.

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
