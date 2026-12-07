// @test full solo
// WASM closure solver (app/tasks/cold-solver, rust/cold-solver): module and
// pack validation, then exact parity with the JS discovery on the native
// dataset, in the engine and through the task worker's full evaluation.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions, preparedDefinitionStages } from '../app/dataset-pipeline.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { SKILL_GUIDE_TASKS_RULE } from '../app/data/skill-guide-rules.mjs';
import { houseStorageCatalogue, houseStorageRule } from '../app/data/poh-storage.mjs';
import { SECTIONS, DIM, LK, HEADER_INTS, writePack, readPack } from '../app/tasks/cold-solver/pack-format.mjs';
import { solverModule, instantiateSolver, wasmSolverMode, ST, PACK_CACHE_VERSION, packCacheKey, encodePackEntry, decodePackEntry, validatePackBinary } from '../app/tasks/cold-solver/solver.mjs';
import { stateScopeProblems, CLOSURE_NEUTRAL_FIELDS, PERSONAL_FIELDS, BOUND_PERSONAL_FIELDS } from '../app/tasks/cold-solver/state-bind.mjs';
import { createColdSolverPublication } from '../app/tasks/cold-solver/pack-publication.mjs';
import { createCalculatorPool } from '../app/tasks/calculator-pool.mjs';
import { createWarmStore, WARM_COLD_SOLVER_LIMITS } from '../app/tasks/warm-store.mjs';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync, readdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runtimeEnvironment } from '../scripts/linux/runtime.mjs';

// ---- module and pack validation (no dataset) -------------------------------

// One task on two gates (0 = FALSE, 1 = TRUE) whose READY and VALID gates are TRUE.
function minimalSections(overrides = {}) {
  const typed = { 1: Int32Array, 2: Uint8Array, 3: Float64Array, 4: Uint32Array };
  const sections = Object.fromEntries(SECTIONS.map(([name, dtype]) => [name, new typed[dtype](0)]));
  const dims = new Int32Array(25);
  dims[DIM.tasks] = 1; dims[DIM.gates] = 2; dims[DIM.skills] = 1; dims[DIM.vars] = 7; dims[DIM.categories] = 1; dims[DIM.catMagic] = -1;
  Object.assign(sections, {
    dims, gNeed8: Uint8Array.of(1, 0), parCount8: Uint8Array.of(0, 0), thrOff: new Int32Array(8),
    taskReady: Int32Array.of(1), taskValid: Int32Array.of(1), taskAvail: Int32Array.of(1), taskFlags: Uint32Array.of(0), taskCat: Int32Array.of(0), taskLevel: Int32Array.of(0),
    taskQP: Float64Array.of(0), taskKudos: Float64Array.of(0), taskCS: Float64Array.of(0), taskSetPrio: Float64Array.of(0),
    xpOff: Int32Array.of(0, 0), taskSet: Int32Array.of(-1), taskPrimSel: Int32Array.of(-1),
    capF2P: Int32Array.of(99), capMem: Int32Array.of(99), initF2P: Int32Array.of(99), initMem: Int32Array.of(99),
    trainedGate: Int32Array.of(0), expTable: Float64Array.from({ length: 121 }, (_, k) => k * 100),
    itemEdgeOff: Int32Array.of(0), rowTokOff: Int32Array.of(0), tokNameOff: Int32Array.of(0), rowOutOff: Int32Array.of(0),
    rowDepOff: Int32Array.of(0), rowBoostOff: Int32Array.of(0), prodInOff: Int32Array.of(0, 0), taskObl: Int32Array.of(-1),
  }, overrides);
  return sections;
}
// Int32 header[HEADER_INTS] (the first nine words given, the Slayer-lock words
// 9..11 given or 0) then the tail bytes (fire list, passive levels, literals, items).
const blob = (header, tail = []) => {
  assert(header.length === 9 || header.length === HEADER_INTS);
  assert.equal(HEADER_INTS, 12);
  const bytes = new Uint8Array(4 * HEADER_INTS + tail.length);
  header.forEach((value, k) => new DataView(bytes.buffer).setInt32(4 * k, value, true));
  bytes.set(tail, 4 * HEADER_INTS);
  return bytes;
};
const le32 = value => [...new Uint8Array(Int32Array.of(value).buffer)];

test('the solver module is validated before use; RS3_WASM_SOLVER selects off, force or cached mode', () => {
  assert.throws(() => solverModule(Buffer.from('not a module')));
  // A well-formed module without the solver ABI.
  assert.throws(() => solverModule(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)), /lacks memory, cs_alloc/);
  const module = solverModule();
  assert.equal(solverModule(), module, 'the prebuilt module compiles once per process');
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  assert.equal(wasmSolverMode({}), 'cached');
  assert.equal(wasmSolverMode({ RS3_WASM_SOLVER: '1' }), 'force');
  assert.equal(wasmSolverMode({ RS3_WASM_SOLVER: '0' }), 'off');
  assert.equal(wasmSolverMode({ RS3_WASM_SOLVER: 'yes' }), 'cached');
  // Linux service runtimeEnvironment preserves RS3_WASM_SOLVER and RS3_COLD_SOLVER_PUBLISH_DELAY_MS.
  const prev = process.env.RS3_WASM_SOLVER, prevDelay = process.env.RS3_COLD_SOLVER_PUBLISH_DELAY_MS;
  process.env.RS3_WASM_SOLVER = '1';
  process.env.RS3_COLD_SOLVER_PUBLISH_DELAY_MS = '5000';
  try {
    const env = runtimeEnvironment({ datasetId: 'duo-legacy' }, { probe: true });
    assert.equal(env.RS3_WASM_SOLVER, '1');
    assert.equal(env.RS3_COLD_SOLVER_PUBLISH_DELAY_MS, '5000');
  } finally {
    if (prev === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = prev;
    if (prevDelay === undefined) delete process.env.RS3_COLD_SOLVER_PUBLISH_DELAY_MS; else process.env.RS3_COLD_SOLVER_PUBLISH_DELAY_MS = prevDelay;
  }
});

// value: '0', '1' or undefined (unset: cached mode).
const withMode = (value, run) => {
  const before = process.env.RS3_WASM_SOLVER;
  if (value === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = value;
  try { return run(); } finally { if (before === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = before; }
};
const withSolver = (enabled, run) => withMode(enabled ? '1' : '0', run);
// Enumerable result fields; elapsed time is the only expected difference.
const comparable = result => JSON.parse(JSON.stringify({ ...result, metrics: { ...result.metrics, elapsedMs: 0 } }));

test('migrated gameplay randomLootSources with no legacy.maps is rejected at scope and preserves NoXp cycle diagnostics', () => {
  // Synthetic two-recipe NoXp cycle: Recipe A has no ingredients and outputs
  // Widget; Recipe B requires MigratedShard (from legacy.gameplayMigration.randomLootSources,
  // with no legacy.maps entry) and also outputs Widget.
  const defs = {
    chunks: { '12850': {} },
    sections: { '12850': { '0': [] } },
    walkableChunks: ['12850'],
    walkableChunksF2P: ['12850'],
    challenges: {
      Cooking: {
        'Make Widget A': { Level: 1, NoXp: true, Output: ['Widget'], Chunks: ['12850'] },
        'Make Widget B': { Level: 1, NoXp: true, Items: ['MigratedShard'], Output: ['Widget'], Chunks: ['12850'] },
      },
    },
  };
  const state = createGroupState([{ id: 'p1', name: 'P1', unlocked: ['12850'], sourceMapId: 'map1' }]);
  state.legacy = { gameplayMigration: { randomLootSources: { map1: { Items: { MigratedShard: true } } } } };
  assert(stateScopeProblems(state, 'p1', { maxMembers: 5 }).some(p => p.includes('legacy.gameplayMigration')),
    'migrated gameplay sources must be rejected at scope');
  const engine = createTaskEngine(defs);
  const jsResult = withSolver(false, () => engine.evaluate(state, 'p1'));
  const wasmResult = withSolver(true, () => engine.evaluate(state, 'p1'));
  assert(jsResult.diagnostics.some(d => d.kind === 'processing-source-cycle'), 'synthetic two-recipe NoXp cycle emits diagnostic');
  assert.equal(jsResult.items.some(item => item.name === 'Widget'), false, 'cyclic NoXp output is excluded');
  assert.deepEqual(comparable(wasmResult), comparable(jsResult));
});

test('malformed packs are refused and malformed inputs never reach the solve', () => {
  const module = solverModule();
  const good = writePack(minimalSections()).bytes;
  const solver = instantiateSolver(module, good);
  assert.equal(solver.tasks, 1);
  const { status, stats } = solver.solve(blob([0, 0, 0, 0, 0, 0, 0, 0, 0]));
  assert.equal(status.length, 1);
  assert.equal(status[0] & (ST.READY | ST.VALID), ST.READY | ST.VALID);
  assert.equal(status[0] & ST.OBL, ST.OBL, 'a task without an obligation gate is obligated');
  assert.equal(typeof stats.rounds, 'number');
  assert.equal(stats.noxpDup, 0);
  // Final-state views are O(1) windows over the instance memory.
  const views = solver.views();
  assert.deepEqual([...views.fired], [0, 1]);
  assert.deepEqual([views.levels.length, views.passive.length, views.trained.length, views.xp.length, views.vars.length], [1, 1, 1, 1, 7]);
  assert.equal(views.fired.buffer, solver.memory.buffer);
  const unobligated = instantiateSolver(module, writePack(minimalSections({ taskObl: Int32Array.of(0) })).bytes);
  assert.equal(unobligated.solve(blob([0, 0, 0, 0, 0, 0, 0, 0, 0])).status[0] & ST.OBL, 0, 'a FALSE obligation gate clears the bit');
  unobligated.drop();
  for (const [label, input] of [
    ['short header', new Uint8Array(12)],
    ['negative fire count', blob([0, 0, 0, 0, -1, 0, 0, 0, 0])],
    ['literal count differs from the pack', blob([0, 0, 0, 0, 0, 3, 0, 0, 0], [0, 0, 0])],
    ['truncated fire list', blob([0, 0, 0, 0, 2, 0, 0, 0, 0], [0, 0, 0, 0])],
    ['fired gate outside the graph', blob([0, 0, 0, 0, 1, 0, 0, 0, 0], [9, 0, 0, 0])],
    ['transport payload for a pack without tables', blob([0, 0, 0, 0, 0, 0, 0, 64, 0])],
    ['passive count is not the skill count', blob([0, 0, 0, 0, 0, 0, 0, 0, 2], [...le32(5), ...le32(5)])],
    ['negative passive count', blob([0, 0, 0, 0, 0, 0, 0, 0, -1])],
    ['truncated passive block', blob([0, 0, 0, 0, 0, 0, 0, 0, 1])],
    ['passive level below 1', blob([0, 0, 0, 0, 0, 0, 0, 0, 1], le32(0))],
    ['passive level above the bound', blob([0, 0, 0, 0, 0, 0, 0, 0, 1], le32(1001))],
    // The Slayer lock (level, skill, release passive) needs the passive block and a pack skill.
    ['lock without a passive block', blob([0, 0, 0, 0, 0, 0, 0, 0, 0, 10, 0, 40])],
    ['lock skill outside the pack', blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 10, 1, 40], le32(5))],
    ['lock level above 120', blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 121, 0, 40], le32(5))],
    ['lock release passive below 1', blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 10, 0, 0], le32(5))],
    ['lock words without a lock', blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 0, 0, 40], le32(5))],
    // A locked skill starts at min(lock, cap) and its release level lies between that and the cap (99 here).
    ['locked passive above the lock', blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 10, 0, 5], le32(50))],
    ['locked passive below the lock, release below it', blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 10, 0, 3], le32(5))],
    ['locked passive below the lock', blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 10, 0, 50], le32(5))],
    ['locked passive above the lock, release above it', blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 10, 0, 50], le32(50))],
    ['release below the lock', blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 10, 0, 5], le32(10))],
    ['release above the cap', blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 10, 0, 100], le32(10))],
    ['a lock above the cap holds the cap', blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 120, 0, 99], le32(120))],
  ]) assert.throws(() => solver.solve(input), /input rejected/, label);
  assert.equal(solver.solve(blob([0, 0, 0, 0, 0, 0, 0, 0, 0])).status[0] & ST.VALID, ST.VALID, 'a rejected input leaves the instance usable');
  assert.equal(solver.solve(blob([0, 0, 0, 0, 0, 0, 0, 0, 1], le32(40))).status[0] & ST.AVAILABLE, ST.AVAILABLE, 'a bound passive block is accepted');
  assert.equal(solver.solve(blob([0, 0, 0, 0, 0, 0, 0, 0, 1, 10, 0, 40], le32(10))).status[0] & ST.AVAILABLE, ST.AVAILABLE, 'a bound Slayer lock is accepted');
  for (const [lock, passive, release] of [[10, 10, 10], [10, 10, 99], [120, 99, 99], [1, 1, 1]]) {
    assert.equal(solver.solve(blob([0, 0, 0, 0, 0, 0, 0, 0, 1, lock, 0, release], le32(passive))).status[0] & ST.VALID, ST.VALID, `lock ${lock}, passive ${passive}, release ${release} is accepted`);
  }
  solver.drop();
  assert.throws(() => solver.solve(blob([0, 0, 0, 0, 0, 0, 0, 0, 0])), /released/);
  assert.throws(() => solver.views(), /released/);

  // Non-boolean literal input bytes (> 1) are rejected by the solver.
  const litPack = writePack(minimalSections({
    dims: Object.assign(new Int32Array(25), { [DIM.tasks]: 1, [DIM.gates]: 3, [DIM.skills]: 1, [DIM.vars]: 7, [DIM.categories]: 1, [DIM.catMagic]: -1, [DIM.lits]: 1 }),
    gNeed8: Uint8Array.of(1, 0, 1), parCount8: Uint8Array.of(0, 0, 0),
    litGate: Int32Array.of(2), litKind: Int32Array.of(LK.COMPLETED), litArg: Int32Array.of(0),
    taskReady: Int32Array.of(0), taskValid: Int32Array.of(2), taskAvail: Int32Array.of(2),
  })).bytes;
  const litSolver = instantiateSolver(module, litPack);
  assert.equal(litSolver.solve(blob([0, 0, 0, 0, 0, 1, 0, 0, 0], [1])).status[0] & ST.AVAILABLE, ST.AVAILABLE);
  assert.throws(() => litSolver.solve(blob([0, 0, 0, 0, 0, 1, 0, 0, 0], [2])), /input rejected/, 'non-boolean literal byte');
  litSolver.drop();

  const corrupt = (edit) => { const bytes = good.slice(); edit(new DataView(bytes.buffer), bytes); return bytes; };
  for (const [label, bytes] of [
    ['empty', new Uint8Array(0)],
    ['wrong magic', corrupt(view => view.setUint32(0, 0, true))],
    ['wrong version', corrupt(view => view.setUint32(4, 99, true))],
    ['section count', corrupt(view => view.setUint32(8, 3, true))],
    ['truncated', good.slice(0, good.length - 8)],
    ['section type', corrupt(view => view.setUint32(16, 2, true))],
    ['section offset inside header', corrupt(view => view.setUint32(16 + SECTIONS.findIndex(([n]) => n === 'taskAvail') * 16 + 8, 12, true))],
    ['gate index', writePack(minimalSections({ taskReady: Int32Array.of(7) })).bytes],
    ['final availability gate index', writePack(minimalSections({ taskAvail: Int32Array.of(7) })).bytes],
    ['final availability length', writePack(minimalSections({ taskAvail: new Int32Array(0) })).bytes],
    ['CSR', writePack(minimalSections({ xpOff: Int32Array.of(0, 1) })).bytes],
    ['dims', writePack(minimalSections({ dims: Object.assign(new Int32Array(25), { [DIM.tasks]: 1, [DIM.gates]: 2, [DIM.skills]: 1, [DIM.vars]: 8, [DIM.categories]: 1 }) })).bytes],
  ]) assert.throws(() => instantiateSolver(module, bytes), /pack rejected \(error -\d+\)/, label);
});

// ---- native dataset parity ------------------------------------------------

const native = await (async () => {
  if (!selectedDataset.capabilities?.cacheWalking) return null;
  try {
    const loaded = await loadDatasetInputs(selectedDataset, { loadTaskMap: false });
    const definitions = prepareServerDefinitions(JSON.parse(loaded.definitionBytes), selectedDataset, { reviewedOverlays: true });
    return { definitions, world: buildWorld(definitions, { dataset: selectedDataset, reviewedOverlays: true }) };
  } catch (error) {
    if (process.env.RS3_COLD_SOLVER_REQUIRE_NATIVE === '1') throw error;
    return null;
  }
})();
if (process.env.RS3_COLD_SOLVER_REQUIRE_NATIVE === '1' && !native) {
  throw new Error('cold-solver CI requires the native cache-walking dataset; refusing to skip parity tests.');
}
const skip = native ? false : 'needs the native cache-walking dataset';

test('duplicate PickerIds defer early NoXp rejection, compare obligations in order, intern raw NoXp outputs, allow generated suffix rows and validate cached gate counts', { skip }, () => {
  const baseDefs = (challenges, extraChunk = {}) => ({
    chunks: {
      '12854': { Spawn: { Flour: 1 }, ...extraChunk },
      '12855': {},
    },
    walkableChunks: ['12854', '12855'],
    walkableChunksF2P: ['12854', '12855'],
    equipment: { Widget: { slot: 'weapon', stats: {} } },
    codeItems: { dropTables: { Widget: { Shard: '1/1@1' } } },
    challenges,
  });

  // 1. Two Cooking recipes sharing a PickerId (one NoXp) + two blocked Extra rows
  // sharing a PickerId with [true, false] obligations.
  const dupDefs = baseDefs({
    Cooking: {
      'Cook A': { PickerId: 'rs3:task:dup-cook', Level: 1, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] },
      'Cook B': { PickerId: 'rs3:task:dup-cook', Level: 1, NoXp: true, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] },
    },
    Extra: {
      'Own Blocked': { PickerId: 'rs3:task:dup-extra', Level: 1, Items: ['MissingItem'], Chunks: ['12854'] },
      'Partner Blocked': { PickerId: 'rs3:task:dup-extra', Level: 1, Items: ['MissingItem'], Chunks: ['12855'] },
    },
  });
  const engineOpts = { dataset: selectedDataset, cacheWalking: true, reviewedOverlays: false, retainedTaskCorrections: false, retainedUnsupportedCorrections: false, divinationTraining: false };
  const dupState = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  dupState.members[0].unlocked = ['12854']; dupState.members[1].unlocked = ['12855'];
  dupState.rules['content.f2p'] = false;
  const dupJs = createTaskEngine(dupDefs, engineOpts);
  const dupWasm = createTaskEngine(dupDefs, engineOpts);
  const expectedDup = withSolver(false, () => dupJs.evaluate(dupState, 'p1'));
  const actualDup = withSolver(true, () => dupWasm.evaluate(dupState, 'p1'));
  assert.deepEqual(comparable(actualDup), comparable(expectedDup));
  assert.equal(actualDup.metrics.processingPasses, 1, 'duplicate PickerId NoXp proposal is still accepted when JS sourceExclusions is empty');
  assert.equal(actualDup.metrics.coldSolver.noxpDup, 1, 'solver flagged noxpDup on the duplicate PickerId pair');
  assert.equal(actualDup.metrics.coldSolver.obligationMismatches, 0, 'duplicate PickerId rows compare obligations in catalogue order');

  // 2. Raw NoXp Output name expanding as a drop table still detects recorded equipment before proposing.
  const rawDefs = baseDefs({
    Cooking: {
      'Make Widget': { Level: 1, NoXp: true, Items: ['Flour'], Output: ['Widget'], Chunks: ['12854'] },
    },
  });
  const rawUnrecorded = createGroupState([{ id: 'p1', name: 'P1' }]);
  rawUnrecorded.members[0].unlocked = ['12854'];
  rawUnrecorded.rules['content.f2p'] = false;
  const rawState = createGroupState([{ id: 'p1', name: 'P1' }]);
  rawState.members[0].unlocked = ['12854'];
  rawState.members[0].obtainedEquipment = ['Widget'];
  rawState.rules['content.f2p'] = false;
  const rawJs = createTaskEngine(rawDefs, engineOpts);
  const rawWasm = createTaskEngine(rawDefs, engineOpts);
  assert(withSolver(false, () => rawJs.evaluate(rawUnrecorded, 'p1')).items.some(item => item.name === 'Shard'), 'Widget expands through codeItems.dropTables to Shard');
  const expectedRaw = withSolver(false, () => rawJs.evaluate(rawState, 'p1'));
  const actualRaw = withSolver(true, () => rawWasm.evaluate(rawState, 'p1'));
  assert.deepEqual(comparable(actualRaw), comparable(expectedRaw));
  assert.deepEqual([rawWasm.coldSolverState().variants['false:false:false:false'].proposed, rawWasm.coldSolverState().variants['false:false:false:false'].rejected], [0, 1],
    'raw NoXp drop-table output recorded as obtained equipment rejects before proposing');

  // 3. Generated house-storage suffix rows do not cause proposalTasksMatch to reject.
  const storageSlot = houseStorageCatalogue.slots.find(slot => slot.generateTasks !== false && slot.active !== false && slot.historical !== true);
  const storageFurniture = houseStorageCatalogue.furniture.find(furniture => furniture.family === storageSlot.family
    && furniture.active === true && furniture.generateTasks !== false && furniture.function !== 'automatic-book-retrieval'
    && (!storageSlot.rewardTier || furniture.rewardTiers?.includes(storageSlot.rewardTier)));
  const storageSpawns = { Flour: 1 };
  for (const alts of storageSlot.parts) storageSpawns[alts[0]] = 1;
  for (const material of Object.keys(storageFurniture.materials)) storageSpawns[material] = 1;
  const storageDefs = baseDefs({
    Cooking: {
      'Bake Bread': { Level: 1, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] },
    },
    Quest: {
      [houseStorageCatalogue.housing.quest]: { BaseQuest: houseStorageCatalogue.housing.quest, QuestPoints: 1, Level: 1, Chunks: ['12854'] },
    },
    Construction: {
      'Train Construction': { Level: 1, Primary: true, Chunks: ['12854'] },
    },
  }, {
    Object: { [houseStorageCatalogue.housing.workbench]: 1, [houseStorageCatalogue.housing.storage]: 1 },
    Spawn: storageSpawns,
  });
  const storageState = createGroupState([{ id: 'p1', name: 'P1' }]);
  storageState.members[0].unlocked = ['12854'];
  storageState.members[0].taskRules = { [houseStorageRule]: true };
  storageState.rules['content.f2p'] = false;
  const storageJs = createTaskEngine(storageDefs, engineOpts);
  const storageWasm = createTaskEngine(storageDefs, engineOpts);
  const expectedStorage = withSolver(false, () => storageJs.evaluate(storageState, 'p1'));
  const actualStorage = withSolver(true, () => storageWasm.evaluate(storageState, 'p1'));
  assert(expectedStorage.tasks.length > 3, 'fixture appends at least one generated house-storage task');
  assert.deepEqual(comparable(actualStorage), comparable(expectedStorage));
  assert.equal(actualStorage.metrics.processingPasses, 1, 'generated house-storage suffix rows still accept the WASM proposal');
  assert.equal(actualStorage.metrics.coldSolver.obligationMismatches, 0);

  // 4. Cached v3 pack entry with tampered gates metadata is rejected.
  const entries = new Map();
  const cache = { namespace: '2'.repeat(64), get: k => entries.get(k), put: (k, v) => { entries.set(k, v); return true; } };
  const pubEngine = createTaskEngine(rawDefs, { ...engineOpts, coldSolverCache: cache });
  withSolver(true, () => pubEngine.publishColdSolverPack());
  const [[cacheKey, rawEntryBytes]] = [...entries.entries()];
  const decodedEntry = decodePackEntry(cacheKey, rawEntryBytes);
  assert(decodedEntry && validatePackBinary(decodedEntry, decodedEntry.taskIds.length), 'unmodified entry validates');
  const tampered = encodePackEntry(cacheKey, { ...decodedEntry, gates: decodedEntry.gates + 1 });
  const decodedTampered = decodePackEntry(cacheKey, tampered);
  assert(decodedTampered, 'tampered entry decodes structurally');
  assert.equal(validatePackBinary(decodedTampered, decodedTampered.taskIds.length), false, 'mismatched gates metadata is rejected');
});

// Solver counters of the default catalogue variant (other variants: tests/cold-solver-phase2a.test.mjs).
const counts = engine => ({ ...engine.coldSolverState().variants['false:false:false:false'] });
function region(start, size) {
  const { world } = native, queue = [start], found = new Set();
  while (queue.length && found.size < size) {
    const chunk = queue.shift();
    if (found.has(chunk) || !world.surface.has(chunk)) continue;
    found.add(chunk); queue.push(...[...world.neighbors.get(chunk) ?? []].sort((a, b) => a - b));
  }
  return [...found];
}
function duo(size = 30) {
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.members[0].unlocked = region('12850', size); state.members[1].unlocked = region('12854', size);
  return state;
}

// Reuse one in-memory compiled pack across independent parity tests so the
// 50-repetition stability workflow does not pay repeated 10 MB pack compiles.
const sharedPackEntries = new Map();
const sharedPackCache = { namespace: '1'.repeat(64),
  get: key => sharedPackEntries.get(key),
  put: (key, bytes) => { sharedPackEntries.set(key, bytes); return true; } };

test('the WASM closure matches JS discovery on raw-state, transport, Boosting and Multi Step inputs', { skip }, () => {
  const js = createTaskEngine(native.definitions, { dataset: selectedDataset });
  const wasm = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: sharedPackCache });
  withSolver(true, () => wasm.prepare({}));
  const ready = counts(wasm);
  assert.equal(ready.status, 'ready', ready.status);
  assert(ready.timings.packBytes > 0 && ready.timings.gates > 0);
  assert(wasm.retentionLedger().parsedBytes > js.retentionLedger().parsedBytes, 'the pack and linear memory are charged to the variant');

  const scenarios = {
    // Raw claims of two members: shared and retained territory, resources,
    // Extra-set own-supply obligations.
    'raw-state access': duo(),
    'transport and automatic travel': Object.assign(duo(), { rules: { ...duo().rules, 'access.transport': true, 'travel.automatic': true } }),
    'members content': Object.assign(duo(), { rules: { ...duo().rules, 'content.f2p': false } }),
    'Boosting and Multi Step Processing': (() => { const state = duo(); state.members[0].taskRules = { 'Multi Step Processing': true, Boosting: true }; return state; })(),
    'a challenge-completed task': (() => { const state = duo(12); state.members[0].taskStatus = { [wasm.catalogue[0].id]: { challengeCompleted: true } }; return state; })(),
  };
  for (const [label, state] of Object.entries(scenarios)) {
    const before = counts(wasm);
    const expected = withSolver(false, () => js.evaluate(state, 'p1'));
    const actual = withSolver(true, () => wasm.evaluate(state, 'p1'));
    const after = counts(wasm);
    assert.equal(after.accepted, before.accepted + 1, `${label}: proposal accepted`);
    assert.deepEqual(comparable(actual), comparable(expected), label);
    assert.equal(actual.metrics.processingPasses, 1, label);
    assert.equal(Object.keys(actual.metrics).includes('coldSolver'), false, 'solver metrics stay out of serialized results');
    assert.deepEqual([actual.metrics.coldSolver.cycle, actual.metrics.coldSolver.limit, actual.metrics.coldSolver.restarts], [0, 0, 0]);
    // Every row's obligation equals the solver's obligation bit.
    assert.deepEqual([actual.metrics.coldSolver.noxpDup, actual.metrics.coldSolver.obligationMismatches], [0, 0], label);
    if (label === 'raw-state access') {
      assert(actual.tasks.some(task => task.category === 'Extra' && task.status === 'available'), 'Extra rows are part of the compared closure');
    }
    if (label === 'transport and automatic travel') assert(actual.metrics.coldSolver.baselines > 0, 'automatic travel solves transport-off baselines');
  }

  // Inputs outside the compiled scope keep JS discovery and its exact result.
  // Other catalogue variants carry their own packs (tests/cold-solver-phase2a.test.mjs).
  const outOfScope = {
    'six members': (() => {
      const state = createGroupState(Array.from({ length: 6 }, (_, k) => ({ id: `p${k + 1}`, name: `P${k + 1}` })));
      state.members.forEach((member, k) => { member.unlocked = region(['12850', '12854', '12342', '12853', '12851', '12597'][k], 4); });
      return state;
    })(),
    'a primary override': (() => { const state = duo(12); state.members[0].primaryOverrides = { Mining: true }; return state; })(),
    'a base outside the compiled universe': (() => { const state = duo(12); state.members[1].unlocked = [...state.members[1].unlocked, '99999999']; return state; })(),
  };
  for (const [label, state] of Object.entries(outOfScope)) {
    const before = counts(wasm);
    const expected = withSolver(false, () => js.evaluate(state, 'p1'));
    const actual = withSolver(true, () => wasm.evaluate(state, 'p1'));
    const after = counts(wasm);
    assert.equal(after.proposed, before.proposed, `${label}: no proposal`);
    assert.deepEqual(comparable(actual), comparable(expected), label);
    assert.equal(actual.metrics.coldSolver, undefined, label);
  }

  // An out-of-scope first evaluation (unknown base or migrated gameplay sources
  // with no legacy.maps) must not compile or load the solver pack.
  const cold = createTaskEngine(native.definitions, { dataset: selectedDataset });
  const unknownBaseState = duo(10);
  unknownBaseState.members[0].unlocked = [...unknownBaseState.members[0].unlocked, '99999999'];
  withSolver(true, () => cold.evaluate(unknownBaseState, 'p1'));
  const migratedState = duo(10);
  migratedState.members[0].sourceMapId = 'map1';
  migratedState.legacy = { gameplayMigration: { randomLootSources: { map1: { Items: { 'Bronze bar': true } } } } };
  const migratedActual = withSolver(true, () => cold.evaluate(migratedState, 'p1'));
  const migratedExpected = withSolver(false, () => js.evaluate(migratedState, 'p1'));
  assert.deepEqual(comparable(migratedActual), comparable(migratedExpected), 'migrated gameplay sources preserve exact JS output on dataset-backed engine');
  assert.equal(cold.coldSolverState().compiles, 0, 'out-of-scope states must not trigger pack compilation');
  assert.equal(counts(cold).status, 'idle');

  // How proofs and disabling RS3_WASM_SOLVER never consult the solver or leak cached coldSolver metrics.
  const state = duo(20), before = counts(wasm);
  const howTask = js.evaluate(state, 'p1').tasks.find(task => task.status === 'available');
  withSolver(true, () => wasm.how(state, 'p1', howTask.id));
  withSolver(true, () => wasm.evaluate(state, 'p1'));
  const cachedDisabled = withSolver(false, () => wasm.evaluate(state, 'p1'));
  assert.equal(cachedDisabled.metrics.coldSolver, undefined, 'disabled flag must not expose cached coldSolver metrics');
  const toggled = withSolver(false, () => wasm.evaluate(duo(21), 'p1'));
  assert.equal(toggled.metrics.coldSolver, undefined);
  assert.equal(counts(wasm).proposed, before.proposed + 1);
});

test('personal progress binds into the pack with exact parity; unsupported progress stays fail-closed', { skip }, () => {
  const js = createTaskEngine(native.definitions, { dataset: selectedDataset });
  const wasm = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: sharedPackCache });
  withSolver(true, () => wasm.prepare({}));
  const pick = (predicate, n, offset = 0) => js.catalogue.filter(predicate).slice(offset, offset + n).map(task => task.id);
  const observed = (memberId, level) => ({ level, xp: 1000, source: 'game-plugin', memberId });
  const plain = withSolver(false, () => js.evaluate(duo(25), 'p1')).tasks;
  const blocked = plain.filter(task => task.status === 'blocked').map(task => task.id);
  const available = plain.filter(task => task.status === 'available').map(task => task.id);
  assert(blocked.length >= 160 && available.length >= 140, 'the fixture has blocked and available rows to record');
  const members = state => { state.rules = { ...state.rules, 'content.f2p': false }; return state; };
  const scenarios = {
    // Completion scopes: recorded rows that would otherwise be blocked (F2P and
    // members), quests, skills and processing recipes.
    'completed quests and skill tasks': state => { state.members[0].completedTasks = [...pick(task => task.category === 'Quest', 4), ...pick(task => task.category === 'Mining', 3), ...pick(task => task.category === 'Smithing', 3)]; },
    'completed blocked rows (F2P)': state => { state.members[0].completedTasks = blocked.slice(0, 60); },
    'completed blocked rows (members)': state => { members(state); state.members[0].completedTasks = blocked.slice(60, 160); },
    'completed processing recipes with Boosting and Multi Step': state => {
      state.members[0].taskRules = { 'Multi Step Processing': true, Boosting: true };
      state.members[0].completedTasks = pick(task => ['Smithing', 'Cooking', 'Crafting', 'Fletching', 'Herblore'].includes(task.category), 40, 10);
    },
    'observed skill levels (F2P)': state => { state.members[0].skillProgress = { Mining: observed('p1', 45), Smithing: observed('p1', 30), Slayer: observed('p1', 20), Attack: observed('p1', 40), Strength: observed('p1', 40) }; },
    'observed skill levels (members)': state => { members(state); state.members[0].skillProgress = { Cooking: observed('p1', 50), Herblore: observed('p1', 25), Slayer: observed('p1', 35) }; },
    'skill progress observed for another member': state => { state.members[0].skillProgress = { Mining: observed('p2', 60) }; },
    'quest progress': state => {
      const quests = js.catalogue.filter(task => task.category === 'Quest').slice(0, 3);
      state.members[0].completedTasks = quests.map(task => task.id);
      state.members[0].questProgress = {
        [quests[0].id]: { title: quests[0].label, source: 'game-plugin', memberId: 'p1', fetchedAt: '2026-01-01T00:00:00.000Z' },
        [quests[1].id]: { title: quests[1].label, source: 'game-plugin', memberId: 'p2', fetchedAt: '2026-01-01T00:00:00.000Z' },
      };
    },
    'obtained equipment': state => { state.members[0].obtainedEquipment = ['Bronze pickaxe', 'Iron pickaxe', 'Steel pickaxe', 'Rune pickaxe', 'Bronze hatchet', 'Mithril full helm', 'Bronze 2h sword']; },
    'backlogs and challenge completions': state => { state.members[0].taskStatus = Object.fromEntries(available.slice(0, 140).map((id, k) => [id, k % 3 ? { backlogged: true } : { challengeCompleted: true }])); },
    'explicit transport with personal facts and quest observation': state => {
      state.rules = { ...state.rules, 'access.transport': true };
      state.members[0].skillProgress = { Magic: observed('p1', 40), Agility: observed('p1', 30) };
      const quests = js.catalogue.filter(task => task.category === 'Quest').slice(0, 5);
      const treeGnome = js.catalogue.find(task => task.category === 'Quest' && /Tree Gnome Village/i.test(task.label)) ?? quests[0];
      state.members[0].completedTasks = [...new Set([...quests.map(task => task.id), treeGnome.id])];
      state.members[0].questProgress = { [treeGnome.id]: { title: 'Tree Gnome Village', source: 'game-plugin', memberId: 'p1', fetchedAt: '2026-01-01T00:00:00.000Z' } };
    },
    // deriveAutomaticTransport: seed facts, reward evidence and partner baselines.
    'automatic transport with personal progress': state => { state.rules = { ...state.rules, 'access.transport': true, 'travel.automatic': true }; state.members[0].completedTasks = pick(task => task.category === 'Quest', 2); },
    'automatic transport with a backlog': state => { state.rules = { ...state.rules, 'access.transport': true, 'travel.automatic': true }; state.members[1].taskStatus = { [available[0]]: { backlogged: true } }; },
    'realistic two-member save': state => {
      neutralProgress(state);
      state.members[0].taskRules = { 'Multi Step Processing': true, Boosting: true };
      state.members[0].completedTasks = [...pick(task => task.category === 'Quest', 3), ...blocked.slice(0, 30)];
      state.members[0].skillProgress = { Mining: observed('p1', 30), Fishing: observed('p1', 25) };
      state.members[0].obtainedEquipment = ['Bronze pickaxe'];
      state.members[0].taskStatus = Object.fromEntries(available.slice(0, 10).map(id => [id, { backlogged: true }]));
      state.members[1].completedTasks = blocked.slice(30, 50);
    },
  };
  for (const [label, mutate] of Object.entries(scenarios)) {
    const state = duo(25); mutate(state);
    const before = counts(wasm);
    const expected = withSolver(false, () => js.evaluate(state, 'p1'));
    const actual = withSolver(true, () => wasm.evaluate(state, 'p1'));
    assert.equal(counts(wasm).accepted, before.accepted + 1, `${label}: proposal accepted`);
    assert.deepEqual(comparable(actual), comparable(expected), label);
    assert.equal(actual.metrics.coldSolver.obligationMismatches, 0, `${label}: obligation bits`);
  }
  // A completion the closure depends on is honoured: recorded blocked rows turn available.
  {
    const state = duo(25); state.members[0].completedTasks = blocked.slice(0, 60);
    const rows = withSolver(true, () => wasm.evaluate(state, 'p1')).tasks;
    assert(rows.filter(task => blocked.slice(0, 60).includes(task.id) && task.status === 'available').length > 0, 'recorded completions change the closure');
  }

  const outOfScope = {
    // Levels that open boss gates bind (tests/cold-solver-phase2b.test.mjs).
    'passive levels': state => { state.members[0].passiveLevels = { Mining: 20 }; },
  };
  for (const [label, mutate] of Object.entries(outOfScope)) {
    const state = duo(20); mutate(state);
    const before = counts(wasm);
    const expected = withSolver(false, () => js.evaluate(state, 'p1'));
    const actual = withSolver(true, () => wasm.evaluate(state, 'p1'));
    assert.deepEqual([counts(wasm).proposed, counts(wasm).outOfScope], [before.proposed, before.outOfScope + 1], `${label}: no proposal`);
    assert.deepEqual(comparable(actual), comparable(expected), label);
  }
});

test('a solver that does not fit the variant byte cap is refused and JS discovery answers', { skip }, () => {
  const reference = createTaskEngine(native.definitions, { dataset: selectedDataset });
  const state = duo(15);
  const expected = withSolver(false, () => reference.evaluate(state, 'p1'));
  withSolver(false, () => reference.prepare({}));
  // Room for the prepared variant, not for the pack and its linear memory.
  const limit = withSolver(false, () => reference.retentionLedger().parsedBytes) + 8 * 1024 * 1024;
  const capped = createTaskEngine(native.definitions, { dataset: selectedDataset, variantByteLimit: limit });
  const actual = withSolver(true, () => capped.evaluate(state, 'p1'));
  const status = counts(capped);
  assert.equal(status.status, 'refused:memory-cap', JSON.stringify({ limit, ledger: capped.retentionLedger().parsedBytes, state: capped.coldSolverState() }));
  assert.equal(status.proposed, 0);
  assert.deepEqual(comparable(actual), comparable(expected));
  // A variant recreated after the refusal does not compile the pack again.
  assert.deepEqual([capped.coldSolverState().open, capped.coldSolverState().compiles], [false, 1]);
  capped.prepare({ [SKILL_GUIDE_TASKS_RULE]: true });
  assert(capped.retentionLedger().evictions > 0, 'the guide variant evicted the default one');
  assert.deepEqual(comparable(withSolver(true, () => capped.evaluate(state, 'p1'))), comparable(expected));
  assert.equal(capped.coldSolverState().compiles, 1);
  assert(capped.retentionLedger().parsedBytes <= limit);
});

// ---- worker full evaluation parity ----------------------------------------

// enabled: true ('1'), false ('0') or undefined (cached mode).
async function startWorker(enabled, extra = {}) {
  const { definitions, world } = native;
  const env = { ...process.env };
  delete env.RS3_WASM_SOLVER;
  if (enabled !== undefined) env.RS3_WASM_SOLVER = enabled ? '1' : '0';
  const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), {
    env,
    workerData: { definitions, datasetSelection: selectedDataset.workerSelection(), datasetDigest: selectedDataset.digest,
      playV2: true, datasetOptions: { reviewedOverlays: true }, preparedDatasetStages: preparedDefinitionStages(definitions),
      world: { chunks: world.chunks, areas: world.areas, surface: world.surface }, extraRules: [], ...extra },
  });
  for (;;) { const [message] = await once(worker, 'message'); if (message.type === 'ready') { worker.ready = message; break; } }
  return worker;
}
let sequence = 0;
async function request(worker, message) {
  const id = ++sequence;
  worker.postMessage({ id, ...message });
  for (;;) {
    const [reply] = await once(worker, 'message');
    if (reply.id !== id || reply.type) continue;
    assert.equal(reply.error, undefined, reply.error?.message);
    return reply;
  }
}
const decoded = value => value instanceof SharedArrayBuffer || ArrayBuffer.isView(value) || value instanceof ArrayBuffer ? Buffer.from(value).toString('utf8') : value;
const FAST_PLAY_COUNTERS = new Set(['passes', 'checks', 'dependencyChecks', 'accessPasses']);
const withoutPlayCounters = value => JSON.parse(JSON.stringify(value, (key, field) =>
  /(^|[a-z])(Ms|elapsedMs)$/.test(key) || FAST_PLAY_COUNTERS.has(key) ? undefined : field));
const withoutTimings = value => JSON.parse(JSON.stringify(value, (key, field) => /(^|[a-z])(Ms|elapsedMs)$/.test(key) ? undefined : field));

test('full worker evaluations (engine, collection, equipment, presentation, play-v2) match with the solver on and off', { skip }, async t => {
  const [off, on] = await Promise.all([startWorker(false), startWorker(true)]);
  t.after(() => Promise.all([off.terminate(), on.terminate()]));
  const state = duo(25);
  state.members[0].taskRules = { 'Multi Step Processing': true };
  await Promise.all([off, on].map(worker => request(worker, { type: 'prepare-rules', state: { revision: 0, rules: state.rules }, revision: 0 })));
  // The second play-v1 reply carries play-v2 once the worker has indexed its catalogue.
  let compact = 0;
  for (const view of ['full', 'play-v1', 'play-v1']) {
    const message = { type: 'evaluate', state, memberId: 'p1', input: `cold-solver-${view}`, resultTransport: 'json-shared-v1', resultView: view, duoProjection: true };
    const [expected, actual] = await Promise.all([request(off, message), request(on, message)]);
    const keys = Object.keys(expected).filter(key => /JSON$/.test(key) || key === 'cancelled');
    assert.deepEqual(Object.keys(actual).filter(key => /JSON$/.test(key) || key === 'cancelled').sort(), keys.sort(), view);
    assert(keys.includes('playJSON'), view);
    if (keys.includes('playV2JSON')) compact++;
    for (const key of keys) {
      const left = decoded(expected[key]), right = decoded(actual[key]);
      if (typeof left !== 'string') { assert.deepEqual(actual[key], expected[key], `${view} ${key}`); continue; }
      let parsed;
      try { parsed = [JSON.parse(left), JSON.parse(right)]; } catch { assert.equal(right, left, `${view} ${key}`); continue; }
      assert.deepEqual(withoutTimings(parsed[1]), withoutTimings(parsed[0]), `${view} ${key}`);
    }
  }
  assert(compact > 0, 'a play-v2 reply was compared');
});

// ---- pack cache and publication (no dataset) ------------------------------

const fakeEntry = (overrides = {}) => ({ bytes: Uint8Array.of(1, 2, 3), taskIds: ['a', 'b'], gates: 2, packMs: 1,
  bindNames: { bases: ['12850'], rules: [['Boosting', false]], rawRules: [['RDT', false, true]], probs: [NaN, 0.5], transportAtoms: [[6, 'membership']], maxMembers: 5,
    skills: ['Attack'], recorded: ['Bronze pickaxe'], controls: [['slayer-free'], ['slayer-within', '50'], ['area-ok', 0, 'Synthetic area']] },
  binding: { dim: { lits: 1, items: 0 }, litKind: Int32Array.of(LK.RULE), litArg: Int32Array.of(0) }, ...overrides });

test('pack-cache entries are bound to their key, version and module, and malformed bytes are misses', () => {
  const namespace = 'a'.repeat(64);
  const key = packCacheKey(namespace, 'false:false:false:false');
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(packCacheKey(namespace, 'false:false:false:false'), key, 'deterministic');
  assert.notEqual(packCacheKey(namespace, 'true:false:false:false'), key, 'variant-bound');
  assert.notEqual(packCacheKey('b'.repeat(64), 'false:false:false:false'), key, 'namespace-bound');
  assert.equal(packCacheKey(undefined, 'false:false:false:false'), undefined, 'no namespace, no cache');
  assert.equal(packCacheKey('not-a-digest', 'false:false:false:false'), undefined);

  const bytes = encodePackEntry(key, fakeEntry());
  const entry = decodePackEntry(key, bytes);
  assert.deepEqual([...entry.bytes], [1, 2, 3]);
  assert.deepEqual(entry.taskIds, ['a', 'b']);
  assert(Number.isNaN(entry.bindNames.probs[0]), 'NaN probability names survive');
  assert.equal(entry.packMs, 0, 'a cached entry reports no compile time');
  assert.equal(decodePackEntry(packCacheKey('b'.repeat(64), 'false:false:false:false'), bytes), undefined, 'an entry stored under another key is refused');
  assert.equal(decodePackEntry(key, bytes.subarray(0, bytes.length - 9)), undefined, 'truncated');
  assert.equal(decodePackEntry(key, Buffer.from('not v8')), undefined, 'garbage');
  for (const [label, overrides] of [
    ['empty pack', { bytes: new Uint8Array(0) }],
    ['task ids', { taskIds: ['a', 7] }],
    ['literal tables', { binding: { dim: { lits: 2, items: 0 }, litKind: Int32Array.of(LK.RULE), litArg: Int32Array.of(0) } }],
    ['literal type', { binding: { dim: { lits: 1, items: 0 }, litKind: [LK.RULE], litArg: Int32Array.of(0) } }],
    ['member slots', { bindNames: { ...fakeEntry().bindNames, maxMembers: 0 } }],
    ['empty rule tuple', { bindNames: { ...fakeEntry().bindNames, rules: [[]] } }],
    ['invalid rawRule tuple', { bindNames: { ...fakeEntry().bindNames, rawRules: [['RDT', {}, false]] } }],
    ['invalid transport atom field', { bindNames: { ...fakeEntry().bindNames, transportAtoms: [[99, 'x']] } }],
    ['non-numeric base', { bindNames: { ...fakeEntry().bindNames, bases: ['lumbridge'] } }],
    ['unknown literal kind', { binding: { dim: { lits: 1, items: 0 }, litKind: Int32Array.of(999), litArg: Int32Array.of(0) } }],
    ['out-of-range rule literal arg', { binding: { dim: { lits: 1, items: 0 }, litKind: Int32Array.of(LK.RULE), litArg: Int32Array.of(5) } }],
    ['out-of-range claim literal arg', { binding: { dim: { lits: 1, items: 0 }, litKind: Int32Array.of(LK.CLAIM), litArg: Int32Array.of(5) } }],
    ['out-of-range mode literal arg', { binding: { dim: { lits: 1, items: 0 }, litKind: Int32Array.of(LK.MODE), litArg: Int32Array.of(4) } }],
    ['sparse rule table', { bindNames: { ...fakeEntry().bindNames, rules: Object.assign(new Array(2), { 1: ['Boosting', false] }) } }],
    ['sparse taskIds', { taskIds: Object.assign(new Array(2), { 1: 'b' }) }],
    ['missing skill names', { bindNames: { ...fakeEntry().bindNames, skills: undefined } }],
    ['missing recorded names', { bindNames: { ...fakeEntry().bindNames, recorded: undefined } }],
    ['non-string recorded name', { bindNames: { ...fakeEntry().bindNames, recorded: [7] } }],
    ['out-of-range completed literal arg', { binding: { dim: { lits: 1, items: 0 }, litKind: Int32Array.of(LK.COMPLETED), litArg: Int32Array.of(2) } }],
    ['out-of-range personal literal arg', { binding: { dim: { lits: 1, items: 0 }, litKind: Int32Array.of(LK.PERSONAL), litArg: Int32Array.of(-1) } }],
    ['out-of-range recorded literal arg', { binding: { dim: { lits: 1, items: 0 }, litKind: Int32Array.of(LK.RECORDED), litArg: Int32Array.of(1) } }],
    ['out-of-range control literal arg', { binding: { dim: { lits: 1, items: 0 }, litKind: Int32Array.of(LK.CONTROL), litArg: Int32Array.of(3) } }],
    ['missing control names', { bindNames: { ...fakeEntry().bindNames, controls: undefined } }],
    ['control without a kind', { bindNames: { ...fakeEntry().bindNames, controls: [[]] } }],
    ['non-primitive control arg', { bindNames: { ...fakeEntry().bindNames, controls: [['area-ok', 0, {}]] } }],
    ['non-integer control arg', { bindNames: { ...fakeEntry().bindNames, controls: [['area-ok', 0.5, 'x']] } }],
  ]) assert.equal(decodePackEntry(key, encodePackEntry(key, fakeEntry(overrides))), undefined, label);
  for (const [kind, arg] of [[LK.COMPLETED, 1], [LK.PERSONAL, 0], [LK.RECORDED, 0], [LK.CONTROL, 2]]) {
    const literal = { binding: { dim: { lits: 1, items: 0 }, litKind: Int32Array.of(kind), litArg: Int32Array.of(arg) } };
    assert(decodePackEntry(key, encodePackEntry(key, fakeEntry(literal))), `personal literal kind ${kind}`);
  }
  assert.equal(PACK_CACHE_VERSION, 4);
});

test('the scope admits closure-neutral personal fields and keeps closure inputs fail-closed', () => {
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  const neutral = { achievementProgress: { 'some-achievement': { completed: true } }, itemProgress: { 'some-item': { obtained: true } },
    runeMetricsSync: { fetchedAt: '2026-01-01T00:00:00.000Z' }, originalPickerSync: { importedAt: '2026-01-01T00:00:00.000Z' },
    taskAlternatives: { Quest: { 1: 'some-task' } } };
  Object.assign(state.members[0], neutral); Object.assign(state.members[1], neutral);
  assert.deepEqual(stateScopeProblems(state, 'p1', { maxMembers: 5 }), []);
  assert.deepEqual([...CLOSURE_NEUTRAL_FIELDS].sort(), Object.keys(neutral).sort());
  for (const field of PERSONAL_FIELDS) {
    const scoped = structuredClone(state);
    scoped.members[1][field] = { x: 1 };
    assert(stateScopeProblems(scoped, 'p1', { maxMembers: 5 }).includes(`p2.${field}`), field);
  }
  // Bound personal progress is in scope unless malformed, also with automatic
  // transport (automaticSeedFacts and the reward mask bind deriveAutomaticTransport).
  const bound = structuredClone(state);
  Object.assign(bound.members[1], { completedTasks: ['x'], obtainedEquipment: ['Bronze pickaxe'],
    skillProgress: { Mining: { level: 30, xp: 13363, source: 'game-plugin', memberId: 'p2', fetchedAt: '2026-01-01T00:00:00.000Z' } },
    questProgress: { x: { title: "Cook's Assistant", source: 'game-plugin', memberId: 'p2', fetchedAt: '2026-01-01T00:00:00.000Z' } },
    taskStatus: { x: { backlogged: true }, y: { challengeCompleted: true } } });
  assert.deepEqual(stateScopeProblems(bound, 'p1', { maxMembers: 5 }), []);
  assert.deepEqual(BOUND_PERSONAL_FIELDS.toSorted(), ['completedTasks', 'obtainedEquipment', 'questProgress', 'skillProgress']);
  const sparse = new Array(2); sparse[1] = 'x';
  for (const [field, value, expectedProblem] of [
    ['completedTasks', 'x', 'p2.completedTasks shape'],
    ['completedTasks', [7], 'p2.completedTasks shape'],
    ['completedTasks', sparse, 'p2.completedTasks shape'],
    ['obtainedEquipment', { x: 1 }, 'p2.obtainedEquipment shape'],
    ['obtainedEquipment', sparse, 'p2.obtainedEquipment shape'],
    ['skillProgress', ['x'], 'p2.skillProgress shape'],
    ['skillProgress', { Mining: { level: '30', xp: 1000 } }, 'p2.skillProgress.Mining shape'],
    ['skillProgress', { Mining: { level: 30 } }, 'p2.skillProgress.Mining shape'],
    ['questProgress', 'x', 'p2.questProgress shape'],
    ['questProgress', { x: { status: 'started' } }, 'p2.questProgress.x shape'],
    ['taskStatus', [], 'p2.taskStatus shape'],
    ['taskStatus', { x: { backlogged: 'false' } }, 'p2.taskStatus.x shape'],
  ]) {
    const malformed = structuredClone(state);
    malformed.members[1][field] = value;
    assert(stateScopeProblems(malformed, 'p1', { maxMembers: 5 }).includes(expectedProblem), `${field} ${expectedProblem}`);
  }
  for (const member of [{ completedTasks: ['x'] }, { taskStatus: { x: { backlogged: true } } }]) {
    const automatic = structuredClone(state);
    automatic.rules = { ...automatic.rules, 'access.transport': true, 'travel.automatic': true };
    Object.assign(automatic.members[1], member);
    assert.deepEqual(stateScopeProblems(automatic, 'p1', { maxMembers: 5 }), [], `automatic transport binds ${JSON.stringify(member)}`);
    automatic.rules['travel.automatic'] = false;
    assert.deepEqual(stateScopeProblems(automatic, 'p1', { maxMembers: 5 }), [], 'explicit transport binds personal facts');
  }
  const challenge = structuredClone(state);
  challenge.rules = { ...challenge.rules, 'access.transport': true, 'travel.automatic': true };
  challenge.members[1].taskStatus = { x: { challengeCompleted: true } };
  assert.deepEqual(stateScopeProblems(challenge, 'p1', { maxMembers: 5 }), [], 'a challenge completion never reaches the closure');
});

class FakeCalculator extends EventEmitter {
  constructor(reply) {
    super();
    this.posted = []; this.terminated = 0; this.reply = reply;
    setImmediate(() => this.emit('message', { type: 'ready', coldSolverPack: 'missing' }));
  }
  postMessage(message) { this.posted.push(message); setImmediate(() => this.emit('message', { id: message.id, ...this.reply })); }
  terminate() { this.terminated++; this.emit('exit', 0); return Promise.resolve(0); }
}

test('pack publication runs once, after its delay, in a calculator of its own, and honours the kill switch', async t => {
  // Publication timers are unref'd so they never hold a server open; keep the
  // test's event loop alive while awaiting them.
  const keepAlive = setInterval(() => {}, 50);
  t.after(() => clearInterval(keepAlive));
  const started = [];
  const directory = path.resolve('warm-store');
  const publication = (options = {}) => createColdSolverPublication({ semantic: true }, { persistentDirectory: directory, delayMs: 5,
    start: data => { const calculator = new FakeCalculator(options.reply ?? { result: { published: true, reason: 'compiled' } }); started.push([data, calculator]); return calculator; }, ...options });

  // Ready messages without a missing pack, or outside cached mode, never publish.
  const quiet = publication();
  withMode(undefined, () => quiet.accept({ type: 'ready' }));
  withMode('0', () => quiet.accept({ type: 'ready', coldSolverPack: 'missing' }));
  withMode('1', () => quiet.accept({ type: 'ready', coldSolverPack: 'missing' }));
  assert.equal(quiet.status, 'idle');
  const disabled = publication({ enabled: false });
  withMode(undefined, () => disabled.accept({ type: 'ready', coldSolverPack: 'missing' }));
  assert.equal(disabled.status, 'disabled');
  assert.equal(publication({ persistentDirectory: undefined }).status, 'disabled', 'no warm store, no publication');

  let done, clock = 1000;
  let finished = new Promise(resolve => { done = resolve; });
  const once1 = publication({ now: () => clock, rearmCooldownMs: 60000, onSettled: value => done(value) });
  const message = { type: 'ready', coldSolverPack: 'missing' };
  withMode(undefined, () => { once1.accept(message); once1.accept({ type: 'ready', coldSolverPack: 'missing' }); });
  assert.equal(message.coldSolverPack, undefined, 'the flag is consumed');
  assert.equal(once1.status, 'scheduled');
  assert.equal(started.length, 0, 'nothing starts before the delay');
  assert.deepEqual(await finished, { published: true, reason: 'compiled' });
  assert.equal(once1.status, 'done');
  assert.equal(started.length, 1, 'one calculator');
  assert.deepEqual(started[0][0], { semantic: true }, 'the lane input is reused unchanged');
  assert.deepEqual(started[0][1].posted, [{ id: 1, type: 'cold-solver-pack' }]);
  assert.equal(started[0][1].terminated, 1, 'the calculator is retired');
  // Immediate duplicate missing signals within the cooldown do not republish.
  withMode(undefined, () => once1.accept({ type: 'ready', coldSolverPack: 'missing' }));
  assert.equal(once1.status, 'done');
  assert.equal(started.length, 1, 'no immediate second publication');
  assert.deepEqual(once1.coolingDown, ['false:false:false:false'], 'the miss waits for the cooldown');
  // After cooldown (e.g. normal 7-day warm-store expiry), a fresh missing signal re-arms.
  clock += 60000;
  finished = new Promise(resolve => { done = resolve; });
  withMode(undefined, () => once1.accept({ type: 'ready', coldSolverPack: 'missing' }));
  assert.equal(once1.status, 'scheduled');
  assert.deepEqual(once1.coolingDown, [], 'the elapsed cooldown timer is dropped');
  assert.deepEqual(await finished, { published: true, reason: 'compiled' });
  assert.equal(once1.status, 'done');
  assert.equal(started.length, 2, 'republished after expiry cooldown');

  // A failed publication (here a reported memory error) disables it for the
  // scheduler's lifetime.
  const warn = console.warn; console.warn = () => {};
  try {
    let failed;
    const settledFailure = new Promise(resolve => { failed = resolve; });
    const failing = publication({ reply: { error: { name: 'RangeError', message: 'out of memory' } }, onSettled: failed });
    withMode(undefined, () => failing.accept({ type: 'ready', coldSolverPack: 'missing' }));
    await settledFailure;
    assert.equal(failing.status, 'disabled');
    withMode(undefined, () => failing.accept({ type: 'ready', coldSolverPack: 'missing' }));
    assert.equal(failing.status, 'disabled');
  } finally { console.warn = warn; }

  // Closing before the delay starts nothing.
  const closing = publication({ delayMs: 50 });
  const before = started.length;
  withMode(undefined, () => closing.accept({ type: 'ready', coldSolverPack: 'missing' }));
  closing.cancel();
  await closing.clear();
  await new Promise(resolve => setTimeout(resolve, 80));
  assert.equal(started.length, before);
  assert.equal(closing.status, 'closed');

  // A stalled publisher hits its deadline, terminates the worker, and disables publication.
  const warn2 = console.warn; console.warn = () => {};
  try {
    let timedOut;
    const stalledDone = new Promise(resolve => { timedOut = resolve; });
    let stalledWorker;
    const stalled = createColdSolverPublication({ semantic: true }, {
      persistentDirectory: directory, delayMs: 1, deadlineMs: 40, onSettled: timedOut,
      start: () => {
        stalledWorker = new EventEmitter();
        stalledWorker.terminated = 0;
        stalledWorker.postMessage = () => {};
        stalledWorker.terminate = () => { stalledWorker.terminated++; stalledWorker.emit('exit', 0); return Promise.resolve(0); };
        setImmediate(() => stalledWorker.emit('message', { type: 'ready' }));
        return stalledWorker;
      },
    });
    withMode(undefined, () => stalled.accept({ type: 'ready', coldSolverPack: 'missing' }));
    await stalledDone;
    assert.equal(stalled.status, 'disabled');
    assert(stalledWorker.terminated >= 1, 'stalled publisher worker is terminated');
  } finally { console.warn = warn2; }

  // Pool-admitted publication honours maxCalculators: 1 (never launches a 2nd calculator
  // while foreground occupies the sole slot) and runs once the slot is idle.
  let poolWorkers = 0, releaseForeground;
  const pool = createCalculatorPool({
    limit: 1,
    workerFactory: () => {
      poolWorkers++;
      const w = new EventEmitter();
      w.postMessage = msg => {
        if (msg.type === 'evaluate') { releaseForeground = () => w.emit('message', { id: msg.id, result: { ok: true } }); return; }
        setImmediate(() => w.emit('message', { id: msg.id, result: { published: true, reason: 'compiled' } }));
      };
      w.terminate = () => { w.emit('exit', 0); return Promise.resolve(0); };
      setImmediate(() => w.emit('message', { type: 'ready', datasetDigest: 'd' }));
      return w;
    },
    workerData: () => ({}),
  });
  const fg = pool.createEndpoint(true);
  await once(fg, 'message');
  const fgDone = once(fg, 'message');
  fg.schedule(() => ({ interactive: true, pickerId: 'p1', priority: 0 }), () => fg.postMessage({ id: 1, type: 'evaluate', pickerId: 'p1' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(poolWorkers, 1);
  let poolPublished;
  const poolSettled = new Promise(resolve => { poolPublished = resolve; });
  const pooled = createColdSolverPublication({ semantic: true }, {
    persistentDirectory: directory, delayMs: 1, deadlineMs: 5000, onSettled: poolPublished,
    run: (msg, opts) => pool.runMaintenance(msg, opts),
  });
  withMode(undefined, () => pooled.accept({ type: 'ready', coldSolverPack: 'missing' }));
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(poolWorkers, 1, 'pool limit 1 prevents a second calculator while foreground is busy');
  releaseForeground();
  await fgDone;
  assert.deepEqual(await poolSettled, { published: true, reason: 'compiled' });
  assert.equal(poolWorkers, 1, 'publication reused the single pool slot');
  assert.equal(pooled.status, 'done');
  await pooled.clear();
  await pool.close();

  // Transient interactive preemption on a 1-slot pool reschedules publication instead of disabling it permanently.
  let yieldAttempts = 0;
  let releaseYieldedPack;
  const yieldPool = createCalculatorPool({
    limit: 1,
    workerFactory: () => {
      const w = new EventEmitter();
      w.postMessage = msg => {
        if (msg.type === 'cold-solver-pack') {
          yieldAttempts++;
          if (yieldAttempts === 1) { releaseYieldedPack = () => w.emit('message', { id: msg.id, result: { published: true, reason: 'compiled' } }); return; }
          setImmediate(() => w.emit('message', { id: msg.id, result: { published: true, reason: 'compiled' } }));
          return;
        }
        setImmediate(() => w.emit('message', { id: msg.id, result: { ok: true } }));
      };
      w.terminate = () => { w.emit('exit', 0); return Promise.resolve(0); };
      setImmediate(() => w.emit('message', { type: 'ready', datasetDigest: 'd' }));
      return w;
    },
    workerData: () => ({}),
  });
  const fgYield = yieldPool.createEndpoint(true);
  await once(fgYield, 'message');
  let yieldSettledValue;
  const yieldSettled = new Promise(resolve => { yieldSettledValue = resolve; });
  const yieldPub = createColdSolverPublication({ semantic: true }, {
    persistentDirectory: directory, delayMs: 5, deadlineMs: 5000, maxYieldRetries: 2, onSettled: yieldSettledValue,
    run: (msg, opts) => yieldPool.runMaintenance(msg, opts),
  });
  withMode(undefined, () => yieldPub.accept({ type: 'ready', coldSolverPack: 'missing' }));
  // Wait for first pack attempt to occupy the single slot, then preempt with interactive work.
  while (!releaseYieldedPack) await new Promise(resolve => setTimeout(resolve, 5));
  const fgYieldDone = once(fgYield, 'message');
  fgYield.schedule(() => ({ interactive: true, pickerId: 'p1', priority: 0 }), () => fgYield.postMessage({ id: 1, type: 'evaluate', pickerId: 'p1' }));
  await fgYieldDone;
  assert.deepEqual(await yieldSettled, { published: true, reason: 'compiled' });
  assert.equal(yieldAttempts, 2, 'yielded publication retried and succeeded after interactive preemption');
  assert.equal(yieldPub.status, 'done');
  await yieldPub.clear();
  await yieldPool.close();

  // Persistent transient yields are bounded by maxYieldRetries and then disable cleanly.
  const warnYield = console.warn; console.warn = () => {};
  try {
    let exhaustedRuns = 0, exhaustedResolve;
    const exhaustedDone = new Promise(resolve => { exhaustedResolve = resolve; });
    const exhaustedPub = createColdSolverPublication({ semantic: true }, {
      persistentDirectory: directory, delayMs: 2, deadlineMs: 5000, maxYieldRetries: 2, onSettled: exhaustedResolve,
      run: () => {
        exhaustedRuns++;
        return { promise: Promise.reject(Object.assign(new Error('yielded'), { code: 'MAINTENANCE_YIELDED' })), cancel() {} };
      },
    });
    withMode(undefined, () => exhaustedPub.accept({ type: 'ready', coldSolverPack: 'missing' }));
    await exhaustedDone;
    assert.equal(exhaustedRuns, 3, '1 initial attempt + 2 retries');
    assert.equal(exhaustedPub.status, 'disabled');
    await exhaustedPub.clear();
  } finally { console.warn = warnYield; }

  // In a two-slot pool, maintenance preserves a pre-existing warm advisory
  // calculator instead of retiring it, and retires only a slot created for maintenance.
  const twoSlotWorkers = [];
  const twoSlotPool = createCalculatorPool({
    limit: 2,
    workerFactory: (_data) => {
      const w = new EventEmitter();
      w.terminated = 0;
      w.postMessage = msg => {
        setImmediate(() => w.emit('message', { id: msg.id, result: { ok: true, published: true, reason: 'compiled' } }));
      };
      w.terminate = () => { w.terminated++; w.emit('exit', 0); return Promise.resolve(0); };
      setImmediate(() => w.emit('message', { type: 'ready', datasetDigest: 'd' }));
      twoSlotWorkers.push(w);
      return w;
    },
    workerData: () => ({}),
  });
  const adv = twoSlotPool.createEndpoint(false);
  await once(adv, 'message');
  const advDone = once(adv, 'message');
  adv.schedule(() => ({ interactive: true, pickerId: 'p1', priority: 0 }), () => adv.postMessage({ id: 1, type: 'predict', pickerId: 'p1' }));
  await advDone;
  assert.equal(twoSlotWorkers.length, 1);
  const warmAdv = twoSlotWorkers[0];
  const m1 = twoSlotPool.runMaintenance({ type: 'cold-solver-pack' }, { deadlineMs: 5000 });
  assert.deepEqual(await m1.promise, { ok: true, published: true, reason: 'compiled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(warmAdv.terminated, 0, 'pre-existing warm advisory calculator stays alive after maintenance');
  await twoSlotPool.close();

  // If a maintenance-allocated advisory slot serves regular interactive work
  // while starting, maintenance clears createdForMaintenance and keeps it alive.
  const raceWorkers = [];
  let releaseReady;
  const racePool = createCalculatorPool({
    limit: 2,
    workerFactory: () => {
      const w = new EventEmitter();
      w.terminated = 0;
      w.postMessage = msg => {
        setImmediate(() => w.emit('message', { id: msg.id, result: { ok: true, published: true, reason: 'compiled' } }));
      };
      w.terminate = () => { w.terminated++; w.emit('exit', 0); return Promise.resolve(0); };
      raceWorkers.push(w);
      if (raceWorkers.length === 1) setImmediate(() => w.emit('message', { type: 'ready', datasetDigest: 'd' }));
      else releaseReady = () => w.emit('message', { type: 'ready', datasetDigest: 'd' });
      return w;
    },
    workerData: () => ({}),
  });
  const fgRace = racePool.createEndpoint(true);
  await once(fgRace, 'message');
  const mRace = racePool.runMaintenance({ type: 'cold-solver-pack' }, { deadlineMs: 5000 });
  await new Promise(resolve => setImmediate(resolve));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(raceWorkers.length, 2, 'maintenance allocated an advisory slot');
  const advRace = racePool.createEndpoint(false);
  await once(advRace, 'message');
  const advRaceDone = once(advRace, 'message');
  advRace.schedule(() => ({ interactive: true, pickerId: 'p1', priority: 0 }), () => advRace.postMessage({ id: 1, type: 'predict', pickerId: 'p1' }));
  releaseReady();
  await advRaceDone;
  assert.deepEqual(await mRace.promise, { ok: true, published: true, reason: 'compiled' });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(raceWorkers[1].terminated, 0, 'slot that served interactive work is preserved after maintenance');
  await racePool.close();

  // Datasets without cacheWalking never report a missing pack or attempt publication.
  const noCacheEngine = createTaskEngine(native?.definitions ?? { chunks: {}, challenges: {}, items: {}, shops: {}, npcs: {}, monsters: {}, objects: {}, transport: {} }, {
    dataset: selectedDataset, cacheWalking: false,
    coldSolverCache: { namespace: 'a'.repeat(64), get: () => undefined, put: () => true },
  });
  assert.equal(withMode(undefined, () => noCacheEngine.coldSolverPackMissing()), false);
  assert.equal(withMode(undefined, () => noCacheEngine.publishColdSolverPack()).published, false);
});

// ---- pack cache on the native dataset -------------------------------------

function neutralProgress(state) {
  // Personal records the closure never reads (CLOSURE_NEUTRAL_FIELDS).
  for (const member of state.members) Object.assign(member, {
    achievementProgress: { [`${member.id}-achievement`]: { completed: true } }, itemProgress: { [`${member.id}-item`]: { obtained: true } },
    runeMetricsSync: { fetchedAt: '2026-01-01T00:00:00.000Z', runescapeName: 'Synthetic' }, originalPickerSync: { importedAt: '2026-01-01T00:00:00.000Z' },
  });
  return state;
}
// A realistic synthetic two-member save with personal progress: completed
// tasks, skill and quest progress, obtained equipment, a backlog, transport,
// Boosting and Multi Step. The pack binds them, with or without automatic travel.
function personalProgress(catalogue, size = 25, automatic = false, completionScope = 'any') {
  const state = neutralProgress(duo(size));
  state.rules = { ...state.rules, 'access.transport': true, 'travel.automatic': automatic, 'tasks.completion': completionScope };
  const quests = catalogue.filter(task => task.category === 'Quest').slice(0, 3);
  const skills = catalogue.filter(task => task.category === 'Skill').slice(0, 4).map(task => task.id);
  state.members[0].taskRules = { 'Multi Step Processing': true, Boosting: true };
  state.members[0].completedTasks = [quests[0].id, ...skills.slice(0, 2)];
  state.members[0].skillProgress = { Mining: { level: 30, xp: 13363, source: 'game-plugin', memberId: 'p1', fetchedAt: '2026-01-01T00:00:00.000Z' } };
  state.members[0].questProgress = {
    [quests[0].id]: { title: quests[0].label, source: 'game-plugin', memberId: 'p1', fetchedAt: '2026-01-01T00:00:00.000Z' },
  };
  state.members[0].obtainedEquipment = ['Bronze pickaxe'];
  state.members[1].completedTasks = [quests[1].id, ...skills.slice(2)];
  state.members[1].taskStatus = { [skills[3]]: { backlogged: true }, [quests[2].id]: { challengeCompleted: true } };
  return state;
}

test('compiled packs persist in the warm store and load in cached mode without compiling', { skip }, async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'rs3-cold-solver-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  // Production limits, except room for the extra namespaces this test files.
  const store = createWarmStore(path.join(directory, 'cold-solver'), { ...WARM_COLD_SOLVER_LIMITS, entries: 12, bytes: 6 * WARM_COLD_SOLVER_LIMITS.bytes });
  const cacheFor = namespace => ({ namespace, has: key => !!store.reference(key), get: key => store.get(key), put: (key, bytes) => store.put(key, bytes) });
  const namespace = 'c'.repeat(64), key = packCacheKey(namespace, 'false:false:false:false');
  const js = createTaskEngine(native.definitions, { dataset: selectedDataset });

  // Publication: the kill switch and force mode report nothing missing.
  let publisher = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: cacheFor(namespace) });
  assert.equal(withMode('0', () => publisher.coldSolverPackMissing()), false, 'kill switch');
  assert.equal(withMode('1', () => publisher.coldSolverPackMissing()), false, 'force mode compiles for itself');
  assert.equal(withMode(undefined, () => publisher.coldSolverPackMissing()), true);
  assert.equal(withMode('0', () => publisher.publishColdSolverPack()).published, false, 'kill switch');
  const published = withMode(undefined, () => publisher.publishColdSolverPack());
  assert.equal(published.published, true, JSON.stringify(published));
  assert(published.packBytes > 0 && published.gates > 0);
  assert(store.reference(key).bytes <= WARM_COLD_SOLVER_LIMITS.entryBytes);
  assert.equal(withMode(undefined, () => publisher.coldSolverPackMissing()), false);
  assert.equal(withMode(undefined, () => publisher.publishColdSolverPack()).reason, 'cached');
  assert.equal(counts(publisher).status, 'idle', 'publishing never loads the pack into the publisher');
  publisher = undefined;

  // A fresh engine loads the cached pack at preparation and never compiles.
  const cached = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: cacheFor(namespace) });
  withMode(undefined, () => cached.prepare({}));
  const ready = counts(cached);
  assert.equal(ready.status, 'ready', ready.status);
  assert.equal(ready.timings.source, 'cache');
  assert.equal(cached.coldSolverState().compiles, 0);
  const scenarios = {
    'raw-state access': duo(20),
    'closure-neutral personal records': (() => { const state = neutralProgress(duo(21)); state.members[0].taskAlternatives = { [js.catalogue[0].category]: { 1: js.catalogue[0].id } }; return state; })(),
    'transport, Boosting and Multi Step': (() => { const state = duo(22); state.rules = { ...state.rules, 'access.transport': true, 'travel.automatic': true }; state.members[0].taskRules = { 'Multi Step Processing': true, Boosting: true }; return state; })(),
  };
  for (const [label, state] of Object.entries(scenarios)) {
    const before = counts(cached);
    const expected = withMode('0', () => js.evaluate(state, 'p1'));
    const actual = withMode(undefined, () => cached.evaluate(state, 'p1'));
    assert.equal(counts(cached).accepted, before.accepted + 1, `${label}: proposal accepted`);
    assert.deepEqual(comparable(actual), comparable(expected), label);
  }
  // Realistic personal progress binds into the cached pack.
  {
    const state = personalProgress(js.catalogue), before = counts(cached);
    const expected = withMode('0', () => js.evaluate(state, 'p1'));
    const actual = withMode(undefined, () => cached.evaluate(state, 'p1'));
    assert.equal(counts(cached).accepted, before.accepted + 1, 'personal progress: proposal accepted');
    assert.deepEqual(comparable(actual), comparable(expected), 'personal progress');
  }
  // With automatic travel it binds too (automaticSeedFacts, reward mask).
  {
    const state = personalProgress(js.catalogue, 25, true), before = counts(cached);
    const expected = withMode('0', () => js.evaluate(state, 'p1'));
    const actual = withMode(undefined, () => cached.evaluate(state, 'p1'));
    assert.equal(counts(cached).accepted, before.accepted + 1, 'automatic personal progress: proposal accepted');
    assert.equal(counts(cached).outOfScope, before.outOfScope);
    assert.deepEqual(comparable(actual), comparable(expected), 'automatic personal progress');
  }

  // Force mode reuses the cached pack too.
  const forced = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: cacheFor(namespace) });
  withMode('1', () => forced.prepare({}));
  assert.deepEqual([counts(forced).status, counts(forced).timings.source, forced.coldSolverState().compiles], ['ready', 'cache', 0]);

  // Kill switch: a cached pack is never loaded or proposed.
  const off = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: cacheFor(namespace) });
  withMode('0', () => { off.prepare({}); off.evaluate(duo(20), 'p1'); });
  assert.deepEqual([counts(off).status, counts(off).proposed, off.coldSolverState().compiles], ['idle', 0, 0]);

  // Another namespace (dataset, sources, runtime or worker input) misses, and
  // cached mode keeps JS discovery without compiling.
  const otherNamespace = 'd'.repeat(64), otherKey = packCacheKey(otherNamespace, 'false:false:false:false');
  const other = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: cacheFor(otherNamespace) });
  const state = duo(18);
  const otherResult = withMode(undefined, () => { other.prepare({}); return other.evaluate(state, 'p1'); });
  assert.deepEqual([counts(other).status, counts(other).proposed, other.coldSolverState().compiles], ['missing', 0, 0]);
  assert.deepEqual(comparable(otherResult), comparable(withMode('0', () => js.evaluate(state, 'p1'))));
  // A pack published later is picked up by a later evaluation, without a restart.
  store.put(otherKey, encodePackEntry(otherKey, decodePackEntry(key, store.get(key))));
  await new Promise(resolve => setTimeout(resolve, 2100));
  withMode(undefined, () => other.evaluate(duo(19), 'p1'));
  assert.deepEqual([counts(other).status, counts(other).accepted, other.coldSolverState().compiles], ['ready', 1, 0]);

  // An entry stored under a key it is not bound to is refused.
  const movedNamespace = 'e'.repeat(64);
  store.put(packCacheKey(movedNamespace, 'false:false:false:false'), store.get(key));
  const misfiled = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: cacheFor(movedNamespace) });
  withMode(undefined, () => misfiled.prepare({}));
  assert.equal(counts(misfiled).status, 'missing');

  // A pack for another catalogue order fails closed as a retryable miss so
  // background publication can replace it and the running engine picks it up.
  const entry = decodePackEntry(key, store.get(key));
  const foreignNamespace = 'f'.repeat(64), foreignKey = packCacheKey(foreignNamespace, 'false:false:false:false');
  store.put(foreignKey, encodePackEntry(foreignKey, { ...entry, taskIds: [...entry.taskIds].reverse() }));
  const mismatched = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: cacheFor(foreignNamespace) });
  const mismatchedResult = withMode(undefined, () => { mismatched.prepare({}); return mismatched.evaluate(state, 'p1'); });
  assert.deepEqual([counts(mismatched).status, mismatched.coldSolverState().open, counts(mismatched).proposed], ['missing', true, 0]);
  assert.equal(withMode(undefined, () => mismatched.coldSolverPackMissing()), true, 'catalogue mismatch advertises missing');
  assert.deepEqual(comparable(mismatchedResult), comparable(otherResult));
  // Replacing the mismatched entry lets the already-running engine pick it up on recheck.
  store.put(foreignKey, encodePackEntry(foreignKey, entry));
  await new Promise(resolve => setTimeout(resolve, 2100));
  withMode(undefined, () => mismatched.evaluate(duo(20), 'p1'));
  assert.deepEqual([counts(mismatched).status, counts(mismatched).accepted], ['ready', 1]);

  // Checksum-valid entries with corrupt inner WASM pack bytes, tampered
  // binding.dim.items, tampered bindNames.transportAtoms, or empty tkI/tkF
  // sections all fail validation and advertise missing rather than cached.
  const aligned = new Uint8Array(entry.bytes.length); aligned.set(entry.bytes);
  const stripped = writePack({ ...readPack(aligned), tkI: new Int32Array(0), tkF: new Float64Array(0) }).bytes;
  for (const [label, nsChar, tampered] of [
    ['invalid inner pack bytes', '9', { ...entry, bytes: Uint8Array.of(0, 1, 2, 3) }],
    ['binding/pack items count mismatch', '8', { ...entry, binding: { ...entry.binding, dim: { ...entry.binding.dim, items: entry.binding.dim.items + 1 } } }],
    ['tampered transportAtoms', '7', { ...entry, bindNames: { ...entry.bindNames, transportAtoms: entry.bindNames.transportAtoms.slice(1) } }],
    ['empty tkI transport section', '6', { ...entry, bytes: stripped }],
  ]) {
    const ns = nsChar.repeat(64), k = packCacheKey(ns, 'false:false:false:false');
    store.put(k, encodePackEntry(k, tampered));
    const eng = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: cacheFor(ns) });
    assert.equal(withMode(undefined, () => eng.coldSolverPackMissing()), true, `${label} advertises missing`);
    withMode(undefined, () => eng.prepare({}));
    assert.deepEqual([counts(eng).status, eng.coldSolverState().compiles], ['missing', 0], `${label} stays retryable miss`);
    if (nsChar === '6') {
      const repaired = withMode(undefined, () => eng.publishColdSolverPack());
      assert.deepEqual([repaired.published, repaired.reason], [true, 'compiled']);
      assert.equal(withMode(undefined, () => eng.coldSolverPackMissing()), false);
    }
  }

  // A cached pack that does not fit the variant byte cap is refused, while a
  // cap equal to the deduplicated ledger charge admits it without double-counting.
  const exactCap = cached.retentionLedger().parsedBytes;
  const fitting = createTaskEngine(native.definitions, { dataset: selectedDataset, variantByteLimit: exactCap, coldSolverCache: cacheFor(namespace) });
  const fittingResult = withMode(undefined, () => fitting.evaluate(state, 'p1'));
  assert.deepEqual([counts(fitting).status, counts(fitting).accepted, fitting.coldSolverState().compiles], ['ready', 1, 0]);
  assert.deepEqual(comparable(fittingResult), comparable(otherResult));
  assert(fitting.retentionLedger().parsedBytes <= exactCap);

  withMode('0', () => js.prepare({}));
  const limit = js.retentionLedger().parsedBytes + 8 * 1024 * 1024;
  const capped = createTaskEngine(native.definitions, { dataset: selectedDataset, variantByteLimit: limit, coldSolverCache: cacheFor(namespace) });
  const cappedResult = withMode(undefined, () => capped.evaluate(state, 'p1'));
  assert.deepEqual([counts(capped).status, counts(capped).proposed, capped.coldSolverState().compiles], ['refused:memory-cap', 0, 0]);
  assert.deepEqual(comparable(cappedResult), comparable(otherResult));
  assert(capped.retentionLedger().parsedBytes <= limit);

  // Corruption: a flipped body byte fails the store checksum, is reported as
  // missing, and publishColdSolverPack replaces it rather than returning cached.
  const file = path.join(directory, 'cold-solver', `${key}.warm`);
  const corrupted = readFileSync(file); corrupted[corrupted.length - 1] ^= 0xff; writeFileSync(file, corrupted);
  assert.equal(store.get(key), undefined);
  const afterCorruption = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: cacheFor(namespace) });
  withMode(undefined, () => afterCorruption.prepare({}));
  assert.deepEqual([counts(afterCorruption).status, afterCorruption.coldSolverState().compiles], ['missing', 0]);
  assert.equal(withMode(undefined, () => afterCorruption.coldSolverPackMissing()), true, 'corrupt pack still advertises missing');
  const repaired = withMode(undefined, () => afterCorruption.publishColdSolverPack());
  assert.deepEqual([repaired.published, repaired.reason], [true, 'compiled']);
  const afterRepair = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: cacheFor(namespace) });
  withMode(undefined, () => afterRepair.prepare({}));
  assert.deepEqual([counts(afterRepair).status, afterRepair.coldSolverState().compiles], ['ready', 0]);
  assert(readdirSync(path.join(directory, 'cold-solver')).includes(`${key}.warm`));
});

test('a cached-mode worker reports a missing pack; a calculator publishes it and later workers load it with exact play, Why and How replies', { skip }, async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'rs3-cold-solver-worker-'));
  const workers = [];
  t.after(async () => { await Promise.all(workers.map(worker => worker.terminate())); rmSync(directory, { recursive: true, force: true }); });
  const publisher = await startWorker(undefined, { warmStoreDirectory: directory });
  workers.push(publisher);
  assert.equal(publisher.ready.coldSolverPack, 'missing');
  const published = await request(publisher, { type: 'cold-solver-pack' });
  assert.equal(published.result.published, true, JSON.stringify(published.result));
  assert.equal(published.result.state.variants['false:false:false:false'].status, 'idle', 'the publishing calculator does not load the pack');

  const offDir = mkdtempSync(path.join(tmpdir(), 'rs3-cold-solver-off-'));
  t.after(() => rmSync(offDir, { recursive: true, force: true }));
  const [off, cached] = await Promise.all([startWorker(false, { warmStoreDirectory: offDir }), startWorker(undefined, { warmStoreDirectory: directory })]);
  workers.push(off, cached);
  assert.equal(off.ready.coldSolverPack, undefined, 'off mode never advertises a missing pack');
  assert.equal(existsSync(path.join(offDir, 'cold-solver')), false, 'off mode never creates a cold-solver store');
  assert.equal(cached.ready.coldSolverPack, undefined, 'a cached pack is not reported missing');
  const neutral = neutralProgress(duo(25));
  neutral.members[0].taskRules = { 'Multi Step Processing': true };
  const catalogue = createTaskEngine(native.definitions, { dataset: selectedDataset }).catalogue;
  let revision = 0;
  for (const [label, state] of [
    ['neutral', neutral],
    ['personal any', personalProgress(catalogue, 25, false, 'any')],
    ['personal all', personalProgress(catalogue, 25, false, 'all')],
    ['personal personal', personalProgress(catalogue, 25, false, 'personal')],
  ]) {
    await Promise.all([off, cached].map(worker => request(worker, { type: 'prepare-rules', state: { revision, rules: state.rules }, revision })));
    revision++;
    let available;
    const views = label === 'neutral' || label === 'personal any' ? ['play-v1', 'full'] : ['play-v1'];
    // play-v1 first, then Why/How on its snapshot, then full and Why/How again.
    for (const view of views) {
      const message = { type: 'evaluate', state, memberId: 'p1', input: `cold-solver-cache-${label}-${view}`, resultTransport: 'json-shared-v1', resultView: view, duoProjection: true };
      const [expected, actual] = await Promise.all([request(off, message), request(cached, message)]);
      const keys = Object.keys(expected).filter(key => /JSON$/.test(key) && !/V2/.test(key));
      assert(keys.includes('playJSON'), view);
      const normalize = view === 'play-v1' ? withoutPlayCounters : withoutTimings;
      for (const key of keys) assert.deepEqual(normalize(JSON.parse(decoded(actual[key]))), normalize(JSON.parse(decoded(expected[key]))), `${label} ${view} ${key}`);
      available ??= JSON.parse(decoded(expected.playJSON)).tasks.find(task => task.status === 'available' && !task.hidden && task.category !== 'Collection');
      if (label === 'neutral' || label === 'personal any') {
        // Why and How read the snapshot this evaluation left behind.
        for (const type of ['why-task', 'how-task']) {
          const ask = { type, state, memberId: 'p1', input: `cold-solver-cache-${label}-${view}`, chunkId: available.id };
          const [left, right] = await Promise.all([request(off, ask), request(cached, ask)]);
          assert.deepEqual(withoutTimings(right.result), withoutTimings(left.result), `${label} ${view} ${type}`);
        }
      }
    }
  }
  const status = (await request(cached, { type: 'cold-solver-pack' })).result;
  assert.equal(status.reason, 'cached');
  const solver = status.state.variants['false:false:false:false'];
  assert.equal(solver.status, 'ready');
  assert.equal(solver.timings.source, 'cache');
  assert(solver.accepted >= 2, JSON.stringify(solver));
  assert(solver.playAccepted >= 2, JSON.stringify(solver));
  assert.equal(solver.outOfScope, 0, 'the personal save binds');
  assert.equal(status.state.compiles, 0, 'the lane never compiled');
});
