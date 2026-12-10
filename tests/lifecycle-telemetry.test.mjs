import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { EventEmitter } from 'node:events';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openLiveTimings as openCollector, lifecycleCause, lifecycleCauses } from '../app/live-timings.mjs';
import { createTaskScheduler } from '../app/tasks/scheduler.mjs';
import { manualClock } from './helpers/deep-profile-controls.mjs';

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

test('superseded and aborted requests are counted apart from failures', async t => {
  const dir = await temporary(t), timings = await openLiveTimings(dir);
  const finish = (url, statusCode, writableFinished = true) => {
    const response = new EventEmitter(); response.statusCode = statusCode; response.writableFinished = writableFinished;
    return timings.request({ url }, response, async () => { if (writableFinished) response.emit('finish'); response.emit('close'); });
  };
  await finish('/api/predict?chunkId=1', 409);
  await finish('/api/chunk-planning?chunkId=1', 409);
  await finish('/api/chunk-planning?chunkId=2', 200, false);
  await finish('/api/chunk-planning?chunkId=3', 500);
  await finish('/api/command', 409);
  const preview = row(timings, 'preview-first'), planning = row(timings, 'chunk-planning'), command = row(timings, 'command');
  assert.deepEqual([preview.count, preview.superseded, preview.aborted, preview.failed], [1, 1, 0, 0]);
  assert.deepEqual([planning.count, planning.superseded, planning.aborted, planning.failed], [3, 1, 1, 1]);
  // A refused save did not apply, so it stays a failure.
  assert.deepEqual([command.superseded, command.failed], [0, 1]);
  await timings.close();
});

test('retirements, wakes and starts keep closed causes across restart', async t => {
  const dir = await temporary(t);
  let timings = await openLiveTimings(dir);
  assert.equal(timings.takeStartCause(), 'initial');
  timings.recordLifecycle({ event: 'retirement', initiator: 'idle', reason: 'idle-sleep', error: new Error('SECRET-ERROR') }, { lifetimeMs: 1200 });
  assert.equal(timings.takeStartCause(), 'idle-sleep');
  assert.equal(timings.takeStartCause(), 'initial', 'a start cause is consumed once');
  timings.recordLifecycle({ event: 'failure', initiator: 'memory-ceiling', reason: 'worker-error' });
  timings.recordLifecycle({ event: 'restart', initiator: 'explicit-restart', reason: 'restart-unhealthy' });
  assert.equal(timings.takeStartCause(), 'restart');
  timings.record('calculator-wake', 900, { source: 'computed', retirement: { event: 'retirement', initiator: 'capacity-eviction', reason: 'interactive-capacity' } });
  timings.record('calculator-wake', 50, { source: 'computed' });
  timings.record('worker-start', 300, { source: 'computed', reason: 'SECRET-REASON' });
  timings.record('tasks-full', 10, { source: 'computed', reason: 'idle-sleep' });
  const check = () => {
    const retire = row(timings, 'calculator-retire'), wake = row(timings, 'calculator-wake'), start = row(timings, 'worker-start');
    assert.equal(retire.count, 2); assert.deepEqual(retire.reasons, { 'idle-sleep': 1, failure: 1 }); assert.equal(retire.failed, 1);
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
  const dir = await temporary(t), timings = await openLiveTimings(dir), clock = manualClock(), workers = [];
  t.after(() => timings.close());
  const scheduler = await createTaskScheduler({ idleClock: clock, idleMs: 20, timings, onCalculatorLifecycle: observation => timings.recordLifecycle(observation), workerFactory() {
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
});

test('bench live-timings deltas carry superseded, aborted and lifecycle causes', async () => {
  const { liveTimingsDelta } = await import('../scripts/perf/live-site-bench.mjs');
  const before = { windows: { '24h': [{ action: 'chunk-planning', count: 4, failed: 1, superseded: 0, aborted: 0, stages: {} }, { action: 'calculator-wake', count: 1, reasons: { initial: 1 }, stages: {} }] } };
  const after = { windows: { '24h': [{ action: 'chunk-planning', count: 7, failed: 1, superseded: 2, aborted: 1, stages: {} }, { action: 'calculator-wake', count: 3, reasons: { initial: 1, 'idle-sleep': 2 }, stages: {} }] } };
  const delta = liveTimingsDelta(before, after);
  assert.deepEqual(delta.actions['chunk-planning'], { count: 3, superseded: 2, aborted: 1 });
  assert.deepEqual(delta.actions['calculator-wake'], { count: 2, reasons: { 'idle-sleep': 2 } });
});
