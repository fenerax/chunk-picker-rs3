# Testing

From the checkout root, use Node.js 24.20.0 or a newer 24.x release and npm.
There are no dependencies to install. Tests use public repository inputs and synthetic/temporary stores;
no plugin, running picker, downloaded Wiki cache or personal save is required.
The journal rollback integration tests execute release `06e15939` in a temporary
Git worktree. CI fetches that pinned commit before the Linux suite. For a local
shallow checkout, fetch it with
`git fetch --no-tags --depth=1 origin 06e15939dbf73ecd1a0e7bc9c29088e0281ca11e`
to run those cases; otherwise they report an explicit local skip. The ordinary
frozen-loader fixture regressions still run without Git history.
Node 24.19.0 lacks the native `entryFile` test-event metadata used by the
coverage reporter: its synthetic coverage test fails with `Native coverage
count mismatch`. Upgrade to 24.20.0 or a newer 24.x before running the suites.

```sh
npm run test:quick
npm test
```

`npm run test:quick` selects reviewed small-fixture tests for state, commands,
Undo, History, settings, tasks, planning and browser controllers. Fake DOM tests
do not launch a browser. `npm test` selects top-level `tests/*.test.mjs`
files, including server, worker and large-data integration tests, except the
files classified `differential`. Those detector cases run with
`node scripts/test.mjs differential` in `.github/workflows/differential.yml`.
The coverage gate requires that job's native per-case report as well as the
Linux and Windows reports, so moving a test cannot silently drop its coverage.
Neither ordinary command is a substitute for trying the application in a real browser.

Run `node scripts/ci/chunk-journey.mjs` with Chrome installed to exercise the
actual UI, worker and save service together. The Gallery workflow runs it on
pushes and pull requests. It creates a temporary two-player game and browser
profile, blocks external requests, and checks a clue absent from the Group
sidebar. It covers task filters, clue details, personal and Group views,
two-choice predictions, accepting a choice, reopening the chunk, completing
a task and reloading. On the shared PC use the same lock as for local tests.

When testing inside a Linux container, run it with an init that reaps orphaned
child processes (for example Docker's `--init` option). The full suite checks
that a calculator exits when its parent disappears. A container without a
reaping init can leave that exited process as a zombie and fail
`tests/process-worker.test.mjs` even though the calculator stopped.

Both use `scripts/test.mjs` and the adaptive native Node test runner. Full starts
with two files and may grow to six; quick starts with two and caps at two by
default. Reviewed heavy files run alone. Every admitted worker reserves 1 GiB
above a **4 GiB free-memory floor**. With less than 5 GiB free, admission waits;
free memory before retrying if a run appears idle. Allow extra memory for test
children and browsers. Timing depends on the machine and selected tests; there
is no current portable 60-second quick guarantee.

`RS3_TEST_CONCURRENCY` accepts 1–6 and sets the cap for either suite. A value
above two can raise quick's cap too. For a lower cap in a POSIX shell:

```sh
RS3_TEST_CONCURRENCY=1 npm test
```

In PowerShell:

```powershell
$env:RS3_TEST_CONCURRENCY = '1'
npm test
Remove-Item Env:RS3_TEST_CONCURRENCY
```

Keep expensive test, browser and performance runs sequential. No ignored
`.local` PowerShell wrapper is needed for these npm commands. Some legacy
measurement scripts require maintainer-only wrappers or Windows tools; they
are not part of setup and there is no `npm run test:timing` script in this
package. To time the ordinary suite, use your shell's timing facility, such as
`time npm test` in a POSIX shell.

Each run normally shares a fresh native Node bytecode cache among its isolated
test processes and removes that owned cache afterward. Node validates cached
bytecode against source; imports initialize and assertions execute normally.
Explicit `NODE_COMPILE_CACHE` and `NODE_DISABLE_COMPILE_CACHE` settings are
respected. Tests needing optional inputs or platform-specific facilities may
report skips, including the real pinned-Wiki-cache rebuild when that cache is
absent. Synthetic offline generator tests still run. A skip is not a failure;
check the final pass/fail/skipped counts and the process exit status.

To inspect selection without executing tests:

```sh
npm run test:quick -- --list
npm test -- --list
```

## Opt-in full-game unlock equivalence

The long unlock proof lives in `tests/opt-in/`, outside the runner's top-level
`tests/*.test.mjs` discovery. With the full-game dataset/profile selected in
the environment, run it explicitly with Node.js 24.20.0 or a newer 24.x release:

```sh
node --test --test-concurrency=1 tests/opt-in/incremental-unlock-full.test.mjs
```

It requires at least 2,500 chunk definitions and refuses the bundled F2P
slice. The three sequences retain all 78 complete-result comparisons against
cold full calculations: personal (20 unlocks), disconnected partner (eight)
and alternating ownership (eight), checking both members after each step.
Negative processing prerequisites and hidden processing counters are unchanged.
Allow several minutes, use the shared-PC lock and priority rules below, and
keep this proof separate from browser benchmarks. Its prior full-data evidence
is recorded in `docs/incremental-unlocks.md`.

`tests/incremental-unlock.test.mjs` remains in the default suite. Its small
fixtures cover personal and partner unlocks, dependency reuse, negative
processing prerequisites and full fallbacks without loading the full game.

For personal roll previews, run the opt-in worker check with the full dataset
and the same shared-PC limits. It accepts each of two pending choices on a
fresh copy of one synthetic save and compares added and removed task IDs
against the calculator's compact sidebar replies.

```sh
node --test --test-concurrency=1 tests/opt-in/active-roll-preview-full.test.mjs
```

## Browser benchmarks are not tests

The browser benchmark lanes (`scripts/perf/README.md`, "What each lane proves")
stay outside the default suite. Their pure helpers are tested in
`tests/bench-settle.test.mjs`, `tests/bench-verdict.test.mjs` and
`tests/real-shape-browser-bench.test.mjs`. Run a benchmark alone under the
shared-PC lock, never next to a test run: its timings are the result.

A synthetic receipt can show a regression but cannot prove the ≤0.5 s goal.
Only the owner's real save on the live site can.

## Large synthetic responsiveness checks

The save-transfer responsiveness checks run each large synthetic size in a fresh
child process. Fixture construction garbage is collected before measurement;
preview, apply and export keep their original 150 ms timer-gap ceiling, including
application allocation and collection. The hook, immutable state, portable
round-trip, History/provenance and main-thread baseline assertions remain in
`tests/helpers/save-transfer-responsiveness.mjs`. Queue, transport and admission
assertions remain in the entry file. The changed-pack release lifecycle fixture
uses a fixed Date clock for synthetic receipt identity; receipt expiry/future-time
refusal and ordered early-check budgets retain their independent tests.

## File telemetry

CI retains `test-ledger-<SHA>-<run ID>-<attempt>` and
`windows-ledger-<SHA>-<run ID>-<attempt>` artifacts for 35 days. The upload steps
use `always()`. `RS3_TEST_FILE_LEDGER` opts the ordinary runner into this small
append-only JSONL journal; Windows writes `windows-ledger.jsonl` in its work root.
Each newline-terminated record is written synchronously through one open file
descriptor, so killing the test process does not discard earlier receipts.
Uploading still requires a live Actions runner; loss of the VM cannot run an
artifact upload step.

The `rs3-file-ledger-v1` header binds the exact selected file inventory to
`sha` (the tested checkout SHA), `runId`, `runAttempt`, `lane` and `selectedAt`.
Admission/completion records have a repository-relative `file`, `attempt` (1 or
2), and a `value` patch. Materialize one receipt per selected file with:

```sh
node scripts/ci/file-ledger.mjs downloaded/test-ledger.jsonl
```

Each receipt has `file`, `firstAttempt` and nullable `retry`. Both attempts carry
`outcome`, `admittedAt`, `completedAt`, `queueWaitMs`, `processWallMs`, `fileWallMs`,
`bodyMs`, `datasetId`, `datasetDigest`, `datasets`, `solo`, `concurrency` and
`errors`. Queue wait starts when that scheduler invocation starts (retries get
their own wait); concurrency is the active file count at admission. Timing
units are milliseconds. `processWallMs - bodyMs` combines controller startup,
imports, hooks and teardown; it does not measure dataset loading separately.
The first runtime provider resolved by the entrypoint or a descendant supplies
the observed dataset identity and digest. Without a runtime provider, the
configured dataset ID is retained with a null digest and empty `datasets`;
model-only tests need not load a dataset just for telemetry.

The reader initializes every selected file as `not-admitted` and marks an
admitted file `interrupted` until it gets a completion. A missing final summary
or torn last line is supported. Windows retries populate `retry` without
replacing `firstAttempt`; the existing pass/FLAKY/fail policy is unchanged.
`errors` retains only bounded message/name/code/failureType/cause records.
Messages and primitive causes are always redacted. Names and failure types use
fixed public lists; codes use the current platform's Node `os.constants.errno`
names plus `ERR_ASSERTION`, `ERR_BUFFER_TOO_LARGE`, `ERR_INVALID_ARG_TYPE`,
`ERR_MODULE_NOT_FOUND`, `ERR_TEST_CANCELLED`, `ERR_TEST_FAILURE`,
`ERR_WORKER_INIT_FAILED`, `ERR_WORKER_OUT_OF_MEMORY` and `ERR_ZSTD_GENERIC`.
Every other error-field value becomes `[redacted]`, including numeric and boolean
payloads. No environment dump, stdout, stack or assertion payload is retained.

The final summary reports selected files, completed attempts and `overheadMs`:
measured ledger initialization, serialization, redaction and synchronous I/O,
plus native error transport and dataset receipt collection costs. This measures
instrumentation work, not a causal comparison of total job runtimes. Artifact
transfer time is separate. The targeted ledger test also benchmarks 750 files
against a two-second wall budget and kills a synthetic writer to verify partial
recovery. No full suite is needed to run that test.

## Adding tests

### Hosted stability proof

A flaky test is a bad test: delete and rebuild it; never retry it or raise its
timeout to obtain a pass. New and rebuilt entry files that can be
timing-sensitive must pass 50 first attempts per relevant OS before landing,
alongside normal full CI and the old-to-new assertion/coverage map for
replacements. A failure invalidates the proof for that SHA; repair the test and
start a new proof. This loop supplements full coverage.

A test can be timing-sensitive when the entry file or a helper it imports from
`tests/` uses child processes or workers, sockets, HTTP or `app/server.mjs`,
timers or wall-clock reads, a browser, or PowerShell; `RISK_PATTERNS` in
`scripts/ci/stability-plan.mjs` holds the exact list. Other entry files are plain
logic tests: they land on normal full CI without the loop. Files in the Windows
slice always count as timing-sensitive. When a plain-looking test depends on
timing through application code, dispatch the loop for it manually.

The **Stability** workflow selects directly added/modified timing-sensitive
top-level `tests/*.test.mjs` files against the PR merge base and tests the CI
merge checkout; its summary lists the plain files it left to ordinary CI.
Helper-only changes require manual file selection. Linux always runs; files in
`.github/windows-slice/run.mjs` also run on Windows with that lane's environment
and ownership setup. Each repetition uses the existing adaptive runner and
per-file dataset/execution policy in a fresh process, with one worker and no
retry. Up to ten hosted jobs per OS divide the repetitions (at most twenty jobs).
Inputs/caches are prepared once per job, as in the ordinary suite.

PRs share a budget of 200 file/OS attempts: each pair gets up to
`floor(200 / pairs)` repetitions, capped at 50. Reduced receipts are explicitly
marked and **do not satisfy the 50-pass landing rule**; dispatch smaller lists for
the complete proof. More than 200 pairs is refused. Loop tooling changes also run
`tests/test-selection.test.mjs` five times as a canary. Summaries show passes/N,
missing attempts, median/p90 durations and failed repetition numbers; the small
`stability-receipt` JSON artifact records every duration and redacted error metadata.
Original sanitized errors remain in shard logs. Missing or failed attempts fail
the run; sibling shards finish to preserve evidence.

Each repetition must execute at least one case, with every executed case passing
and no todos. Receipts retain executed, passed, failed, cancelled, skipped and todo
case counts. Partial skips are visible; an empty or all-skipped file fails even
if another OS passes. Dispatch Windows-only files on Windows to obtain their
proof. Detector/differential and other dedicated lanes are explicitly refused
(`loop not supported for this lane`) until their CI environments are supported.
Discovery shares the suite's entry filename rule; an entry the loop cannot
represent safely fails planning with its filename instead of disappearing.

To prove an existing file on a branch, choose **Actions → Stability → Run workflow**,
select the branch, supply comma/whitespace-separated entry paths, repetitions
`50`, and `linux`, `windows` or `both`. Equivalently:

```sh
gh workflow run stability.yml --ref your-branch -f files=tests/example.test.mjs -f repetitions=50 -f os=both
```

Dispatch accepts 1–50 repetitions and at most 200 total attempts, refusing larger
requests rather than silently reducing them. Use the exact tested SHA's complete
receipt; a reduced/manual sample or canary result is only a workflow smoke proof.

Create a top-level `tests/<name>.test.mjs`. It is automatically selected by full,
with shared execution and the lane's default dataset, on Linux CI. No registry
edit or classification approval is required. The coverage gate discovers the
same files and still requires every case to pass somewhere. Keep fixtures and
helpers free of the `.test.mjs` suffix unless they are independently runnable.

For a reviewed exception, put an optional comment on the first line of the test
(after a shebang, if present):

```js
// @test quick solo dataset=open-f2p
```

The suite tokens are `quick`, `full`, `differential`, and `engine-differential`.
Quick also runs in full; the differential suites are excluded from quick/full.
`solo` runs a file first and alone; `shared` is the default. `dataset=open-f2p`
sets the public dataset and removes the same pack, asset, authentication and
profile overrides as before; `dataset=default` inherits the lane environment.
Omitted fields retain defaults or existing compatibility exceptions. Duplicate
or unknown options are errors. Classification reads comments without importing
test modules. Later comments and strings have no effect.

Keep browser, performance, golden/reference comparison, large-data and
server/worker tests full-only unless their fixtures justify quick feedback.
Split `<name>.private.test.mjs` files inherit their counterpart's suite, as
before; dataset and solo settings belong to each entrypoint independently.
Windows CI retains its reviewed slice in `.github/windows-slice/run.mjs`.

`scripts/test-classification.mjs` owns the rules. Seven grouped compatibility
rows in `scripts/test-selection-exceptions.mjs` preserve pre-migration policies
without adding headers to hundreds of files. New tests never need entries
there; use file metadata for exceptions. Renaming or removing a file cannot
leave a missing-registration gate. The public export and private assemblies use
the same classifier; private selector copies are no longer mirrored or overlaid
when core supplies the automatic classifier. Historical pinned releases retain
their old selector support.

The migration comparison is reproducible against the exact pre-change commit:

```sh
node scripts/ci/compare-test-classification.mjs cde6e485
```

It compares suite membership, solo/shared, environment values and removals,
lanes, fixed-port exceptions, concurrency, CI graph and runner commands for
every existing entrypoint, and checks classification stays below one second.

Inspect storage defaults before running a test that writes files. Use isolated
synthetic saves and temporary directories; never point tests at a personal save.
Both suite commands check test sources for hard-coded ports in the 8000–9999
range during discovery, including full-only files during a quick run. Use
`port: 0` and read the bound address. The check covers literal options, listen
calls and simple constant bindings. The two explicitly reviewed front-door
fixtures in `scripts/test-classification.mjs` are exceptions because their lane
validation requires ports in 8900–8999.

## Focused checks and renderer contracts

For a named test file, inspect `testRunPolicy(name)` in `scripts/test-selection.mjs` and apply its complete environment, including cleared inherited pack variables. Many files use `RS3_DATASET=open-f2p`; a bare `node --test` can pass against a different rule catalogue. The suite CLI accepts suites and `--list`, not a file-selection flag. Use the adaptive runner API or a focused invocation with the matching policy when the task limits checks to named files.

Before pushing, fetch `origin/main` and run targeted tests for the changed
behavior, respecting any task-specific test limits. When adding a browser module
or static route, include `tests/server.test.mjs` and
`tests/browser-module-graph.test.mjs`. Targeted local checks still require the
complete CI gate.

On the shared PC, acquire the shared `heavy.lock` directory atomically with an
`owner.txt` before multi-file tests. Keep heavy steps sequential at BelowNormal
priority, pass `--test-concurrency=1`, and release the lock within ten minutes.
Use the complete `testRunPolicy` environment described above for focused checks.

## Linux CI shards

CI runs the complete Linux suite in six deterministic, time-balanced shards.
`npm test -- --shard=1/6 --list` inspects a partition. Each shard computes and
audits the complete partition before execution, rejecting omissions and duplicate
assignments. Timings supply weights, never inventory: every discovered full-suite
file remains assigned exactly once, including files absent from the timing table.
There is no preceding test stage or selective ordering.

A short `inputs` job populates pack, Wiki and frozen-checkout caches once before
fan-out. Shards restore the same keys, retain 15-minute timeouts, and stop on the
first failing file. Matrix fail-fast cancels sibling shards. Each shard retains
its own ledger and native coverage artifact. The coverage job requires successful
input preparation, all shards, Windows and differential jobs; it validates each
report against its exact assignment before applying the existing
every-case-passes-somewhere rule. Cancelled, missing or incomplete shards cannot
make coverage green. The Windows slice is unchanged.

Timings in `scripts/ci/test-timings.json` use complete Linux measurements from
public main Tests run `47865417515` (`f29ab0e6`, 2026-12-07) and PR #447 Tests
run `47915791190` (head `08989690`, measured PR merge commit `929b8624`, same
day), covering all 906 full-suite test files including the Phase 2–4 cold-solver
and hot-stage parity suites. Regenerate with
`node scripts/ci/update-test-timings.mjs <ledger.jsonl> [...]`. The slowest
passing measurement in this recent, same-environment window supplies each
weight; the median supplies new files. Do not retain inflated maxima from older
execution environments. Download with
`gh run download <run-id> -p 'test-ledger-shard-*'` and pass all shard JSONL
files. Regenerate after large runtime/test changes, a material change to the
longest files, or shard imbalance/timeout pressure; verify all shard jobs
succeeded and all selected files have passing completed receipts. Compare the
resulting PR's shard job times with the source runs before landing. After
changing a file to solo, include a recent exclusive measurement until the next
complete run under that policy replaces the calibration window. The generator
accepts solo receipts or a one-file shard for solo weights, rejects shared
contention samples, and refuses a solo file whose only passing samples were
shared.

The planner models the runner's serial solo prefix, then assigns shared files
longest first to the earliest available of six workers. The longest shared file
starts first in its shared phase; its shard may also contain solo work, whose
cost is included. Six is the admission cap, not guaranteed concurrency: memory
pressure, ramp-up, runner contention and job setup can add time. Duration weights
also depend on neighbours: `game-plugin-items` took 134 seconds in a one-file
main shard, then 388 seconds shared in the first PR layout, slowing other files
too. Its existing run-policy exception now marks it solo (still in quick/full),
so nothing else is admitted beside it. Its 134-second weight is charged in full
to the solo prefix. Other files retain their observed shared contention costs.

The former `max(longest, shared total / 6)` approximation also missed worker
tails: fresh weights gave 502 seconds versus 550 observed on main shard 4.
Tracking worker finish times fixes that scheduling error, but replaying the same
run is not validation of a different partition. The first PR plan predicted
382 seconds per shard and actually took 323/430/673/568 seconds, worse than
main's 155/482/578/573 seconds. A blanket scaling factor cannot explain the
file-specific contention. After Phases 2–4 added heavy solo cold-solver parity
suites, four shards exceeded the 1.5× slow-runner headroom budget (~730 s
estimated per shard); expanding to six shards with updated weights brings every
shard to ~487 seconds estimated (790 s at 1.5× plus a 60-second setup allowance,
under the 14-minute gate) while keeping the 15-minute job timeout unchanged.
Static test selection is deferred to a separate follow-up
based on runtime traces of files each test actually loads and reads.

Published pack profiles control which data overlays CI sees. Source overlays do
not update already published packs.

When an extracted screen function adds `c.*` fields, update `app/web/screen-context.mjs` and every `screenFunctionSource` VM context that uses it, including `scripts/compare-cache-access.mjs`. Include `tests/cache-comparison.test.mjs` in the authorized focused checks; adjacent web tests alone can miss undeclared VM globals.

Release/practice and post-merge lanes share `scripts/private-companion/retry-policy.mjs`: one fresh isolated retry is enabled by default. Preserve that policy in execution identities and receipts. An initial failure followed by a passing isolated retry is prominently FLAKY, not an unqualified clean first pass.
