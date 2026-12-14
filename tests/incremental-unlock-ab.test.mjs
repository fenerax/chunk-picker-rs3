import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { diagnosticRow, instrumentWorker } from '../scripts/perf/incremental-unlock-ab-probe.mjs';
import { compareRuns, MEMBERS_ROLLS, normalizedHash, quantiles } from '../scripts/perf/incremental-unlock-ab.mjs';

test('A/B compares both players to the baseline once per other run and rejects input drift', () => {
  const a = { variant: 'default', fixtureSha256: 'fixture', datasetDigest: 'data', solver: 'off', node: '24', thinkMs: 0,
    steps: [{ chunk: '13877', owner: { playSha256: 'one' }, partner: { playSha256: 'two' } }] };
  const b = { ...structuredClone(a), variant: 'incremental' };
  assert.equal(compareRuns([a, b]).compared, 2);
  assert.equal(compareRuns([a, b, structuredClone(b), structuredClone(a)]).compared, 6);
  assert.throws(() => compareRuns([a, { ...b, datasetDigest: 'changed' }]), /datasetDigest/);
  assert.throws(() => compareRuns([a, { ...b, steps: [] }]), /roll count/);
  b.steps[0].partner.playSha256 = 'different';
  assert.deepEqual(compareRuns([a, b]).mismatches, [{ run: 1, variant: 'incremental', index: 0, chunk: '13877', lane: 'partner' }]);
  b.steps[0].chunk = '12345';
  assert.throws(() => compareRuns([a, b]), /roll order/);
});

test('the recorded A/B summaries agree with the individual replies', async () => {
  const results = JSON.parse(await readFile(new URL('../docs/perf/incremental-unlock-ab-2026-12.json', import.meta.url)));
  for (const sample of [results.solverOff, results.solverPackSmoke]) {
    assert.deepEqual(compareRuns(sample.runs), sample.summary.equivalence);
  }
});

test('A/B probe anchors exactly once in the current calculator worker', async () => {
  const source = await readFile(new URL('../app/tasks/worker.mjs', import.meta.url), 'utf8');
  const instrumented = instrumentWorker(source);
  assert.equal(instrumented.split("Symbol.for('rs3.incremental.ab')").length, 2);
  assert.throws(() => instrumentWorker('function unrelated() {}'), /IncrementalAbAnchorError/);
});

test('A/B diagnostics keep path counters only', () => {
  const metrics = { elapsedMs: 12, processingPasses: 10, eligibilityCacheHit: false, coldSolver: { playFastPath: true, solveMs: 4, stats: { private: 'x' } } };
  Object.defineProperty(metrics, 'unlockCalculation', { value: { path: 'incremental', reason: 'ownership-addition', reusedChecks: 9, calculatedChecks: 1 } });
  assert.deepEqual(diagnosticRow('player1', { metrics, tasks: [{ id: 'hidden' }] }, false), { memberId: 'player1', playFastPath: false, cacheHit: false,
    path: 'incremental', reason: 'ownership-addition', reusedChecks: 9, calculatedChecks: 1, coldSolver: { playFastPath: true, transportBaseline: false },
    processingPasses: 10, engineElapsedMs: 12 });
});

test('A/B summaries use nearest-rank p95 and timing-free hashes', () => {
  assert.deepEqual(quantiles([4, 1, 3, 2]), { n: 4, median: 2.5, p95: 4, max: 4 });
  assert.equal(normalizedHash({ tasks: [1], elapsedMs: 1, cache: { hit: true } }), normalizedHash({ tasks: [1], elapsedMs: 2 }));
  assert.equal(new Set(MEMBERS_ROLLS).size, 20);
});
