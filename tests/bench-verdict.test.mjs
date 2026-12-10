import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateGoal, fixtureShape, liveBenchEvidence, percentile, stepCacheState, stepWorkerState } from '../scripts/perf/bench-verdict.mjs';
import { buildReceipt } from '../scripts/perf/live-site-bench.mjs';

const sample = (ms, extra = {}) => ({ ms, attempt: 1, ok: true, cacheState: 'computed', workerState: 'ready', ...extra });
const scenario = (id, fixture, values, extra = {}) => ({ id, fixture, required: true, samples: values.map(value => typeof value === 'number' ? sample(value) : sample(null, value)), ...extra });
const fast = [120, 180, 240, 300, 310];
const required = ['chunkTasks', 'previewFirst'];

test('a complete progressed run within the goal is the only way to meet it', () => {
  const result = evaluateGoal({ scope: 'synthetic-local', scenarios: [scenario('chunkTasks', 'progressed', fast), scenario('previewFirst', 'progressed', fast), scenario('chunkTasks:control', 'zero-level', fast)] }, { required });
  assert.equal(result.verdict, 'meets-goal');
  assert.deepEqual(result.reasons, []);
  assert.equal(result.provesLiveGoal, false, 'synthetic evidence never proves the live goal');
  assert.match(result.note, /cannot prove the live goal/);
});

test('missing or skipped required scenarios make the verdict incomplete', () => {
  const missing = evaluateGoal({ scenarios: [scenario('chunkTasks', 'progressed', fast)] }, { required });
  assert.equal(missing.verdict, 'incomplete');
  assert.ok(missing.reasons.includes('required scenario previewFirst is missing'));
  const skipped = evaluateGoal({ scenarios: [scenario('chunkTasks', 'progressed', fast), scenario('previewFirst', 'progressed', [], { skipped: 'no locked neighbour' })] }, { required });
  assert.equal(skipped.verdict, 'incomplete');
  assert.ok(skipped.reasons.some(reason => /previewFirst was skipped/.test(reason)));
  const few = evaluateGoal({ scenarios: [scenario('chunkTasks', 'progressed', [100]), scenario('previewFirst', 'progressed', fast)] }, { required });
  assert.equal(few.verdict, 'incomplete');
  assert.equal(evaluateGoal({ scenarios: [] }).verdict, 'incomplete');
});

test('a failed first attempt blocks a pass even when the retry was fast', () => {
  const samples = [sample(null, { ok: false, failure: 'timeout' }), sample(200, { attempt: 2 }), ...fast.map(value => sample(value))];
  const result = evaluateGoal({ scenarios: [{ id: 'chunkTasks', fixture: 'progressed', samples }, scenario('previewFirst', 'progressed', fast)] }, { required, statistic: 'p50' });
  assert.notEqual(result.verdict, 'meets-goal');
  assert.ok(result.reasons.some(reason => /1 first attempt\(s\) failed \(timeout\)/.test(reason)));
  assert.equal(result.rows[0].firstAttemptFailures, 1);
  // A failure counts as an infinitely slow sample, so p90 of a small set misses.
  const p90 = evaluateGoal({ scenarios: [{ id: 'chunkTasks', fixture: 'progressed', samples: [sample(null, { ok: false }), sample(100), sample(100)] }, scenario('previewFirst', 'progressed', fast)] }, { required });
  assert.equal(p90.verdict, 'misses-goal');
  assert.equal(p90.rows[0].statisticMs, null);
});

test('a passing zero-level control cannot stand in for the progressed fixture', () => {
  const onlyControl = evaluateGoal({ scenarios: [scenario('chunkTasks', 'zero-level', fast), scenario('previewFirst', 'zero-level', fast)] }, { required });
  assert.equal(onlyControl.verdict, 'incomplete');
  assert.ok(onlyControl.reasons.includes('only the zero-level control was measured; a progressed fixture is required'));
  const split = evaluateGoal({ scenarios: [scenario('chunkTasks', 'progressed', [3400, 4100, 5200]), scenario('previewFirst', 'progressed', fast), scenario('chunkTasks:control', 'zero-level', fast)] }, { required });
  assert.equal(split.verdict, 'misses-goal');
  assert.equal(split.reasons[0], 'the zero-level control met the goal but the progressed fixture missed it');
  assert.deepEqual(split.misses, ['chunkTasks p90 5200 ms']);
});

test('unknown cache or calculator state makes the verdict incomplete', () => {
  for (const unknown of [{ cacheState: 'unknown' }, { workerState: undefined }]) {
    const samples = [...fast.map(value => sample(value)), sample(100, unknown)];
    const result = evaluateGoal({ scenarios: [{ id: 'chunkTasks', fixture: 'progressed', samples }, scenario('previewFirst', 'progressed', fast)] }, { required });
    assert.equal(result.verdict, 'incomplete', JSON.stringify(unknown));
  }
  const unknownFixture = evaluateGoal({ scenarios: [scenario('chunkTasks', 'mystery', fast), scenario('previewFirst', 'progressed', fast)] }, { required });
  assert.equal(unknownFixture.verdict, 'incomplete');
  assert.ok(unknownFixture.reasons.includes('chunkTasks: fixture identity unknown'));
});

test('fixture shape, cache state and worker state come from counts and step evidence only', () => {
  assert.equal(fixtureShape({ members: [{ unlocked: ['1', '2'], completedTasks: [], skillProgress: {}, questProgress: {} }] }).fixture, 'zero-level');
  assert.equal(fixtureShape({ members: [{ unlocked: ['1'], completedTasks: ['t'], skillProgress: { Attack: { level: 40 } } }] }).fixture, 'progressed');
  assert.equal(fixtureShape({ members: [{ unlocked: ['1'] }] }).fixture, 'unknown');
  assert.equal(fixtureShape(null).fixture, 'unknown');
  assert.equal(stepCacheState({ serverTiming: [{ desc: 'cache' }] }), 'server-cache');
  assert.equal(stepCacheState({ serverTiming: [{ desc: 'cache' }, { desc: 'computed' }] }), 'computed');
  assert.equal(stepCacheState({ source: 'browser-memory', serverTiming: [] }), 'browser-memory');
  assert.equal(stepCacheState({ serverTiming: [] }), 'unknown');
  assert.equal(stepWorkerState({ coldStart: true, restartsDelta: 0 }), 'cold-start');
  assert.equal(stepWorkerState({ coldStart: false, restartsDelta: 1 }), 'restarted');
  assert.equal(stepWorkerState({ coldStart: false, restartsDelta: 0, lastStatus: 'ready' }), 'ready');
  assert.equal(stepWorkerState({ coldStart: false, restartsDelta: 0, lastStatus: null }), 'unknown');
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
});

test('the rel66-style live receipt (legacy predicate, zero-level save) cannot claim the goal', () => {
  // Shape of the Dec 2026 receipts: tab numbers from the old predicate, a synthetic zero-level save.
  const run = { fixture: { fixture: 'zero-level' }, chunkTasks: { clickToPaintMs: 11.8, serverTiming: [], worker: { coldStart: false, restartsDelta: 0, lastStatus: 'ready' } },
    previewFirst: { clickToPaintMs: 40, serverTiming: [{ desc: 'cache' }], worker: { coldStart: false, restartsDelta: 0, lastStatus: 'ready' } } };
  const receipt = buildReceipt([run, run, run], { label: 'rel66-shape' });
  assert.equal(receipt.verdict.verdict, 'incomplete');
  assert.ok(receipt.verdict.reasons.some(reason => /chunkTasks was skipped \(legacy predicate/.test(reason)));
  const settled = step => ({ ...step, predicate: 'settled-v2', outcome: 'settled' });
  const progressed = { ...run, fixture: { fixture: 'progressed' }, chunkTasks: settled({ ...run.chunkTasks, clickToPaintMs: 4200, serverTiming: [{ desc: 'computed' }] }), previewFirst: settled(run.previewFirst) };
  const honest = evaluateGoal(liveBenchEvidence([progressed, progressed, progressed]), { required });
  assert.equal(honest.verdict, 'misses-goal');
  assert.equal(honest.scope, 'live');
});
