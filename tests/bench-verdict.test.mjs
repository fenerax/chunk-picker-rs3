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
  const tab = (serverTiming, extra = {}) => ({ source: 'server', route: '/api/chunk-planning', chunkId: '12', serverTiming, ...extra });
  const timing = (desc, extra = {}) => ({ route: '/api/chunk-planning', chunkId: '12', status: 200, desc, ...extra });
  assert.equal(stepCacheState(tab([timing('cache')])), 'server-cache');
  assert.equal(stepCacheState(tab([timing('cache'), timing('computed')])), 'computed', 'the last supplying reply decides');
  assert.equal(stepCacheState({ source: 'browser-memory', serverTiming: [] }), 'browser-memory');
  assert.equal(stepCacheState(tab([])), 'unknown');
  // An unrelated /api/tasks computation in the same step says nothing about Chunk Tasks.
  assert.equal(stepCacheState(tab([timing('cache'), { route: '/api/tasks', status: 200, desc: 'computed' }])), 'server-cache');
  assert.equal(stepCacheState(tab([{ route: '/api/tasks', status: 200, desc: 'computed' }])), 'unknown');
  // Another chunk's reply, or a refused one, is not the supplying request either.
  assert.equal(stepCacheState(tab([timing('computed', { chunkId: '13' })])), 'unknown');
  assert.equal(stepCacheState(tab([timing('computed', { status: 409 })])), 'unknown');
  // Without a verified server source the cache state is unknown.
  assert.equal(stepCacheState({ serverTiming: [timing('computed')] }), 'unknown');
  assert.equal(stepWorkerState({ coldStart: true, restartsDelta: 0 }), 'cold-start');
  assert.equal(stepWorkerState({ coldStart: false, restartsDelta: 1 }), 'restarted');
  assert.equal(stepWorkerState({ coldStart: false, restartsDelta: 0, lastStatus: 'ready' }), 'ready');
  assert.equal(stepWorkerState({ coldStart: false, restartsDelta: 0, lastStatus: null }), 'unknown');
  // A calculator that is asleep or still starting is not ready.
  for (const lastStatus of ['sleeping', 'starting', 'waking']) assert.equal(stepWorkerState({ coldStart: false, restartsDelta: 0, lastStatus }), 'unknown', lastStatus);
  assert.equal(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 90), 9);
});

test('the rel66-style live receipt (legacy predicate, zero-level save) cannot claim the goal', () => {
  // Shape of the Dec 2026 receipts: tab numbers from the old predicate, a synthetic zero-level save.
  const run = { fixture: { fixture: 'zero-level' }, chunkTasks: { clickToPaintMs: 11.8, serverTiming: [], worker: { coldStart: false, restartsDelta: 0, lastStatus: 'ready' } },
    previewFirst: { clickToPaintMs: 40, serverTiming: [{ desc: 'cache' }], worker: { coldStart: false, restartsDelta: 0, lastStatus: 'ready' } } };
  const receipt = buildReceipt([run, run, run], { label: 'rel66-shape' });
  assert.equal(receipt.verdict.verdict, 'incomplete');
  assert.ok(receipt.verdict.reasons.some(reason => /chunkTasks: 3 attempt\(s\) missing \(legacy predicate/.test(reason)));
  const settled = step => ({ ...step, predicate: 'settled-v2', outcome: 'settled', source: 'server' });
  const progressed = { ...run, fixture: { fixture: 'progressed' }, chunkTasks: settled({ ...run.chunkTasks, clickToPaintMs: 4200, route: '/api/chunk-planning', serverTiming: [{ route: '/api/chunk-planning', status: 200, desc: 'computed' }] }), previewFirst: settled(run.previewFirst) };
  const honest = evaluateGoal(liveBenchEvidence([progressed, progressed, progressed]), { required });
  assert.equal(honest.verdict, 'misses-goal');
  assert.equal(honest.scope, 'live');
});

// A fast, settled, fully attributed live run.
const ready = { coldStart: false, restartsDelta: 0, lastStatus: 'ready' };
const liveStep = (route, ms) => ({ predicate: 'settled-v2', outcome: 'settled', source: 'server', route, chunkId: '12', clickToPaintMs: ms,
  serverTiming: [{ route, chunkId: '12', status: 200, desc: 'cache' }], worker: ready });
const fastRun = () => ({ fixture: { fixture: 'progressed' }, chunkTasks: liveStep('/api/chunk-planning', 200), previewFirst: liveStep('/api/predict', 150) });

test('a skipped, failed or missing live attempt stays in the verdict', () => {
  assert.equal(buildReceipt([fastRun(), fastRun(), fastRun()]).verdict.verdict, 'meets-goal');
  // Reproduction: three fast runs plus a fourth with Chunk Tasks skipped.
  const skipped = { ...fastRun(), chunkTasks: { skipped: 'no-chunk-panel', primaryMs: null } };
  const withSkip = buildReceipt([fastRun(), fastRun(), fastRun(), skipped]).verdict;
  assert.notEqual(withSkip.verdict, 'meets-goal');
  assert.ok(withSkip.reasons.includes('chunkTasks: 1 attempt(s) missing (skipped: no-chunk-panel)'), withSkip.reasons.join('; '));
  assert.equal(withSkip.rows.find(row => row.id === 'chunkTasks').n, 4);
  // A step that threw returns null; it is a failed attempt, not a dropped one.
  const threw = { ...fastRun(), chunkTasks: null, errors: [{ step: 'chunkTasks', message: 'synthetic' }] };
  const withError = buildReceipt([fastRun(), fastRun(), fastRun(), threw]).verdict;
  assert.equal(withError.verdict, 'misses-goal');
  assert.ok(withError.reasons.some(reason => /chunkTasks: 1 first attempt\(s\) failed \(step-error\)/.test(reason)));
  // A requested run that never produced a result is padded as missing.
  const short = buildReceipt([fastRun(), fastRun(), fastRun()], { expectedRuns: 4 }).verdict;
  assert.equal(short.verdict, 'incomplete');
  assert.ok(short.reasons.includes('chunkTasks: 1 attempt(s) missing (run-missing)'));
  // A legacy-predicate measurement among settled-v2 ones is kept as missing too.
  const legacy = { ...fastRun(), previewFirst: { clickToPaintMs: 12, serverTiming: [], worker: ready } };
  assert.ok(buildReceipt([fastRun(), fastRun(), fastRun(), legacy]).verdict.reasons.some(reason => /previewFirst: 1 attempt\(s\) missing \(legacy predicate/.test(reason)));
  const notRun = { ...fastRun(), previewFirst: null };
  assert.ok(buildReceipt([fastRun(), fastRun(), fastRun(), notRun]).verdict.reasons.includes('previewFirst: 1 attempt(s) missing (not-run)'));
});

test('the measured-source hash changes with any byte or path and ignores entry order', async () => {
  const { hashFiles, sourceIdentity } = await import('../scripts/perf/source-identity.mjs');
  const a = { file: 'app/a.mjs', bytes: Buffer.from('one') }, b = { file: 'app/b.mjs', bytes: Buffer.from('two') };
  const base = hashFiles([a, b]);
  assert.match(base, /^[0-9a-f]{64}$/);
  assert.equal(hashFiles([b, a]), base);
  assert.notEqual(hashFiles([a, { ...b, bytes: Buffer.from('twO') }]), base);
  assert.notEqual(hashFiles([a, { ...b, file: 'app/c.mjs' }]), base);
  // Length prefixes keep a path/bytes boundary shift from colliding.
  assert.notEqual(hashFiles([{ file: 'ab', bytes: Buffer.from('c') }]), hashFiles([{ file: 'a', bytes: Buffer.from('bc') }]));
  const identity = sourceIdentity();
  if (identity.error) return;
  assert.match(identity.commit, /^[0-9a-f]{40}$/);
  assert.equal(typeof identity.dirty, 'boolean');
  assert.deepEqual(identity.paths, ['app', 'scripts/perf']);
  assert.ok(identity.files > 0);
});
