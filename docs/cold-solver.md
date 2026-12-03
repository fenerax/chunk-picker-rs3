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
  publish JS-specific diagnostics. Neither is a unique-ID solve whose final
  selection excluded a NoXp recipe for a duplicate output (`noxpDup`, a 0/1
  flag cleared on cycle or limit exits): the final pass would report
  `sourceExclusions` and be rejected anyway, so the engine skips it (catalogues
  with repeated `PickerId` values defer to the JS final pass, which compares
  canonical task IDs).

The result contract is the JS one. `metrics.processingPasses` is 1 and
`metrics.coldSolver` holds the solve time and solver counters; both are
non-enumerable, so serialized results match the JS discovery.
`metrics.coldSolver.obligationMismatches` counts rows whose `obligation`
differs from the solver's obligation bit (`ST.OBL`, the pack's `taskObl` gate).
It does not affect acceptance; the parity tests require it to be 0.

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
  overrides or progress the pack does not bind (`PERSONAL_FIELDS` in
  `state-bind.mjs`: teleports and teleport, section, area and primary
  overrides, source backlogs, passive and maximum levels, Slayer lock, XP
  choices and boss unlocks). Records the closure never reads
  (`CLOSURE_NEUTRAL_FIELDS`: achievement and item progress, RuneMetrics and
  original-picker sync records, task alternatives) are admitted, and the
  personal progress below is bound; everything else stays fail-closed;
- personal progress the binding cannot reproduce: any member's completions,
  skill or quest progress, obtained equipment or backlog together with
  automatic transport (`deriveAutomaticTransport` reads them through its own
  baselines), observed levels that could open a boss gate with the best
  gettable gear, non-integer passive levels, malformed progress shapes, and
  personal transport facts that are neither booleans nor finite numbers;
- a missing, malformed or import-requiring module, a rejected pack or input, or
  a trap (the instance is then released);
- memory pressure. With `RS3_ENGINE_VARIANT_BYTES` set, a pack is admitted only
  if the variants still fit with it. Over the cap, solvers are released before
  any variant is evicted, and no later pack is compiled in that engine.

### Personal progress

`createPersonalBinder` (`state-bind.mjs`) binds the focused member's progress
the way `evaluatePass` reads it (`BOUND_PERSONAL_FIELDS`):

- `completedTasks` set a COMPLETED literal per supported task. A completed task
  is valid and seeds its recipe row: `selectProcessingSources` admits it before
  NoXp, availability or ingredient checks, and its final row is available
  unless membership blocks it (pack section `taskAvail`). Completed tasks in
  capped categories raise the initial passive level.
- `taskStatus` backlogs, `PersonalQuestProgress`, personal entry alternatives
  and completed-task dependencies set one PERSONAL literal per task, part of
  its readiness. A challenge completion is closure-neutral: `evaluatePass`
  never reads it, and the final overlay applies it in JS.
- `skillProgress` observations of the member (`progressBelongsToMember`) set
  the initial passive levels, which travel in the input blob (header word 8,
  one Int32 per pack skill after the fire list); `questProgress` filters the
  completed quests. With explicit transport, both merge into the transport
  facts as `personalFacts` does.
- `obtainedEquipment` and obtain-task completions set a RECORDED literal per
  recordable item: a primary, own, non-shop source, unless item membership
  blocks it.

Boosting, Multi Step, F2P and members content, explicit transport and the
completion scopes above are compared byte for byte against JS discovery in
`tests/cold-solver-wasm.test.mjs`. The pack format is version 3 (69
sections, nine-word input header) and the pack-cache version is 3 (obligation
status bit, `noxpDup` stat and final-state views), so older cached packs are
misses.

`engine.coldSolverState()` reports admission and per-variant status and counts.
Pack roots and the WASM memory are part of `retentionRoots()`. The solver
status is part of `retentionState().structural`; its linear-memory size is
`retentionState().coldSolverBytes`, charged as an exact additive delta like
parsed drop rates, so memory growth does not walk every retained graph. Without
a variant byte cap, structural changes no longer walk the graphs either:
`retentionLedger()` measures them itself when it is read. That removes two
walks of about 1.1 s each from the first preparation and evaluation of an
uncapped engine. With a cap, every growth is still checked against it, solvers
are released first and variants evicted after, as before.

## Direct projection (not implemented)

The proposal replaces the discovery passes only. Every accepted evaluation still
runs the JS final pass, which proves the proposal and builds every view, NoXp,
How, complete-task and Why caches and Show Blocked output. On the native
dataset, with a synthetic two-member save, the median warm engine `evaluate`
of an unprepared roll is about 700 ms with an accepted proposal against
1,450 ms for JS discovery (empty progress), and about 990 ms against 2,700 ms
with personal progress and explicit transport. Binding and solving take 9-21 ms
of it; the final `evaluatePass` takes the rest, with personal transport access
(`refreshAccess`, about 450 ms) dominating the personal save. A play view
within 100 ms with exact parity needs those stages, with their safety
invariants, computed in the module; that is the remaining work.

What the module already proves per task, for every catalogue row:

- availability (`ST.AVAILABLE`, checked on every accepted proposal);
- own-origin obligation (`ST.OBL`). It matched the JS row on all 20,436 rows of
  the empty and the personal-progress synthetic duo saves.

Rule-free `hidden` follows from obligation, so the solver alone decides the
minimal fields of the roughly 17,500 hidden rows. It does not decide the
visible ones. On the same saves, 2,915 rows are visible and about 2,090 of
those are blocked. Each blocked visible row shows `blockers[0].detail`, which
is the first failing requirement in `check(task, true)` order, worded from the
shared access sets, item source lists, levels, boosts and points.

The worker also reads `items[].sources`, `access` and the rows' `sources` for
collection, equipment, presentation and map locations, so those must be
rebuilt as well. The pack holds source and access *presence* as gates. It has
none of the source objects (rates, placements, processing outputs) or their
JS insertion order. `instantiateSolver(...).views()` exposes the final fired
gates, levels, passive levels, trained flags, XP and threshold variables
without copying, for that decoding.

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
