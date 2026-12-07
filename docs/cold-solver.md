# Cold closure solver (Rust WASM)

The task engine's processing discovery repeats `evaluatePass` until the admitted
and Multi Step recipe sets stop changing. On an unprepared roll that loop costs
several full passes. The cold solver computes the same fixpoint in a
WebAssembly module, then the engine runs one ordinary final pass seeded with the
proposed sets.

## How a proposal is used

- `app/tasks/cold-solver/pack-compiler.mjs` compiles a catalogue variant's
  prepared tables into a binary pack (about 10 MB and 600,000 gates on the
  native dataset, 5 s to compile). Every variant of `engine.mjs` `variant()`
  (skill guide tasks, corrections and milestones, Early Travel Unlocks; key
  `tasks:corrections:milestones:early`) has its own pack, cache key and
  status. A pack is loaded into its own WASM instance at worker
  `prepare-rules` or on the variant's first in-scope evaluation. How it is
  obtained depends on the mode below.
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
  discovery and rechecks the store at most every 2 s on later evaluations. A
  missing default pack is reported as `coldSolverPack: 'missing'` in the ready
  message; any other variant the worker evaluates is reported after the
  evaluation in a progress message `{ coldSolverPack: 'missing',
  coldSolverVariant }` (`engine.coldSolverMissingVariants()`), rate-limited to
  at most once per re-arm cooldown while the pack stays missing so an eviction
  before the lane loads it can still trigger re-publication.

Packs live in `<warm store>/cold-solver` (`WARM_COLD_SOLVER_LIMITS`: 96 MiB,
about eight packs, at most eight entries, separate from calculator results so
result churn never evicts them). An entry holds the pack bytes, the bind-name tables, the literal binding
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
a `missing` ready or progress message in cached mode, the scheduler queues that
variant (deduplicated, first in first out, one publication at a time). Before
each publication it waits
`RS3_COLD_SOLVER_PUBLISH_DELAY_MS` (default 30 s, also forwarded by
`scripts/linux/runtime.mjs`), then runs `cold-solver-pack` (never routed from
HTTP; `coldSolverVariant` names a non-default variant) through the calculator pool (`calculatorPool.runMaintenance`) when
pooled — respecting `maxCalculators`, pool RSS accounting, interactive yielding
and a publication deadline — or in one temporary calculator when unpooled, then
retires temporary advisory workers. Lanes pick the pack up on a later
evaluation without a restart. A successful publication can re-arm after a short
cooldown if the cached entry later expires or is invalidated; a miss reported
during the cooldown waits on a timer and queues the variant once it ends, and
cancellation, `clear()` or a failure drops the wait. A publication
that yields to interactive work keeps its place at the head of the queue.
Publication is skipped under an enforced service memory budget or a custom
worker factory, is cancelled immediately when `scheduler.close()` begins, and
is disabled for the scheduler's lifetime after any failure, including the
calculator's memory ceiling or deadline. A publication that reports it could
not store a pack (memory cap, store refusal) disables only that variant.
Calculations are unaffected either way.

## Scope and fallback

The solver proposes nothing, and JS discovery runs, for:

- the kill switch, and cached mode before a pack is published;
- How requests, and transport baselines while no pack is loaded (see below);
- custom transport routes, lodestones or transport facts in the engine
  options, and datasets without a retained cache-surface index;
- with automatic transport, a partner whose Early Travel Unlocks rule selects
  another catalogue variant than the focused member's (its baseline would
  evaluate another catalogue);
- legacy (original-picker) inputs the closure consults (`legacyScopeProblems`
  in `state-bind.mjs`): unmigrated map rules or manual sections, area overrides
  and source backlogs before migration schema 2, the always-read manual
  monsters, equipment and primary, passive and maximum skills, Slayer locks and
  assigned XP rewards, non-empty `gameplayMigration.randomLootSources`,
  malformed legacy shapes, a migration marker without a known schema version
  or with unknown keys, unknown non-empty map or chunk info keys, and any
  unknown non-empty `legacy` branch. Readers index
  `maps[String(sourceMapId)]`, so a null `sourceMapId` reads `maps.null`. Migrated
  members' map rules and deletable chunk info, and presentation-only map
  branches (chunks, order, settings, notes), are admitted, and `resolveRules`
  resolves rules as `evaluatePass` does;
- more than five members, unknown bases, and members with
  inputs the pack does not bind (`PERSONAL_FIELDS` in `state-bind.mjs`:
  teleports, primary overrides, passive and maximum levels, XP choices).
  Records the closure never reads (`CLOSURE_NEUTRAL_FIELDS`: achievement and
  item progress, RuneMetrics and original-picker sync records, task
  alternatives) are admitted, and the personal progress and controls below are
  bound; everything else stays fail-closed;
- personal progress or controls the binding cannot reproduce: non-integer
  passive levels, malformed progress or control shapes, unknown boss gate ids,
  unknown backlog kinds, override or backlog keys the saved state refuses
  (blank or unsafe property names, non-canonical section ids, teleport ids
  over 200 characters or more than 512 of them), a false section override, a true one under F2P or
  one naming a section the pack does not compile, a true area override naming
  a node that is not an area, a teleport override of a catalogue route, and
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

### Personal controls

`CONTROL_FIELDS` bind as CONTROL literals (`names.controls` descriptors,
`controlValues` in `state-bind.mjs`), checked shape by shape in
`stateScopeProblems`:

- `bossUnlocks` and observed levels open boss gates per evaluated member
  (`boss-manual`, `boss-levels`), as `evaluateBossGate` does; a closed gate
  removes its monsters.
- `sourceBacklogs` close an object, NPC, monster, shop, spawn or item source
  (`source-open`). Each check is compiled once where it applies: collected
  entities and triples are gated where the state layer reads them (a spawn by
  its item too), a resource by every spelling, and a base item source once per
  publication (a spawn by its location, shop stock by the item, task-unlocked
  stock by the shop as well, a drop by the item next to the monster's own
  check).
- `areaOverrides` and true `sectionOverrides` claim or block areas and
  sections for each member slot (`area-ok`, `area-on`, `section-on`); a false
  area override also blocks its `UnlocksArea` task. A true section key that
  names no node, landing component or topology section only adds a diagnostic
  in JS and is admitted as inert. Teleport overrides of non-catalogue routes
  are inert too.
- `slayerLock` caps Slayer at its level. The blob header carries the lock
  (words 9..11: level, Slayer index, the level `refreshSlayerLevel` raises
  to), the locked level is part of the initial passive levels, and
  `slayer-within` gates every Slayer cap check above it. The release gate
  (effect kind 3) fires on a reachable assignment target at or below the lock
  level (`slayer-target`, boss gates included) or a Slayer primary method
  other than an assignment; the solver then lifts the cap and re-reads the
  skill's XP. While locked, assignments earn no Slayer points, so `Slayer
  Rewards` shops and Slayer-point requirements need another points source.
  The solver rejects a lock blob whose locked passive level is not
  `min(lock, cap)` or whose release level lies outside `min(lock, cap)..cap`
  (the binder caps the release level at the unlocked cap).

With automatic transport every member, owner and partner, is bound the same way
for its transport-off baseline (`deriveAutomaticTransport`). Its facts start
from `automaticSeedFacts`: the explicit facts, overridden by the member's own
observed levels and by its completed quests (own quest progress, or completed
`Quest` rows of `state.tasks` without another member's progress). The solver
fills the remaining levels from the baseline's training and items, coins and
conditions from the baseline closure. A completed task's one-time reward counts
as non-renewable item evidence for that member (transport payload word 5,
`R`: one reward-mask byte per task and member, the task count with automatic
transport, 0 otherwise).

Boosting, Multi Step, F2P and members content, explicit transport and the
completion scopes above are compared byte for byte against JS discovery in
`tests/cold-solver-wasm.test.mjs`; catalogue variants, legacy envelopes,
automatic transport with owner and partner progress, and per-variant
publication in `tests/cold-solver-phase2a.test.mjs`; personal controls in
`tests/cold-solver-phase2b.test.mjs`; automatic-transport baselines in
`tests/phase4-end-to-end-perf.test.mjs`. The pack format is version 4 (69
sections, twelve-word input header, skill-lock release effect) and the
pack-cache version is 4 (control literals), so older cached packs are misses.
A cached entry whose control descriptors are malformed does not decode, and
one whose descriptors differ from the binary's fails `validatePackBinary`.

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

## Transport baselines

With automatic transport, `deriveAutomaticTransport`
(`app/core/automatic-transport.mjs`) evaluates each member once with transport
off (the transport baseline) before every roll, task toggle and chunk
prediction that changes its signature. That baseline may take a solver
proposal, under these rules:

- It only borrows a solver that an ordinary evaluation or worker
  `prepare-rules` already loaded for the variant. It never compiles, loads or
  publishes a pack, so a cold engine or a cached-mode miss keeps JS discovery.
- The final pass is the compact baseline projection (producer rows, access,
  items, training levels). It is accepted only when it reproduces the proposed
  admitted and Multi Step sets, reports no `sourceExclusions`, and its training
  levels, passive levels and primary flags equal the solver's converged views.
  Otherwise JS discovery runs.
- It always bypasses the eligibility cache, dependency-base reuse and the play
  fast path (regardless of caller options), and keeps its own counters
  (`baselineProposed`, `baselineAccepted`, `baselineRejected`,
  `baselineOutOfScope`, `baselineFailed`) in the variant's `coldSolverState()`
  entry, so the ordinary counters keep describing play and sidebar evaluations
  only. An accepted baseline sets `metrics.coldSolver.transportBaseline`.

The final pass first seeds task validity from the solver's `ST.VALID` bits
(`replay.seedValid`), as the play fast path does, and skips the discovery
scan. Unlike the play fast path it keeps JS obligation, rows and diagnostics,
and it proves the seed before use:

- the seed is declined for duplicate task ids, a catalogue that differs from
  the pack, custom tasks, unsupported rules, a seeded row that discovery could
  never admit (statically blocked, or a recipe outside the proposed admitted
  set) and a produced object overlapping an explicit `Objects`
  `SourceLocations` selector;
- the seed must be closed: in the converged state, every invalid row in
  discovery's scope must still fail `check` (the projection's processing rows
  already run that check). JS discovery stops at exactly that condition, so a
  closed seed that reproduces the solver's sets and skill views is the same
  fixpoint. Soundness (no seeded row lacks support) is the solver's least
  fixpoint, as for the play fast path.

A declined seed, or one whose projection does not reproduce the proposal,
reruns the unseeded pass above; `coldSolverState()` counts `baselineSeeded`
and `baselineSeedDeclined` with the last `baselineSeedDeclineReason`, and a
seeded result sets `metrics.coldSolver.seededValidity`.

Its work counters differ from a JS discovery (one pass); the published
training, diagnostics, item names and every field's contents (including the
`processing.eligibleTaskIds` and `processing.multiTaskIds` sets) are identical.
A seeded pass materializes sources in catalogue order rather than discovery
order, so these orders may differ: producer rows, each row's and item's source
list (including nested `sources[].locations` arrays for produced objects),
`processing.eligibleTaskIds` (when expanded non-skill sources insert
processing groups in a different order), `access.objects`, and both the keys
and per-entry location sets of `access.locations`. `deriveAutomaticTransport` reads producer rows by id
and item sources only through order-independent renewability checks
(`renewableSource` memoizes successes only), keys its facts by the sorted item
list, uses `access.components`, `access.sections` and `access.bases` as sets,
and never reads `processing`, `access.objects` or `access.locations`; route and
budget callers consume only the derived facts and reachability (direct callers
of `deriveAutomaticTransport` can observe the source/processing order only on
its returned `baseline` and `itemEvidence`).
`tests/phase4-end-to-end-perf.test.mjs` compares baselines with these orders
normalized and full automatic-transport evaluations exactly.

## Play fast path

`engine.evaluate(state, memberId, { playFastPath: true })` lets a compact play
reply skip the proving final pass. After `proposeClosure`,
`evaluatePlayFastPath` runs one `evaluatePass` seeded with the solver's status
bits instead of discovering them:

- `ST.VALID` seeds task validity, so the pass publishes sources without the
  discovery scan;
- `ST.OBL` answers every own-origin `obligation` root;
- rows hidden from the member's play view (`fastHiddenRow`) keep only the
  fields the worker's collection, equipment, presentation and map stages read.
  Their status comes from validity and `ST.AVAILABLE`; a row that can name an
  unsupported blocker or a capped skill still runs `check`. Skilling, relic and
  unlock specialist rows keep their full projection;
- `addUnknownDropWarnings` is skipped: it only extends explanations, which the
  play view omits.

Visible rows, access, items, equipment, training and `processing`
(`selectProcessingSources`) are built as in the full pass. The engine then
checks that the projection reproduces the solver's admitted and Multi Step
sets, has no `sourceExclusions` and has the solver's converged levels, passive
levels and trained flags (`solve().views`). Any mismatch falls back to the
ordinary proposal path, as do duplicate task ids, a catalogue that differs
from the pack, custom tasks, unsupported rules, and everything outside the
proposal scope above (cycles, limits, restarts, `noxpDup`, How requests,
transport baselines, unbound personal progress). `coldSolverState()` counts
`playAccepted` and `playDeclined` with the last `playDeclineReason`.

The result is marked with non-enumerable `metrics.playOnly` and
`metrics.coldSolver.playFastPath`. Its discovery counters (`passes`, `checks`,
`dependencyChecks`, `accessPasses`) describe the work done and differ from JS
discovery; `app/play-view.mjs` includes `metrics` (with those counters) in play
replies, so parity tests exclude them when comparing fast-path play replies
with JS discovery. Item and row source lists follow the seeded discovery order
and do not reach a play reply. Nothing proves the result, so it is never a full
result:

- the eligibility cache keys `playFastPath` away, serves a retained full
  result to a fast request, and never stores a play-only result; `howInputs`
  skips it too;
- the worker asks for it only for compact play-v1 evaluations
  (`json-shared-v1` with `resultView: 'play-v1'`) and tags the snapshot
  `playOnly`. Every full-baseline caller (full evaluation, predict, sandbox,
  chunk planning, area check, death estimates) replaces a play-only snapshot
  under the same key with a full evaluation, and the cache swaps the record and
  its charge. Why upgrades it in place and returns exact evidence (with no
  snapshot it stays unavailable); How evaluates without the baseline; resident
  planning treats it as a miss.

Transport access also got cheaper for every mode: the per-evaluation
transport memo now serves explicit transport as well as automatic travel, and
`transportReachabilityPaths` skips topology bases the member does not own
(no node or edge on them is eligible).

`tests/play-fast-path.test.mjs` compares the play facts of the fast path with
JS discovery on empty and personal-progress duo saves (completion scopes any,
all and personal, Best in Slot shown and hidden), checks the fail-closed cases,
compares every compact play reply of a worker in each mode, and checks that
each follow-up request after a play roll matches a JS worker.

Warm engine `evaluate` on the native dataset, two-member 40-chunk BFS save,
BelowNormal priority (minimum / median of 10 runs, ms):

| Save / Member | JS discovery | WASM proposal | Play fast path | WASM bind + solve |
|---|---:|---:|---:|---:|
| Empty (`p1`) | 934 / 1,004 | 621 / 651 | 246 / 289 | 15.5 |
| Empty (`p2`) | 1,037 / 1,135 | 680 / 737 | 291 / 330 | 10.7 |
| Personal + explicit transport (`p1`) | 926 / 1,257 | 512 / 647 | 251 / 328 | 15.7 |
| Personal + explicit transport (`p2`) | 660 / 721 | 481 / 520 | 209 / 230 | 8.7 |

The 100 ms target is not reached. The remaining cost is spread over stages the
seeded pass still runs in JS: personal transport access, item source
collection, visible-row projection, access serialization with processing
selection, membership and the pre-loop setup.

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
the crate tests, the byte check, `tests/cold-solver-wasm.test.mjs`,
`tests/cold-solver-phase2a.test.mjs`, `tests/cold-solver-phase2b.test.mjs` and
`tests/phase4-end-to-end-perf.test.mjs`, which compare WASM and JS results on the native packs.
