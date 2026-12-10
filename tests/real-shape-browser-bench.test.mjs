import test from 'node:test';
import assert from 'node:assert/strict';
import { DISCLAIMER, FIXTURES, SCENARIOS, SCENARIO_ROWS, breakConfirmed, clickSample, formatMarkdown, ipcWorkerState, liveCalculators, parseCli,
  previewRequestOutcome, realShapeEvidence, retirementsBetween, summarizeSamples } from '../scripts/perf/real-shape-browser-bench.mjs';
import { evaluateGoal } from '../scripts/perf/bench-verdict.mjs';
// Namespace import: helpers added in review round 3 are looked up per test.
import * as bench from '../scripts/perf/real-shape-browser-bench.mjs';

// Calculator 1 starts, is ready at 15, idle-retires and exits; after the
// break, calculator 2 starts at 100 and is ready at 104; calculator 3 starts
// at 120 and is still loading until 130.
const events = [
  { at: 10, event: 'start', worker: 1 }, { at: 15, event: 'ready', worker: 1 },
  { at: 50, event: 'retirement', worker: 1, initiator: 'idle', reason: 'pool-idle' }, { at: 55, event: 'exit', worker: 1 },
  { at: 100, event: 'start', worker: 2 }, { at: 104, event: 'ready', worker: 2 }, { at: 120, event: 'start', worker: 3 }, { at: 130, event: 'ready', worker: 3 },
];
const ok = (ms, extra = {}) => ({ ms, ackMs: 10, attempt: 1, ok: true, cacheState: 'computed', workerState: 'ready', ...extra });
const fail = failure => ({ ms: null, ackMs: null, attempt: 1, ok: false, failure, cacheState: 'unknown', workerState: 'unknown' });

test('CLI defaults to every scenario on both fixtures, with the idle deadline from the environment', () => {
  const opts = parseCli([], { RS3_WORKER_IDLE_MS: '7000' });
  assert.deepEqual([opts.runs, opts.idleMs, opts.latencyMs, opts.cpuThrottle, opts.predictionPrewarm], [3, 7000, 75, 4, true]);
  assert.deepEqual(opts.scenarios, [...SCENARIOS]);
  assert.deepEqual(opts.fixtures, [...FIXTURES]);
  assert.equal(parseCli(['--idle-ms', '2500'], {}).idleMs, 2500);
  assert.equal(parseCli(['--no-prediction-prewarm'], {}).predictionPrewarm, false);
  assert.throws(() => parseCli(['--scenarios', 'cold,live'], {}), /subset/);
  assert.throws(() => parseCli(['--runs', '0'], {}), /positive/);
  assert.throws(() => parseCli(['--allow-writes'], {}), /Unknown argument/);
  assert.equal(parseCli(['--label', '../x y'], {}).label, '..xy');
});

test('calculator state comes from per-calculator IPC start, ready and exit events', () => {
  assert.equal(liveCalculators(events, 20), 1);
  assert.equal(liveCalculators(events, 60), 0);
  assert.equal(liveCalculators(events), 2);
  assert.equal(ipcWorkerState(events, 5, 15), 'cold-start');
  assert.equal(ipcWorkerState(events, 20, 40), 'ready');
  assert.equal(ipcWorkerState(events, 60, 90), 'retired', 'all exited and none started');
  assert.equal(ipcWorkerState(events, 110, 115, 60), 'woken', 'ready after the confirmed break, before the click');
  assert.equal(ipcWorkerState(events, 110, 115), 'ready');
  assert.equal(ipcWorkerState(events, 121, 125), 'ready', 'calculator 2 is ready even though 3 is loading');
  assert.equal(ipcWorkerState([], 0, 10), 'unknown');
  assert.deepEqual(retirementsBetween(events, 0, 200), { 'pool-idle': 1 });
  assert.deepEqual(retirementsBetween(events, 60, 200), {});
});

test('a spawned calculator is not ready until it reports ready', () => {
  const loading = [{ at: 10, event: 'start', worker: 1 }, { at: 40, event: 'ready', worker: 1 }];
  assert.equal(ipcWorkerState(loading, 20, 30), 'unknown', 'spawned before the step, still loading after it');
  assert.equal(ipcWorkerState(loading, 20, 50), 'cold-start', 'the step waited for it to become ready');
  assert.equal(ipcWorkerState(loading, 45, 50), 'ready');
  // Only a ready event of the same calculator counts.
  const other = [{ at: 10, event: 'start', worker: 1 }, { at: 12, event: 'start', worker: 2 }, { at: 14, event: 'ready', worker: 2 }, { at: 16, event: 'exit', worker: 2 }];
  assert.equal(ipcWorkerState(other, 20, 30), 'unknown');
});

test('a break is confirmed only by an idle retirement with nothing left running', () => {
  assert.equal(breakConfirmed(events, 0, 60), true);
  assert.equal(breakConfirmed(events, 0, 52), false, 'retired but not exited yet');
  const failure = [{ at: 10, event: 'start', worker: 1 }, { at: 50, event: 'failure', worker: 1, initiator: 'lane', reason: 'calculator-exit' }, { at: 55, event: 'exit', worker: 1 }];
  assert.equal(breakConfirmed(failure, 0, 60), false, 'a crash is not a break');
  const restart = [{ at: 10, event: 'start', worker: 1 }, { at: 50, event: 'retirement', worker: 1, initiator: 'explicit-restart', reason: 'restart' }, { at: 55, event: 'exit', worker: 1 }];
  assert.equal(breakConfirmed(restart, 0, 60), false, 'a restart is not a break');
  const sleep = [{ at: 10, event: 'start', worker: 1 }, { at: 50, event: 'retirement', worker: 1, initiator: 'lane', reason: 'idle-sleep' }, { at: 55, event: 'exit', worker: 1 }];
  assert.equal(breakConfirmed(sleep, 0, 60), true);
});

test('Preview cancellation needs the same request to close unfinished after the cancel', () => {
  const requests = [
    { at: 5, event: 'predict-in-flight', request: 1, chunkId: '99' },
    { at: 10, event: 'predict-in-flight', request: 2, chunkId: '42' },
    { at: 30, event: 'predict-end', request: 1, chunkId: '99', finished: false, status: 200 },
    { at: 40, event: 'predict-end', request: 2, chunkId: '42', finished: false, status: 200 },
  ];
  assert.deepEqual(previewRequestOutcome(requests, { chunkId: '42', since: 8, cancelAt: 20 }), { request: 2, inFlightAt: 10, endedAt: 40, status: 200, outcome: 'cancelled' });
  assert.equal(previewRequestOutcome(requests, { chunkId: '42', since: 8, cancelAt: 50 }).outcome, 'closed-before-cancel');
  assert.equal(previewRequestOutcome(requests, { chunkId: '7', since: 0 }).outcome, 'not-sent');
  assert.equal(previewRequestOutcome(requests.slice(0, 2), { chunkId: '42', since: 8, cancelAt: 20 }).outcome, 'in-flight');
  const finished = [{ at: 10, event: 'predict-in-flight', request: 3, chunkId: '42' }, { at: 15, event: 'predict-end', request: 3, chunkId: '42', finished: true, status: 200 }];
  assert.equal(previewRequestOutcome(finished, { chunkId: '42', since: 8, cancelAt: 20 }).outcome, 'finished-before-cancel', 'a cached Preview that already finished proves nothing');
  assert.equal(previewRequestOutcome(finished, { chunkId: '42', since: 8, cancelAt: 12 }).outcome, 'completed');
});

test('the held Preview is tracked from the chunk open, because opening a chunk starts its prediction', () => {
  // Chunk planning sends /api/predict when the chunk opens; the Preview tab
  // click at 20 reuses that request. Tracking from the click would miss it.
  const opened = 8, tabClick = 20, reload = 30;
  const requests = [
    { at: 12, event: 'predict-in-flight', request: 5, chunkId: '42' },
    { at: 34, event: 'predict-end', request: 5, chunkId: '42', finished: false, status: 200 },
  ];
  assert.equal(previewRequestOutcome(requests, { chunkId: '42', since: tabClick }).outcome, 'not-sent');
  assert.equal(previewRequestOutcome(requests.slice(0, 1), { chunkId: '42', since: opened }).outcome, 'in-flight');
  assert.equal(previewRequestOutcome(requests, { chunkId: '42', since: opened, cancelAt: reload }).outcome, 'cancelled');
});

test('a click sample is ok only when settled, and keeps its states and server timing', () => {
  const settled = { outcome: 'settled', clickToPaintMs: 420, ackMs: 18, source: 'server', route: '/api/chunk-planning', chunkId: '42', revisionOk: true, states: ['loading@18', 'settled@420'],
    applied: { seq: 3, at: 400, chunkId: '42', memberId: 'm1', stateRevision: 7, status: 200, cache: 'computed' },
    serverTiming: [{ route: '/api/chunk-planning', chunkId: '42', status: 200, totalMs: 380, desc: 'computed', extra: 'dropped' }], worker: { coldStart: false, restartsDelta: 0, lastStatus: 'ready' } };
  const sample = clickSample(settled, { lifecycle: events, from: 20, to: 40 });
  assert.deepEqual([sample.ok, sample.ms, sample.ackMs, sample.cacheState, sample.workerState], [true, 420, 18, 'computed', 'ready']);
  assert.deepEqual(sample.serverTiming, [{ route: '/api/chunk-planning', status: 200, totalMs: 380, desc: 'computed' }]);
  const timedOut = clickSample({ outcome: 'timeout', timeout: 'settled', clickToPaintMs: null, ackMs: 20, serverTiming: [] }, { lifecycle: events, from: 20, to: 40 });
  assert.deepEqual([timedOut.ok, timedOut.ms, timedOut.failure, timedOut.cacheState], [false, null, 'settled', 'unknown']);
  const stale = clickSample({ outcome: 'stale-revision', failed: 'stale-revision', clickToPaintMs: null, serverTiming: [{ desc: 'cache' }] }, { lifecycle: [], from: 0, to: 1 });
  assert.equal(stale.failure, 'stale-revision');
  // With no IPC evidence the SSE summary is the fallback.
  assert.equal(stale.workerState, 'unknown');
  assert.deepEqual([clickSample(null).ok, clickSample(null).failure], [false, 'step-error']);
});

test('summaries count failures as misses rather than dropping them', () => {
  assert.deepEqual(summarizeSamples([ok(100), ok(200), ok(300)]), { n: 3, failures: 0, p50: 200, p90: 300, ackP50: 10 });
  const withFailure = summarizeSamples([ok(100), ok(200), fail('timeout')]);
  assert.equal(withFailure.p90, 'failed');
  assert.equal(withFailure.failures, 1);
});

test('receipt evidence covers every scenario per fixture, and a skipped fixture blocks the goal', () => {
  const fast = [ok(100), ok(120), ok(140)];
  const full = Object.fromEntries(FIXTURES.map(fixture => [fixture, {
    cold: { chunkTasks: fast, preview: fast }, warm: { chunkTasks: fast, preview: fast }, 'idle-wake': { chunkTasks: fast, preview: fast },
    supersession: { chunkTasks: fast }, 'tab-switch': { chunkTasks: fast }, 'break-reload': { load: fast },
  }]));
  const evidence = realShapeEvidence(full);
  assert.equal(evidence.scope, 'synthetic-local');
  assert.equal(evidence.scenarios.length, FIXTURES.length * SCENARIO_ROWS.length);
  assert.equal(evidence.scenarios.length, 18);
  assert.ok(evidence.scenarios.some(scenario => scenario.id === 'load:break-reload:progressed'));
  const met = evaluateGoal(evidence);
  assert.equal(met.verdict, 'meets-goal');
  assert.equal(met.provesLiveGoal, false);
  const controlOnly = { ...full, progressed: Object.fromEntries(SCENARIOS.map(scenario => [scenario, { skipped: 'fixture not selected' }])) };
  const verdict = evaluateGoal(realShapeEvidence(controlOnly));
  assert.equal(verdict.verdict, 'incomplete');
  assert.ok(verdict.reasons.includes('only the zero-level control was measured; a progressed fixture is required'));
  const slowIdle = { ...full, progressed: { ...full.progressed, 'idle-wake': { chunkTasks: [ok(100), ok(120), fail('no-idle-retirement')], preview: fast } } };
  assert.equal(evaluateGoal(realShapeEvidence(slowIdle)).verdict, 'misses-goal');
});

test('the synthetic reproduction: only fast supersession samples cannot meet the goal', () => {
  const fast = [ok(100), ok(120), ok(140)];
  const evidence = realShapeEvidence({ progressed: { supersession: { chunkTasks: fast } } }, { runs: 3 });
  assert.equal(evidence.scenarios.length, 18, 'the full matrix, not only what ran');
  const coldTasks = evidence.scenarios.find(scenario => scenario.id === 'chunkTasks:cold:progressed');
  assert.equal(coldTasks.samples.length, 3);
  assert.ok(coldTasks.samples.every(sample => sample.missing === true && sample.failure === 'scenario not run'));
  const verdict = evaluateGoal(evidence, { minSamples: 3 });
  assert.equal(verdict.verdict, 'incomplete');
  assert.ok(verdict.reasons.includes('chunkTasks:cold:progressed: 3 attempt(s) missing (scenario not run)'));
  assert.ok(verdict.reasons.includes('load:break-reload:zero-level: 3 attempt(s) missing (scenario not run)'));
  // A scenario short of its run count is padded too.
  const short = realShapeEvidence({ progressed: { supersession: { chunkTasks: fast.slice(0, 1) } } }, { runs: 3 });
  const row = evaluateGoal(short).rows.find(entry => entry.id === 'chunkTasks:supersession:progressed');
  assert.deepEqual([row.n, row.measured, row.missing], [3, 1, 2]);
  // A skipped scenario keeps its reason on every padded attempt.
  const skipped = realShapeEvidence({ progressed: { warm: { skipped: 'scenario not selected' } } }, { runs: 2 }).scenarios.find(scenario => scenario.id === 'preview:warm:progressed');
  assert.deepEqual([skipped.skipped, skipped.samples.length, skipped.samples[0].failure], ['scenario not selected', 2, 'skipped: scenario not selected']);
});

test('the markdown receipt carries the disclaimer, the verdict and the break-reload network shape', () => {
  const results = { progressed: { cold: { chunkTasks: [ok(4200)], preview: [ok(900)] }, 'break-reload': { load: [ok(9000)], loads: [{ tasksShownMs: 9000, http304: 240, jsWaterfallDepth: 6, fromDiskCache: 4 }] }, warm: { skipped: 'scenario not selected' } } };
  results.progressed.supersession = { chunkTasks: [{ ...ok(300), preview: { outcome: 'cancelled' } }, { ...fail('preview-not-cancelled (completed)'), preview: { outcome: 'completed' } }] };
  const receipt = { label: 'before', capturedAt: '2026-12-09T00:00:00.000Z', emulation: { latencyMs: 75, cpuThrottle: 4 }, idleMs: 5000, results,
    source: { commit: 'c11b3e58'.padEnd(40, '0'), dirty: true, sourceSha256: 'ab'.repeat(32), paths: ['app', 'scripts/perf'], files: 3, untracked: [] },
    appSource: { commit: 'c11b3e58'.padEnd(40, '0'), dirty: false, sourceSha256: 'cd'.repeat(32), paths: ['app'], files: 2 }, retirementObserver: 'lifecycle',
    verdict: evaluateGoal(realShapeEvidence(results)) };
  const markdown = formatMarkdown(receipt);
  assert.match(markdown, new RegExp(DISCLAIMER.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  assert.match(markdown, /misses-goal/);
  assert.match(markdown, /\| progressed \| cold \| Chunk Tasks click → rows settled \| 1 \| 0 \| 4200 \| 4200 \| 10 \|/);
  assert.match(markdown, /\| progressed \| warm \| .* skipped: scenario not selected/);
  assert.match(markdown, /\| progressed \| #1 \| 9000 \| 240 \| 6 \| 4 \|/);
  assert.match(markdown, /Measured source: commit `c11b3e580000` with local changes, app \+ scripts\/perf SHA-256 `abababababababab` \(3 files\)/);
  assert.match(markdown, /App code: unchanged from commit `c11b3e580000`, SHA-256 `cdcdcdcdcdcdcdcd` \(2 files\)\. Retirements reported by the lifecycle observer\./);
  assert.match(markdown, /\| progressed \| supersession \| cancelled ×1, completed ×1 \|/);
  assert.match(markdown, /\| zero-level \| cold \| .* not run \|/);
  assert.match(formatMarkdown({ ...receipt, source: { error: 'git unavailable' } }), /Measured source: unknown \(git unavailable\)/);
});

// ------------------------------------------------------------ review round 3

test('tab-switch counts only a Preview the server shows running across the real click', () => {
  // Reviewer scenario: `from` was taken before the CDP calls (90); the Preview
  // finished at 100; the page clicked Chunk Tasks at 120. The old check
  // compared the end with `from`, so this counted as 'completed'.
  const finishedBeforeClick = [{ at: 50, event: 'predict-in-flight', request: 1, chunkId: '7' }, { at: 100, event: 'predict-end', request: 1, chunkId: '7', finished: true, status: 200 }];
  const before = bench.previewSpansClick(finishedBeforeClick, { chunkId: '7', since: 40, clickAt: 120, uncertainty: 3 });
  assert.equal(before.ok, false);
  assert.equal(before.reason, 'finished-before-cancel');
  // The same request finishing after the click, outside the clock uncertainty, qualifies.
  const spanning = [finishedBeforeClick[0], { ...finishedBeforeClick[1], at: 400 }];
  assert.deepEqual([bench.previewSpansClick(spanning, { chunkId: '7', since: 40, clickAt: 120, uncertainty: 3 }).ok], [true]);
  // Inside the uncertainty it cannot be told apart from the click.
  assert.equal(bench.previewSpansClick([finishedBeforeClick[0], { ...finishedBeforeClick[1], at: 122 }], { chunkId: '7', since: 40, clickAt: 120, uncertainty: 3 }).reason, 'ended-before-click');
  assert.equal(bench.previewSpansClick([{ ...finishedBeforeClick[0], at: 119 }, { ...finishedBeforeClick[1], at: 400 }], { chunkId: '7', since: 40, clickAt: 120, uncertainty: 3 }).reason, 'started-after-click');
  // A cancelled Preview is supersession's outcome, not tab-switch's; one that never ended is not proven either.
  const cancelled = [finishedBeforeClick[0], { ...finishedBeforeClick[1], at: 400, finished: false }];
  assert.equal(bench.previewSpansClick(cancelled, { chunkId: '7', since: 40, clickAt: 120, uncertainty: 3 }).reason, 'cancelled');
  assert.equal(bench.previewSpansClick(finishedBeforeClick.slice(0, 1), { chunkId: '7', since: 40, clickAt: 120, uncertainty: 3 }).reason, 'in-flight');
  // Without a calibrated click time nothing qualifies.
  assert.equal(bench.previewSpansClick(spanning, { chunkId: '7', since: 40, clickAt: null, uncertainty: 3 }).reason, 'click-time-unknown');
});

test('clock offsets come from one round trip, with half the round trip as uncertainty', () => {
  assert.deepEqual(bench.clockOffset({ before: 1000, remote: 5010, after: 1020 }), { offset: 4000, uncertainty: 10 });
  assert.equal(bench.clockOffset({ before: 1000, remote: null, after: 1020 }), null);
  assert.deepEqual(bench.bestOffset([{ offset: 1, uncertainty: 9 }, null, { offset: 2, uncertainty: 1 }]), { offset: 2, uncertainty: 1 });
});

test('contention scenarios never reuse a chunk once the unopened ones run out', () => {
  // Reviewer scenario: fresh() wrapped around, so a later run could hold a cached Preview.
  const fresh = bench.freshChunks(['1', '2']);
  assert.deepEqual([fresh(), fresh(), fresh(), fresh()], ['1', '2', null, null]);
});

test('a repeated fixture or scenario is refused instead of erasing the first pass', () => {
  // Reviewer scenario: --fixtures progressed,progressed,zero-level reset the first pass's results.
  assert.throws(() => parseCli(['--fixtures', 'progressed,progressed,zero-level'], {}), /progressed more than once/);
  assert.throws(() => parseCli(['--scenarios', 'cold,warm,cold'], {}), /cold more than once/);
  assert.deepEqual(parseCli(['--fixtures', 'zero-level,progressed'], {}).fixtures, ['zero-level', 'progressed']);
});

test('a calculator spawned in the step without a ready event is not a cold start', () => {
  // Reviewer scenario: a spawn with no ready event was counted as cold-start.
  const spawnOnly = [{ at: 10, event: 'start', worker: 1 }];
  assert.equal(ipcWorkerState(spawnOnly, 5, 50), 'unknown');
  const readyLater = [...spawnOnly, { at: 60, event: 'ready', worker: 1 }];
  assert.equal(ipcWorkerState(readyLater, 5, 50), 'unknown', 'ready only after the step ended');
  assert.equal(ipcWorkerState(readyLater, 5, 70), 'cold-start');
  // Two spawns, only one ready: still unknown.
  assert.equal(ipcWorkerState([...readyLater, { at: 20, event: 'start', worker: 2 }], 5, 70), 'unknown');
});

test('a break needs every exited calculator to have idle-retired', () => {
  // Reviewer scenario: one calculator idles out, the last one crashes.
  const mixed = [
    { at: 10, event: 'start', worker: 1 }, { at: 11, event: 'ready', worker: 1 }, { at: 12, event: 'start', worker: 2 }, { at: 13, event: 'ready', worker: 2 },
    { at: 50, event: 'retirement', worker: 1, initiator: 'idle', reason: 'pool-idle' }, { at: 51, event: 'exit', worker: 1 },
    { at: 60, event: 'failure', worker: 2, initiator: 'crash', reason: 'worker-error' }, { at: 61, event: 'exit', worker: 2 },
  ];
  assert.equal(breakConfirmed(mixed, 0, 70), false);
  // An exit with no cause at all is not a break either.
  assert.equal(breakConfirmed([...mixed.slice(0, 6), { at: 61, event: 'exit', worker: 2 }], 0, 70), false);
  // Both idle-retired: a break.
  const both = [...mixed.slice(0, 6), { at: 60, event: 'retirement', worker: 2, initiator: 'idle', reason: 'idle-sleep' }, { at: 61, event: 'exit', worker: 2 }];
  assert.equal(breakConfirmed(both, 0, 70), true);
  // An idle retirement before the break window does not explain an exit inside it.
  assert.equal(breakConfirmed(both, 60.5, 70), false);
});

test('break-reload task-result cache comes from the task list replies, not asset caching', () => {
  // Reviewer scenario: any 304 or disk-cache asset labelled the sample 'warm' although the tasks were computed.
  const computed = [{ route: '/api/tasks', status: 200, desc: 'computed' }, { route: '/api/state', status: 200, desc: 'cache' }];
  assert.equal(bench.loadTaskCacheState(computed), 'computed');
  assert.equal(bench.loadTaskCacheState([{ route: '/api/tasks', status: 200, desc: 'cache' }]), 'server-cache');
  assert.equal(bench.loadTaskCacheState([{ route: '/api/tasks', status: 200, desc: 'cache' }, { route: '/api/tasks', status: 200, desc: 'computed' }]), 'unknown', 'mixed labels');
  assert.equal(bench.loadTaskCacheState([]), 'unknown');
  assert.equal(bench.loadTaskCacheState([{ route: '/api/tasks', status: 409, desc: 'computed' }]), 'unknown');
});

test('the markdown says when a source hash left untracked files out', () => {
  const base = { label: 'x', capturedAt: '2026-12-10T00:00:00.000Z', emulation: { latencyMs: 75, cpuThrottle: 4 }, idleMs: 5000, results: {}, verdict: evaluateGoal(realShapeEvidence({})) };
  const old = { commit: 'c11b3e58'.padEnd(40, '0'), dirty: true, sourceSha256: 'ab'.repeat(32), paths: ['app', 'scripts/perf'], files: 3 };
  assert.match(formatMarkdown({ ...base, source: old }), /\(3 files; tracked files only, untracked files were not hashed\)/);
  assert.match(formatMarkdown({ ...base, source: { ...old, files: 5, untracked: ['scripts/perf/a.mjs', 'scripts/perf/b.mjs'] } }), /\(5 files, 2 untracked\)/);
  assert.match(formatMarkdown({ ...base, source: { ...old, untracked: [] } }), /\(3 files\)\./);
});

// ------------------------------------------------------------ final review (round 3 of 3)

test('a failed Preview spanning the click does not qualify tab-switch', () => {
  const failed = [{ at: 50, event: 'predict-in-flight', request: 1, chunkId: '7' }, { at: 400, event: 'predict-end', request: 1, chunkId: '7', finished: true, status: 504 }];
  const result = bench.previewSpansClick(failed, { chunkId: '7', since: 40, clickAt: 120, uncertainty: 3 });
  assert.deepEqual([result.ok, result.reason], [false, 'preview-failed']);
  assert.equal(bench.previewSpansClick([failed[0], { ...failed[1], status: 200 }], { chunkId: '7', since: 40, clickAt: 120, uncertainty: 3 }).ok, true);
});

test('a spawn IPC saw without readiness stays unknown even when SSE reports a start', () => {
  const step = { outcome: 'settled', clickToPaintMs: 120, ackMs: 20, serverTiming: [], worker: { coldStart: true, restartsDelta: 0, lastStatus: 'starting' } };
  const spawnOnly = [{ at: 25, event: 'start', worker: 9 }];
  assert.equal(clickSample(step, { lifecycle: spawnOnly, from: 20, to: 40 }).workerState, 'unknown');
  // Even if SSE ended 'ready', IPC's unproven spawn wins.
  assert.equal(clickSample({ ...step, worker: { ...step.worker, lastStatus: 'ready' } }, { lifecycle: spawnOnly, from: 20, to: 40 }).workerState, 'unknown');
  // With readiness in IPC it is a cold start.
  assert.equal(clickSample(step, { lifecycle: [...spawnOnly, { at: 30, event: 'ready', worker: 9 }], from: 20, to: 40 }).workerState, 'cold-start');
});
