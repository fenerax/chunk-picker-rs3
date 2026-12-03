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
import { SECTIONS, DIM, writePack } from '../app/tasks/cold-solver/pack-format.mjs';
import { solverModule, instantiateSolver, wasmSolverEnabled, ST } from '../app/tasks/cold-solver/solver.mjs';
import { stateScopeProblems } from '../app/tasks/cold-solver/state-bind.mjs';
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
    taskReady: Int32Array.of(1), taskValid: Int32Array.of(1), taskFlags: Uint32Array.of(0), taskCat: Int32Array.of(0), taskLevel: Int32Array.of(0),
    taskQP: Float64Array.of(0), taskKudos: Float64Array.of(0), taskCS: Float64Array.of(0), taskSetPrio: Float64Array.of(0),
    xpOff: Int32Array.of(0, 0), taskSet: Int32Array.of(-1), taskPrimSel: Int32Array.of(-1),
    capF2P: Int32Array.of(99), capMem: Int32Array.of(99), initF2P: Int32Array.of(99), initMem: Int32Array.of(99),
    trainedGate: Int32Array.of(0), expTable: Float64Array.from({ length: 121 }, (_, k) => k * 100),
    itemEdgeOff: Int32Array.of(0), rowTokOff: Int32Array.of(0), tokNameOff: Int32Array.of(0), rowOutOff: Int32Array.of(0),
    rowDepOff: Int32Array.of(0), rowBoostOff: Int32Array.of(0), prodInOff: Int32Array.of(0, 0), taskObl: Int32Array.of(-1),
  }, overrides);
  return sections;
}
const blob = (header, tail = []) => {
  const bytes = new Uint8Array(32 + tail.length);
  new DataView(bytes.buffer).setInt32(0, 0, true);
  header.forEach((value, k) => new DataView(bytes.buffer).setInt32(4 * k, value, true));
  bytes.set(tail, 32);
  return bytes;
};

test('the solver module is validated before use and requires opt-in RS3_WASM_SOLVER=1', () => {
  assert.throws(() => solverModule(Buffer.from('not a module')));
  // A well-formed module without the solver ABI.
  assert.throws(() => solverModule(Uint8Array.of(0, 0x61, 0x73, 0x6d, 1, 0, 0, 0)), /lacks memory, cs_alloc/);
  const module = solverModule();
  assert.equal(solverModule(), module, 'the prebuilt module compiles once per process');
  assert.deepEqual(WebAssembly.Module.imports(module), []);
  assert.equal(wasmSolverEnabled({}), false);
  assert.equal(wasmSolverEnabled({ RS3_WASM_SOLVER: '1' }), true);
  assert.equal(wasmSolverEnabled({ RS3_WASM_SOLVER: '0' }), false);
  // Linux service runtimeEnvironment preserves opt-in RS3_WASM_SOLVER.
  const prev = process.env.RS3_WASM_SOLVER;
  process.env.RS3_WASM_SOLVER = '1';
  try {
    const env = runtimeEnvironment({ datasetId: 'duo-legacy' }, { probe: true });
    assert.equal(env.RS3_WASM_SOLVER, '1');
  } finally {
    if (prev === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = prev;
  }
});

const withSolver = (enabled, run) => {
  const before = process.env.RS3_WASM_SOLVER;
  process.env.RS3_WASM_SOLVER = enabled ? '1' : '0';
  try { return run(); } finally { if (before === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = before; }
};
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
  const { status, stats } = solver.solve(blob([0, 0, 0, 0, 0, 0, 0, 0]));
  assert.equal(status.length, 1);
  assert.equal(status[0] & (ST.READY | ST.VALID), ST.READY | ST.VALID);
  assert.equal(typeof stats.rounds, 'number');
  for (const [label, input] of [
    ['short header', new Uint8Array(12)],
    ['negative fire count', blob([0, 0, 0, 0, -1, 0, 0, 0])],
    ['literal count differs from the pack', blob([0, 0, 0, 0, 0, 3, 0, 0], [0, 0, 0])],
    ['truncated fire list', blob([0, 0, 0, 0, 2, 0, 0, 0], [0, 0, 0, 0])],
    ['fired gate outside the graph', blob([0, 0, 0, 0, 1, 0, 0, 0], [9, 0, 0, 0])],
    ['transport payload for a pack without tables', blob([0, 0, 0, 0, 0, 0, 0, 64])],
  ]) assert.throws(() => solver.solve(input), /input rejected/, label);
  assert.equal(solver.solve(blob([0, 0, 0, 0, 0, 0, 0, 0])).status[0] & ST.VALID, ST.VALID, 'a rejected input leaves the instance usable');
  solver.drop();
  assert.throws(() => solver.solve(blob([0, 0, 0, 0, 0, 0, 0, 0])), /released/);

  const corrupt = (edit) => { const bytes = good.slice(); edit(new DataView(bytes.buffer), bytes); return bytes; };
  for (const [label, bytes] of [
    ['empty', new Uint8Array(0)],
    ['wrong magic', corrupt(view => view.setUint32(0, 0, true))],
    ['wrong version', corrupt(view => view.setUint32(4, 99, true))],
    ['section count', corrupt(view => view.setUint32(8, 3, true))],
    ['truncated', good.slice(0, good.length - 8)],
    ['section type', corrupt(view => view.setUint32(16, 2, true))],
    ['gate index', writePack(minimalSections({ taskReady: Int32Array.of(7) })).bytes],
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

// The default catalogue variant carries the solver.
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

test('the WASM closure matches JS discovery on raw-state, transport, Boosting and Multi Step inputs', { skip }, () => {
  const js = createTaskEngine(native.definitions, { dataset: selectedDataset });
  const wasm = createTaskEngine(native.definitions, { dataset: selectedDataset });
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
    if (label === 'raw-state access') {
      assert(actual.tasks.some(task => task.category === 'Extra' && task.status === 'available'), 'Extra rows are part of the compared closure');
    }
    if (label === 'transport and automatic travel') assert(actual.metrics.coldSolver.baselines > 0, 'automatic travel solves transport-off baselines');
  }

  // Inputs outside the compiled scope keep JS discovery and its exact result.
  const outOfScope = {
    'six members': (() => {
      const state = createGroupState(Array.from({ length: 6 }, (_, k) => ({ id: `p${k + 1}`, name: `P${k + 1}` })));
      state.members.forEach((member, k) => { member.unlocked = region(['12850', '12854', '12342', '12853', '12851', '12597'][k], 4); });
      return state;
    })(),
    'a completed (forced) task': (() => { const state = duo(12); state.members[0].taskStatus = { [wasm.catalogue[0].id]: { challengeCompleted: true } }; return state; })(),
    'a primary override': (() => { const state = duo(12); state.members[0].primaryOverrides = { Mining: true }; return state; })(),
    'a skill guide catalogue variant': (() => { const state = duo(12); state.rules = { ...state.rules, [SKILL_GUIDE_TASKS_RULE]: true }; return state; })(),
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

async function startWorker(enabled) {
  const { definitions, world } = native;
  const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), {
    env: { ...process.env, RS3_WASM_SOLVER: enabled ? '1' : '0' },
    workerData: { definitions, datasetSelection: selectedDataset.workerSelection(), datasetDigest: selectedDataset.digest,
      playV2: true, datasetOptions: { reviewedOverlays: true }, preparedDatasetStages: preparedDefinitionStages(definitions),
      world: { chunks: world.chunks, areas: world.areas, surface: world.surface }, extraRules: [] },
  });
  for (;;) { const [message] = await once(worker, 'message'); if (message.type === 'ready') break; }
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
