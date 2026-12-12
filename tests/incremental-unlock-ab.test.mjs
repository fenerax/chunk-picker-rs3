import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { diagnosticRow, instrumentWorker } from '../scripts/perf/incremental-unlock-ab-probe.mjs';
import { MEMBERS_ROLLS, normalizedHash, quantiles } from '../scripts/perf/incremental-unlock-ab.mjs';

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
