import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openLiveTimings as openCollector, lifecycleCause, lifecycleCauses, noteTiming } from '../app/live-timings.mjs';
import { createTaskScheduler } from '../app/tasks/scheduler.mjs';
import { createCalculatorPool } from '../app/tasks/calculator-pool.mjs';
import { createSessionResidency } from '../app/tasks/session-residency.mjs';
import { manualClock } from './helpers/deep-profile-controls.mjs';
import { createManualClock } from './helpers/manual-clock.mjs';

const fixedNow = 1800000000000;
const openLiveTimings = (dir, options = {}) => openCollector(dir, { now: () => fixedNow, ...options });
async function temporary(t) { const dir = await mkdtemp(path.join(tmpdir(), 'lifecycle-telemetry-')); t.after(() => rm(dir, { recursive: true, force: true })); return dir; }
const row = (timings, action) => timings.summary().windows['24h'].find(r => r.action === action);

test('lifecycle observations map to a closed cause set', () => {
  const cases = [
    [{ event: 'retirement', initiator: 'idle', reason: 'idle-sleep' }, 'idle-sleep'],
    [{ event: 'retirement', initiator: 'idle', reason: 'pool-idle' }, 'idle-sleep'],
    [{ event: 'retirement', initiator: 'capacity-eviction', reason: 'interactive-capacity' }, 'capacity-eviction'],
    [{ event: 'retirement', initiator: 'memory-ceiling', reason: 'pool-memory-budget' }, 'memory-ceiling'],
    [{ event: 'retirement', initiator: 'deadline', reason: 'cancelled-grace' }, 'cancelled-grace'],
    [{ event: 'retirement', initiator: 'deadline', reason: 'resident-cancelled-grace' }, 'resident-cancelled-grace'],
    [{ event: 'retirement', initiator: 'profile-retirement', reason: 'profile-retired' }, 'profile-retirement'],
    [{ event: 'retirement', initiator: 'superseded', reason: 'obsolete-generation' }, 'superseded-generation'],
    [{ event: 'retirement', initiator: 'maintenance', reason: 'anything' }, 'maintenance'],
    [{ event: 'retirement', initiator: 'shutdown', reason: 'scheduler-close' }, 'shutdown'],
    [{ event: 'failure', initiator: 'memory-ceiling', reason: 'worker-error' }, 'failure'],
    [{ event: 'restart', initiator: 'explicit-restart', reason: 'restart-unhealthy' }, 'restart'],
    [{ event: 'retirement', initiator: 'SECRET', reason: 'SECRET' }, 'other'],
    [undefined, 'unknown'],
  ];
  for (const [observation, cause] of cases) {
    assert.equal(lifecycleCause(observation), cause, JSON.stringify(observation));
    assert.ok(lifecycleCauses.includes(cause));
  }
});

test('only server-known supersession counts as superseded; other 409s stay failures', async t => {
  const dir = await temporary(t), timings = await openLiveTimings(dir);
  const finish = (url, statusCode, { writableFinished = true, superseded = false } = {}) => {
    const response = new EventEmitter(); response.statusCode = statusCode; response.writableFinished = writableFinished;
    return timings.request({ url }, response, async () => {
      if (superseded) noteTiming({ superseded: true });
      if (writableFinished) response.emit('finish'); response.emit('close');
    });
  };
  // A real cancellation: a newer save replaced the calculation.
  await finish('/api/predict?chunkId=1', 409, { superseded: true });
  // A viewer's retained-result miss (TASK_RESULTS_UNAVAILABLE) is also a 409, but nothing was superseded.
  await finish('/api/tasks?memberId=viewer', 409);
  await finish('/api/chunk-planning?chunkId=1', 409, { superseded: true });
  await finish('/api/chunk-planning?chunkId=2', 200, { writableFinished: false });
  await finish('/api/chunk-planning?chunkId=3', 500);
  await finish('/api/command', 409);
  const preview = row(timings, 'preview-first'), planning = row(timings, 'chunk-planning'), command = row(timings, 'command');
  const tasks = timings.summary().windows['24h'].find(r => r.action.startsWith('tasks-'));
  assert.deepEqual([preview.count, preview.superseded, preview.aborted, preview.failed], [1, 1, 0, 0]);
  assert.deepEqual([tasks.count, tasks.superseded, tasks.failed], [1, 0, 1], 'an unavailable-results 409 is not a cancellation');
  assert.deepEqual([planning.count, planning.superseded, planning.aborted, planning.failed], [3, 1, 1, 1]);
  // A refused save did not apply, so it stays a failure.
  assert.deepEqual([command.superseded, command.failed], [0, 1]);
  await timings.close();
});

test('the scheduler\'s own newer-save 409s count as superseded through live timings', async t => {
  // Reviewer round 3: "Calculation superseded by a newer save" 409s from the
  // real scheduler carried no superseded flag, so they counted as failures.
  const idleWorker = () => { const worker = new EventEmitter(); worker.messages = []; worker.postMessage = message => worker.messages.push(message); worker.terminate = async () => { worker.emit('exit', 1); }; queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [], compileMs: 1, supports: [] })); return worker; };
  const booting = new EventEmitter(); booting.messages = []; booting.postMessage = message => booting.messages.push(message); booting.terminate = async () => {};
  const scheduler = await createTaskScheduler({ workerFactory: idleWorker, deathWorkerFactory: () => booting });
  t.after(() => scheduler.close());
  const death = (revision, key) => scheduler.evaluate({ revision }, 'actor1', 'death-estimates', undefined, key, key, undefined, ['12342']);
  const queued = death(0, 'old').catch(error => error);
  scheduler.supersede(1, 'new');
  const errors = [await queued, await death(0, 'late-old').catch(error => error)];
  for (const error of errors) assert.deepEqual([error.status, error.superseded], [409, true], error.message);
  // Through the server's rule (picker-context: superseded errors note it), live timings counts them as superseded.
  const dir = await temporary(t), timings = await openLiveTimings(dir);
  for (const error of errors) {
    const response = new EventEmitter(); response.statusCode = error.status; response.writableFinished = true;
    await timings.request({ url: '/api/chunk-planning?chunkId=1' }, response, async () => {
      if (error.superseded === true) noteTiming({ superseded: true });
      response.emit('finish'); response.emit('close');
    });
  }
  const planning = row(timings, 'chunk-planning');
  assert.deepEqual([planning.count, planning.superseded, planning.failed], [2, 2, 0]);
  await timings.close();
});

test('two retirements in one pool group each reach one replacement start', async t => {
  // Reviewer round 3: two foreground calculators; one crashes, the other
  // idle-retires, then two replacements start. A single slot per group let
  // the idle cause overwrite the crash, giving 'idle-sleep' and 'initial'.
  const clock = createManualClock(), { workers, factory } = poolWorkers(), starts = [];
  const pool = createCalculatorPool({ limit: 3, clock, idleMs: 50, workerData: () => ({}), workerFactory: factory,
    onWorker: (worker, start) => starts.push(start?.previous ? lifecycleCause(start.previous) : 'initial'), onCalculatorTransition: () => {} });
  t.after(() => pool.close());
  const first = endpointFor(pool, true), second = endpointFor(pool, true);
  await tick();
  const runBoth = async (a, b) => {
    a.schedule(() => ({ pickerId: SYNTHETIC_PICKER, interactive: true }), () => a.postMessage({ id: 1, pickerId: SYNTHETIC_PICKER }));
    b.schedule(() => ({ pickerId: SYNTHETIC_PICKER, interactive: true }), () => b.postMessage({ id: 2, pickerId: SYNTHETIC_PICKER }));
    // Both jobs must hold a calculator at once, or the second reuses the first.
    const busy = () => workers.filter(worker => worker.last);
    for (let i = 0; i < 40 && busy().length < 2; i++) await tick();
    const running = busy();
    assert.equal(running.length, 2, 'two foreground calculators run at once');
    for (const worker of running) { worker.finish(); worker.last = undefined; }
    await tick();
  };
  await runBoth(first, second);
  assert.equal(workers.length, 2, 'two foreground calculators');
  workers[0].emit('error', new Error('synthetic crash')); workers[0].emit('exit', 1); await tick();
  await clock.advance(50); await tick();
  assert.equal(workers[1].terminated, true);
  await runBoth(first, second);
  assert.equal(workers.length, 4);
  assert.deepEqual(starts, ['initial', 'initial', 'failure', 'idle-sleep']);
});

test('retirements, wakes and starts keep closed causes across restart', async t => {
  const dir = await temporary(t);
  let timings = await openLiveTimings(dir);
  const crashed = {};
  timings.recordRetirement({ worker: {}, event: 'retirement', initiator: 'idle', reason: 'idle-sleep', error: new Error('SECRET-ERROR') }, { lifetimeMs: 1200 });
  timings.recordRetirement({ worker: crashed, event: 'failure', initiator: 'memory-ceiling', reason: 'worker-error' });
  timings.recordRetirement({ worker: crashed, event: 'failure', initiator: 'crash', reason: 'worker-exit' });
  timings.record('calculator-wake', 900, { source: 'computed', retirement: { event: 'retirement', initiator: 'capacity-eviction', reason: 'interactive-capacity' } });
  timings.record('calculator-wake', 50, { source: 'computed' });
  timings.record('worker-start', 300, { source: 'computed', reason: 'SECRET-REASON' });
  timings.record('tasks-full', 10, { source: 'computed', reason: 'idle-sleep' });
  const check = () => {
    const retire = row(timings, 'calculator-retire'), wake = row(timings, 'calculator-wake'), start = row(timings, 'worker-start');
    assert.equal(retire.count, 2, 'one physical worker retires once'); assert.deepEqual(retire.reasons, { 'idle-sleep': 1, failure: 1 }); assert.equal(retire.failed, 1);
    assert.deepEqual(wake.reasons, { 'capacity-eviction': 1, initial: 1 });
    assert.deepEqual(start.reasons, { unknown: 1 });
    assert.equal(row(timings, 'tasks-full').reasons, undefined);
  };
  check();
  await timings.close();
  const bytes = await readFile(path.join(dir, 'live-timings.json'), 'utf8');
  assert.ok(!bytes.includes('SECRET'));
  timings = await openLiveTimings(dir); t.after(() => timings.close());
  check();
});

test('persisted lifecycle reasons outside the closed set are dropped', async t => {
  const dir = await temporary(t), hour = Math.floor(fixedNow / 3600000);
  await writeFile(path.join(dir, 'live-timings.json'), JSON.stringify({ version: 1, hours: [[hour, {
    'calculator-wake': { count: 2, max: 5, histogram: {}, stages: {}, reasons: { 'idle-sleep': 9, 'SECRET-CAUSE': 1 } },
    'tasks-full': { count: 1, max: 5, histogram: {}, stages: {}, reasons: { 'idle-sleep': 1 } },
  }]], recent: [{ action: 'calculator-wake', time: fixedNow - 1, durationMs: 4, reason: 'SECRET-CAUSE' }] }));
  const timings = await openLiveTimings(dir); t.after(() => timings.close());
  assert.deepEqual(row(timings, 'calculator-wake').reasons, { 'idle-sleep': 2 });
  assert.equal(row(timings, 'tasks-full').reasons, undefined);
  assert.ok(!JSON.stringify(timings.summary()).includes('SECRET'));
});

test('a calculator woken after idle sleep records the idle retirement as its cause', async t => {
  const dir = await temporary(t), timings = await openLiveTimings(dir), clock = manualClock(), workers = [], starts = [];
  t.after(() => timings.close());
  const scheduler = await createTaskScheduler({ idleClock: clock, idleMs: 20, timings, onCalculatorTransition: transition => timings.recordRetirement(transition),
    onWorker: (worker, start) => starts.push(start?.previous ? lifecycleCause(start.previous) : 'initial'), workerFactory() {
    const worker = new EventEmitter(); workers.push(worker);
    worker.terminate = async () => { worker.emit('exit', 0); };
    worker.postMessage = message => { if (message.type === 'evaluate') queueMicrotask(() => worker.emit('message', { id: message.id, result: {}, evaluationMs: 1 })); };
    queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [] })); return worker;
  } });
  t.after(() => scheduler.close());
  await clock.advance(20); assert.equal(scheduler.getHealth().status, 'sleeping');
  assert.equal((await scheduler.evaluate({ revision: 0 }, 'synthetic', 'evaluate', undefined, 'key', 'input')).calculatorStarted, true);
  assert.equal(workers.length, 2);
  assert.deepEqual(row(timings, 'calculator-retire').reasons, { 'idle-sleep': 1 });
  assert.deepEqual(row(timings, 'calculator-wake').reasons, { 'idle-sleep': 1 });
  assert.deepEqual(starts, ['initial', 'idle-sleep']);
});

// Synthetic pooled calculators: every worker replies ready, and finishes the job it was sent.
function poolWorkers() {
  const workers = [];
  const factory = () => {
    const worker = new EventEmitter(); worker.bytes = 100;
    worker.postMessage = message => { worker.last = message; };
    worker.finish = () => worker.emit('message', { id: worker.last.id, pickerId: worker.last.pickerId, result: {} });
    worker.terminate = async () => { worker.terminated = true; worker.emit('exit', 0); };
    workers.push(worker); queueMicrotask(() => worker.emit('message', { type: 'ready' })); return worker;
  };
  return { workers, factory };
}
const tick = () => new Promise(resolve => setImmediate(resolve));
const SYNTHETIC_PICKER = 'p_' + 'a'.repeat(32);
const endpointFor = (pool, foreground) => { const endpoint = pool.createEndpoint(foreground); endpoint.on('message', () => {}); endpoint.on('error', () => {}); return endpoint; };
const runJob = async (endpoint, worker) => {
  endpoint.schedule(() => ({ pickerId: SYNTHETIC_PICKER, interactive: true }), () => endpoint.postMessage({ id: 1, pickerId: SYNTHETIC_PICKER }));
  for (let i = 0; i < 20 && !worker()?.last; i++) await tick();
  worker().finish(); await tick();
};

test('pooled starts and retirements interleave without crossing lanes, and each worker retires once', async t => {
  const clock = createManualClock(), { workers, factory } = poolWorkers(), transitions = [], starts = [];
  const pool = createCalculatorPool({ limit: 2, clock, idleMs: 50, workerData: () => ({}), workerFactory: factory,
    onWorker: (worker, start) => starts.push(start?.previous ? lifecycleCause(start.previous) : 'initial'),
    onCalculatorTransition: ({ worker, event, initiator, reason }) => transitions.push([workers.indexOf(worker), lifecycleCause({ event, initiator, reason })]) });
  t.after(() => pool.close());
  const foreground = endpointFor(pool, true), advisory = endpointFor(pool, false), notes = { foreground: [], advisory: [] };
  foreground.noteRetirement = cause => notes.foreground.push(lifecycleCause(cause));
  advisory.noteRetirement = cause => notes.advisory.push(lifecycleCause(cause));
  await tick();
  await runJob(foreground, () => workers[0]);
  await runJob(advisory, () => workers[1]);
  assert.equal(workers.length, 2);
  // The foreground calculator crashes (error, then its exit); the advisory one idles out later.
  workers[0].emit('error', new Error('synthetic crash')); workers[0].emit('exit', 1); await tick();
  await clock.advance(50); await tick();
  assert.equal(workers[1].terminated, true);
  assert.deepEqual(transitions, [[0, 'failure'], [1, 'idle-sleep']], 'one transition per physical calculator');
  // Each lane's wake cause comes from the pool retirement of the calculator it last used.
  assert.deepEqual(notes, { foreground: ['failure'], advisory: ['idle-sleep'] });
  // Interleave the restarts: advisory first. Each start names its own group's retirement.
  await runJob(advisory, () => workers[2]);
  await runJob(foreground, () => workers[3]);
  assert.deepEqual(starts, ['initial', 'initial', 'idle-sleep', 'failure']);
});

test('a pooled crash is one calculator-retire, not a physical and a lane failure', async t => {
  const dir = await temporary(t), timings = await openLiveTimings(dir), clock = manualClock(), workers = [], transitions = [];
  t.after(() => timings.close());
  const scheduler = await createTaskScheduler({ maxCalculators: 1, maxRestarts: 3, idleClock: clock, idleMs: 100000, timings,
    onCalculatorTransition: transition => { transitions.push(transition.event); timings.recordRetirement(transition); }, workerFactory() {
      const worker = new EventEmitter(); workers.push(worker);
      worker.terminate = async () => { worker.emit('exit', 0); };
      worker.postMessage = message => { if (message.type === 'evaluate') worker.last = message; };
      queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [] })); return worker;
    } });
  t.after(() => scheduler.close());
  const request = scheduler.evaluate({ revision: 0 }, 'synthetic', 'evaluate', undefined, 'key', 'input');
  const settled = request.then(() => 'ok', () => 'failed');
  for (let i = 0; i < 5 && !workers[0]?.last; i++) await tick();
  workers[0].emit('error', new Error('synthetic crash')); workers[0].emit('exit', 1);
  for (let i = 0; i < 5; i++) await tick();
  assert.deepEqual(transitions, ['failure']);
  const retire = row(timings, 'calculator-retire');
  assert.deepEqual([retire.count, retire.failed, retire.reasons], [1, 1, { failure: 1 }]);
  void settled;
});

test('the timing observer never samples calculator memory or changes admission inputs', async () => {
  async function scenario(observers) {
    const clock = createManualClock(), { workers, factory } = poolWorkers();
    const sessions = createSessionResidency({ activeMs: 100, idleMs: 50, memoryBytes: 1000, estimatedBytes: 100, maxResident: 3 }, clock);
    let samples = 0;
    const pool = createCalculatorPool({ limit: 2, clock, sessions, workerData: () => ({}), workerFactory: factory,
      memoryUsage: worker => { samples++; return worker.bytes + samples; }, ...observers });
    sessions.note(SYNTHETIC_PICKER);
    const endpoint = endpointFor(pool, true); await tick();
    await runJob(endpoint, () => workers[0]);
    const before = samples;
    workers[0].emit('error', new Error('synthetic crash')); workers[0].emit('exit', 1); await tick();
    const during = samples - before;
    await pool.close();
    return during;
  }
  const quiet = await scenario({});
  assert.equal(await scenario({ onCalculatorTransition: () => {} }), quiet, 'the transition observer adds no RSS samples');
  assert.ok(await scenario({ onCalculatorLifecycle: () => {} }) > quiet, 'control: the diagnostic observer does sample RSS');
});

test('bench live-timings deltas carry superseded, aborted and lifecycle causes', async () => {
  const { liveTimingsDelta } = await import('../scripts/perf/live-site-bench.mjs');
  const before = { windows: { '24h': [{ action: 'chunk-planning', count: 4, failed: 1, superseded: 0, aborted: 0, stages: {} }, { action: 'calculator-wake', count: 1, reasons: { initial: 1 }, stages: {} }] } };
  const after = { windows: { '24h': [{ action: 'chunk-planning', count: 7, failed: 1, superseded: 2, aborted: 1, stages: {} }, { action: 'calculator-wake', count: 3, reasons: { initial: 1, 'idle-sleep': 2 }, stages: {} }] } };
  const delta = liveTimingsDelta(before, after);
  assert.deepEqual(delta.actions['chunk-planning'], { count: 3, superseded: 2, aborted: 1 });
  assert.deepEqual(delta.actions['calculator-wake'], { count: 2, reasons: { 'idle-sleep': 2 } });
});
