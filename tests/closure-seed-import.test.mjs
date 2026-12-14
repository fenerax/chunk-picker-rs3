import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createEligibilityBudget } from '../app/tasks/eligibility-cache.mjs';
import { datasetValue } from '../app/dataset-runtime.mjs';

const hasSmithingProcessing = datasetValue('app/tasks/engine.mjs#PROCESSING').has('Smithing');

const definitions = {
  chunks: {
    100: { Connect: { 101: true, 102: true, 103: true, 104: true, 105: true }, Spawn: { Ore: 1 }, Object: { Furnace: 1 } },
    101: { Connect: { 100: true }, Spawn: { Herb: 1 } },
    102: { Connect: { 100: true }, Spawn: { Log: 1 } },
    103: { Connect: { 100: true }, Spawn: { Fish: 1 } },
    104: { Connect: { 100: true }, Spawn: { Clay: 1 } },
    105: { Connect: { 100: true }, Spawn: { Wool: 1 } },
  },
  challenges: {
    Smithing: {
      'Smelt bronze bar': { Level: 1, Items: ['Ore'], Objects: ['Furnace'], Output: 'Bar' },
      'Forge bronze blade': { Level: 1, Items: ['Bar'], Objects: ['Furnace'], Output: 'Blade' },
      'Hone bronze sword': { Level: 1, Items: ['Blade'], Objects: ['Furnace'], Output: 'Sword' },
    },
    Extra: {
      'Use sword': { Items: ['Sword'] },
      'Use wool': { Items: ['Wool'] },
    },
  },
};

const makeState = (unlocked = ['100']) => ({
  rules: { 'content.f2p': false },
  taskRules: {},
  members: [{ id: 'p1', name: 'P1', unlocked, completedTasks: [] }],
});

const stripVolatile = result => JSON.parse(JSON.stringify(
  { ...result, processing: result.processing },
  (key, value) => key === 'elapsedMs' ? undefined : value,
));

test('imported eligibility proof seeds baseline closure and survives sibling unlock previews', { skip: !hasSmithingProcessing }, () => {
  const producer = createTaskEngine(definitions, { eligibilityBudget: createEligibilityBudget() });
  const baseState = makeState(['100']);
  const coldBase = producer.evaluate(baseState, 'p1');
  assert.ok(coldBase.metrics.processingPasses > 1, 'Multi-step recipe chain requires >1 pass from empty start');

  const key = producer.eligibilityProofKey(baseState, 'p1');
  const proof = producer.exportEligibilityProof(key, Number.MAX_SAFE_INTEGER);
  assert.ok(proof);

  const previewer = createTaskEngine(definitions, { eligibilityBudget: createEligibilityBudget() });
  assert.equal(previewer.importEligibilityProof(key, proof), true);
  const importedBase = previewer.evaluate(baseState, 'p1');
  assert.equal(importedBase.metrics.eligibilityCacheHit, true);

  // Preview 5 sibling +1 unlocks in a row; all 5 (including the 5th after the
  // 4-entry seed cap) must reuse the preserved baseline closure in 1 pass and
  // match an unseeded reference evaluation identically.
  for (const chunkId of ['101', '102', '103', '104', '105']) {
    const hypothetical = makeState(['100', chunkId]);
    const seeded = previewer.evaluate(hypothetical, 'p1');
    const reference = createTaskEngine(definitions).evaluate(hypothetical, 'p1');
    assert.equal(seeded.metrics.processingPasses, 1, `Chunk ${chunkId} preview should reuse baseline closure in 1 pass`);
    assert.deepEqual(stripVolatile(seeded), stripVolatile(reference), `Chunk ${chunkId} matches cold reference`);
  }
});
