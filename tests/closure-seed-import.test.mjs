import test from 'node:test';
import assert from 'node:assert/strict';
import { deserialize } from 'node:v8';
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

test('import preserves restricted conditional supplies and the exact cold closure invariant', { skip: !hasSmithingProcessing }, () => {
  const data = {
    chunks: { 100: { Spawn: { Ore: 1 }, Shop: { Exchange: true } } },
    shopItems: { Exchange: { Alloy: true } },
    challenges: { Smithing: {
      Basic: { Level: 1, Items: ['Ore'], Output: 'Bar', Primary: true },
      Advanced: { Level: 20, Items: ['Ore'], Output: 'Alloy', Primary: true },
      Finish: { Level: 25, Items: ['Alloy'], NonShop: true, AllowedSources: ['Exchange'], Output: 'Plate', Primary: true },
    } },
  };
  const state = makeState();
  state.taskRules = { 'Multi Step Processing': true, 'Highest Level': false };
  state.members[0].primaryOverrides = { Smithing: true };
  const coldBudget = createEligibilityBudget(), importedBudget = createEligibilityBudget();
  const producer = createTaskEngine(data, { eligibilityBudget: coldBudget });
  const cold = producer.evaluate(state, 'p1');
  const finish = cold.tasks.find(row => row.rawLabel === 'Finish');
  assert.equal(finish.status, 'available');
  assert.deepEqual(cold.processing.conditionalTaskIds, [finish.id], 'only the multistep source satisfies NonShop');
  const key = producer.eligibilityProofKey(state, 'p1');
  const proof = producer.exportEligibilityProof(key, Number.MAX_SAFE_INTEGER);
  const consumer = createTaskEngine(data, { eligibilityBudget: importedBudget });
  assert.ok(consumer.importEligibilityProof(key, proof));
  const imported = consumer.evaluate(state, 'p1');
  assert.equal(imported.metrics.eligibilityCacheHit, true);
  assert.deepEqual(imported.processing, cold.processing);
  for (const field of ['conditionalTaskIds', 'groupMembers', 'groupWinners']) {
    assert.deepEqual(Object.getOwnPropertyDescriptor(imported.processing, field), Object.getOwnPropertyDescriptor(cold.processing, field));
  }
  // The budget holds one eligibility proof and one serialized closure seed.
  const invariant = (budget, engine) => {
    const retained = engine.exportEligibilityProof(key, Number.MAX_SAFE_INTEGER);
    const seeds = budget.tokensAdmittedAfter(0).filter(bytes => bytes !== retained.bytes);
    assert.equal(seeds.length, 1);
    return deserialize(seeds[0]).invariant;
  };
  const expected = invariant(coldBudget, producer);
  assert.ok(expected);
  assert.equal(invariant(importedBudget, consumer), expected);
});

test('opportunistic closure seeding never displaces a proof under entry or byte limits', { skip: !hasSmithingProcessing }, () => {
  const state = makeState(), producer = createTaskEngine(definitions, { eligibilityBudget: createEligibilityBudget() });
  producer.evaluate(state, 'p1');
  const key = producer.eligibilityProofKey(state, 'p1');
  const proof = producer.exportEligibilityProof(key, Number.MAX_SAFE_INTEGER);
  for (const limits of [{ entryLimit: 1 }, { byteLimit: proof.bytes.byteLength + 1 }, { byteLimit: proof.bytes.byteLength + 256 }]) {
    const budget = createEligibilityBudget(limits);
    const consumer = createTaskEngine(definitions, { eligibilityBudget: budget });
    assert.ok(consumer.importEligibilityProof(key, proof));
    const retained = consumer.exportEligibilityProof(key, Number.MAX_SAFE_INTEGER);
    for (let i = 0; i < 2; i++) {
      assert.equal(consumer.evaluate(state, 'p1').metrics.eligibilityCacheHit, true);
      assert.equal(consumer.exportEligibilityProof(key, Number.MAX_SAFE_INTEGER)?.bytes, retained.bytes);
      assert.equal(budget.size, 1);
    }
  }
});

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
