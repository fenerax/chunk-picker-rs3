// @test full solo
// Phase 4 end-to-end latency: an automatic-transport baseline (the
// transport-off evaluation deriveAutomaticTransport reads for every member after
// each roll, task toggle and chunk prediction) may take the closure solver's
// proposal, verified by the same final projection JS discovery runs. Every
// baseline must equal JS discovery exactly (rows, access, items, training,
// diagnostics and processing), keep the ordinary solver counters untouched and
// never compile or load a pack by itself. All states are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions } from '../app/dataset-pipeline.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { COLD_SOLVER_DEFAULT_VARIANT } from '../app/tasks/cold-solver/pack-publication.mjs';

const TRANSPORT_BASELINE = Symbol.for('rs3.transportBaseline');
const AUTOMATIC = { 'access.transport': true, 'travel.automatic': true };
// value: '0', '1' or undefined (unset: cached mode).
const withMode = (value, run) => {
  const before = process.env.RS3_WASM_SOLVER;
  if (value === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = value;
  try { return run(); } finally { if (before === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = before; }
};
const withSolver = (enabled, run) => withMode(enabled ? '1' : '0', run);
// The options deriveAutomaticTransport passes (app/core/automatic-transport.mjs).
const baselineOptions = () => Object.defineProperty({ reuseEligibility: false }, TRANSPORT_BASELINE, { value: true });
const baselineState = state => ({ ...state, rules: { ...state.rules, 'travel.automatic': false, 'access.transport': false } });
// Everything a baseline publishes except its work counters and elapsed time,
// which no consumer reads; processing is non-enumerable on the result.
const published = result => JSON.parse(JSON.stringify({ ...result, metrics: undefined, processing: result.processing }));
const comparable = result => JSON.parse(JSON.stringify({ ...result, metrics: { ...result.metrics, elapsedMs: 0 } }));
const counts = engine => ({ accepted: 0, proposed: 0, rejected: 0, outOfScope: 0, failed: 0, playDeclined: 0,
  baselineAccepted: 0, baselineProposed: 0, baselineRejected: 0, baselineOutOfScope: 0, baselineFailed: 0,
  ...engine.coldSolverState().variants[COLD_SOLVER_DEFAULT_VARIANT] });
const observed = (memberId, level) => ({ level, xp: level * 1000, source: 'game-plugin', memberId, fetchedAt: '2026-01-01T00:00:00.000Z' });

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

function region(start, size) {
  const { world } = native, queue = [start], found = new Set();
  while (queue.length && found.size < size) {
    const chunk = queue.shift();
    if (found.has(chunk) || !world.surface.has(chunk)) continue;
    found.add(chunk); queue.push(...[...world.neighbors.get(chunk) ?? []].sort((a, b) => a - b));
  }
  return [...found];
}
function duo(size, rules = {}) {
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.members[0].unlocked = region('12850', size); state.members[1].unlocked = region('12854', size);
  state.rules = { ...state.rules, ...AUTOMATIC, ...rules };
  return state;
}

const entries = new Map();
const packCache = { namespace: '6'.repeat(64), get: key => entries.get(key), put: (key, bytes) => { entries.set(key, bytes); return true; } };
let engines;
const nativeEngines = () => engines ??= {
  js: createTaskEngine(native.definitions, { dataset: selectedDataset }),
  wasm: createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: packCache }),
};

// Owner and partner progress: completed quests and rows, observed levels,
// explicit transport facts, task rules and backlogs (all read by a baseline).
function withProgress(state) {
  const { js } = nativeEngines();
  const quests = js.catalogue.filter(task => task.category === 'Quest').slice(0, 6);
  const rows = category => js.catalogue.filter(task => task.category === category).slice(0, 4).map(task => task.id);
  state.tasks = quests.map(({ id, label, category }) => ({ id, label, category }));
  Object.assign(state.members[0], {
    completedTasks: [...quests.slice(0, 3).map(task => task.id), ...rows('Mining')],
    skillProgress: { Magic: observed('p1', 40), Mining: observed('p1', 30) },
    transportFacts: { levels: { Thieving: 20 }, currencies: { Coins: 10000 } },
    taskRules: { 'Multi Step Processing': true, Boosting: true },
  });
  Object.assign(state.members[1], {
    completedTasks: [...quests.slice(3, 6).map(task => task.id), ...rows('Smithing')],
    skillProgress: { Agility: observed('p2', 50), Woodcutting: observed('p2', 45) },
    taskStatus: Object.fromEntries(rows('Fishing').map(id => [id, { backlogged: true }])),
  });
  return state;
}

test('a transport baseline takes the verified solver proposal and equals JS discovery', { skip }, () => {
  const { js, wasm } = nativeEngines();
  // The pack is loaded by an ordinary evaluation, as a worker's prepare() does.
  withSolver(true, () => wasm.evaluate(duo(20, { 'access.transport': false, 'travel.automatic': false }), 'p1', { reuseEligibility: false }));
  const scenarios = {
    'F2P, shared access': [duo(25), ['p1', 'p2']],
    'members content, shared access': [duo(30, { 'content.f2p': false }), ['p1', 'p2']],
    'members content, unshared access': [duo(30, { 'content.f2p': false, 'access.shared': false }), ['p1']],
    'members content, both members progress': [withProgress(duo(30, { 'content.f2p': false })), ['p1', 'p2']],
    'F2P, both members progress, personal completion': [withProgress(duo(25, { 'tasks.completion': 'personal' })), ['p2']],
  };
  for (const [label, [state, members]] of Object.entries(scenarios)) {
    const input = baselineState(state);
    for (const memberId of members) {
      const name = `${label} ${memberId}`;
      const before = counts(wasm);
      const expected = withSolver(false, () => js.evaluate(input, memberId, baselineOptions()));
      const actual = withSolver(true, () => wasm.evaluate(input, memberId, baselineOptions()));
      const after = counts(wasm);
      assert.equal(after.baselineAccepted, before.baselineAccepted + 1, `${name}: baseline proposal accepted`);
      assert.deepEqual([after.accepted, after.proposed, after.rejected, after.outOfScope], [before.accepted, before.proposed, before.rejected, before.outOfScope],
        `${name}: ordinary solver counters are untouched`);
      assert.equal(actual.metrics.coldSolver?.transportBaseline, true, name);
      assert.equal(expected.metrics.coldSolver, undefined, name);
      assert.equal(actual.metrics.processingPasses, 1, name);
      assert.ok(actual.tasks.length > 0 && actual.items.length > 0, `${name}: a non-trivial baseline`);
      assert.deepEqual(published(actual), published(expected), name);
    }
  }
});

test('an automatic-transport evaluation with solver baselines equals JS discovery', { skip }, () => {
  const { js, wasm } = nativeEngines();
  const before = counts(wasm);
  for (const [label, state, memberId] of [
    ['F2P duo, shared access', withProgress(duo(25)), 'p1'],
    ['members duo, shared access', withProgress(duo(30, { 'content.f2p': false })), 'p2'],
  ]) {
    const stepBefore = counts(wasm);
    const expected = withSolver(false, () => js.evaluate(state, memberId, { reuseEligibility: false }));
    const actual = withSolver(true, () => wasm.evaluate(state, memberId, { reuseEligibility: false }));
    const stepAfter = counts(wasm);
    assert.equal(stepAfter.accepted, stepBefore.accepted + 1, `${label}: outer solver proposal accepted`);
    assert.ok(stepAfter.baselineAccepted > stepBefore.baselineAccepted, `${label}: nested baseline proposal accepted`);
    assert.ok(actual.metrics.coldSolver && !actual.metrics.coldSolver.transportBaseline, `${label}: outer solver telemetry recorded`);
    assert.deepEqual(comparable(actual), comparable(expected), label);
  }
  assert.ok(counts(wasm).baselineAccepted > before.baselineAccepted, 'automatic transport derived its baselines from accepted proposals');
});

test('a transport baseline never compiles or loads a pack and keeps JS without a loaded solver', { skip }, () => {
  const { js } = nativeEngines();
  const cold = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: { namespace: '7'.repeat(64), get: key => entries.get(key), put: () => false } });
  const input = baselineState(duo(20));
  for (const mode of ['1', undefined]) {
    const actual = withMode(mode, () => cold.evaluate(input, 'p1', baselineOptions()));
    const expected = withSolver(false, () => js.evaluate(input, 'p1', baselineOptions()));
    assert.deepEqual(published(actual), published(expected), `mode ${mode ?? 'cached'}`);
    assert.equal(actual.metrics.coldSolver, undefined, `mode ${mode ?? 'cached'}: no proposal`);
  }
  const state = cold.coldSolverState();
  assert.equal(state.compiles, 0, 'a baseline must not compile a pack');
  assert.equal(counts(cold).status, 'idle', 'a baseline must not load a pack');
  assert.equal(counts(cold).baselineProposed, 0);
});

test('an out-of-scope transport baseline keeps JS and counts only as a baseline', { skip }, () => {
  const { js, wasm } = nativeEngines();
  withSolver(true, () => wasm.evaluate(duo(20, { 'access.transport': false, 'travel.automatic': false }), 'p1', { reuseEligibility: false }));
  const state = baselineState(duo(20));
  state.members[1].unlocked = [...state.members[1].unlocked, '99999999'];
  const before = counts(wasm);
  const expected = withSolver(false, () => js.evaluate(state, 'p1', baselineOptions()));
  const actual = withSolver(true, () => wasm.evaluate(state, 'p1', baselineOptions()));
  const after = counts(wasm);
  assert.deepEqual(published(actual), published(expected));
  assert.equal(actual.metrics.coldSolver, undefined);
  assert.equal(after.baselineOutOfScope, before.baselineOutOfScope + 1);
  assert.deepEqual([after.outOfScope, after.baselineAccepted], [before.outOfScope, before.baselineAccepted]);
});

test('baseline isolation does not depend on caller options and bypasses playFastPath and eligibility cache', { skip }, () => {
  const { js, wasm } = nativeEngines();
  withSolver(true, () => wasm.evaluate(duo(20, { 'access.transport': false, 'travel.automatic': false }), 'p1', { reuseEligibility: false }));
  const input = baselineState(duo(20));
  const before = counts(wasm);
  // Caller omits reuseEligibility: false and passes playFastPath: true.
  const opts = Object.defineProperty({ playFastPath: true }, TRANSPORT_BASELINE, { value: true });
  const base = withSolver(true, () => wasm.evaluate(input, 'p1', opts));
  const afterBase = counts(wasm);
  assert.equal(afterBase.baselineAccepted, before.baselineAccepted + 1, 'baseline accepted');
  assert.equal(afterBase.playDeclined, before.playDeclined, 'baseline never enters playFastPath');
  assert.equal(base.metrics.coldSolver?.transportBaseline, true);
  // A subsequent ordinary evaluation must not hit a cached compact baseline.
  const fullActual = withSolver(true, () => wasm.evaluate(input, 'p1'));
  const fullExpected = withSolver(false, () => js.evaluate(input, 'p1'));
  assert.ok(fullActual.tasks.length > base.tasks.length, 'ordinary evaluation returns full task catalogue, not compact baseline');
  assert.equal(fullActual.metrics.coldSolver?.transportBaseline, undefined);
  assert.deepEqual(comparable(fullActual), comparable(fullExpected));
});

test('forced baseline rejection and baseline trap keep ordinary counters untouched and fall back to JS', () => {
  const synthDefs = {
    chunks: { '12854': { Spawn: { Flour: 1 } }, '12855': {} },
    walkableChunks: ['12854', '12855'],
    walkableChunksF2P: ['12854', '12855'],
    equipment: {},
    challenges: {
      Cooking: {
        'Cook A': { Level: 1, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] },
        'Cook B': { Level: 1, NoXp: true, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] },
      },
    },
  };
  const makeState = () => {
    const s = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
    s.members[0].unlocked = ['12854'];
    s.members[1].unlocked = ['12855'];
    s.rules = { ...s.rules, 'content.f2p': false, 'access.transport': false, 'travel.automatic': false };
    return s;
  };
  const engineOpts = { dataset: selectedDataset, cacheWalking: true, reviewedOverlays: false, retainedTaskCorrections: false, retainedUnsupportedCorrections: false, divinationTraining: false };
  // 1. NoXp duplicate output with unique IDs forces baseline rejection -> baselineRejected increments, ordinary rejected stays 0.
  const jsRej = createTaskEngine(synthDefs, engineOpts);
  const wasmRej = createTaskEngine(synthDefs, engineOpts);
  withSolver(true, () => wasmRej.prepare({}));
  const rejBefore = counts(wasmRej);
  const rejState = makeState();
  const rejExpected = withSolver(false, () => jsRej.evaluate(rejState, 'p1', baselineOptions()));
  const rejActual = withSolver(true, () => wasmRej.evaluate(rejState, 'p1', baselineOptions()));
  const rejAfter = counts(wasmRej);
  assert.deepEqual(published(rejActual), published(rejExpected), 'rejected baseline matches JS');
  assert.equal(rejActual.metrics.coldSolver, undefined);
  assert.equal(rejAfter.baselineRejected, rejBefore.baselineRejected + 1, 'baselineRejected incremented');
  assert.equal(rejAfter.baselineAccepted, rejBefore.baselineAccepted, 'baselineAccepted untouched');
  assert.equal(rejAfter.rejected, rejBefore.rejected, 'ordinary rejected untouched');

  // 2. A trap inside baseline solve releases the solver, records baselineFailed, leaves ordinary failed untouched, and falls back to JS.
  const cleanDefs = {
    chunks: { '12854': { Spawn: { Flour: 1 } }, '12855': {} },
    walkableChunks: ['12854', '12855'],
    walkableChunksF2P: ['12854', '12855'],
    equipment: {},
    challenges: {
      Cooking: { 'Cook A': { Level: 1, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] } },
    },
  };
  const jsTrap = createTaskEngine(cleanDefs, engineOpts);
  const wasmTrap = createTaskEngine(cleanDefs, engineOpts);
  withSolver(true, () => wasmTrap.prepare({}));
  const trapBefore = counts(wasmTrap);
  const trapState = makeState();
  // Trigger a throw specifically inside coldSolver.solve -> bindState (after scopeProblems passes).
  // projectedState clones members but keeps state.rules by reference, so a getter on rules reaches bindState.
  Object.defineProperty(trapState.rules, 'content.f2p', {
    enumerable: true,
    get() {
      if (new Error().stack?.includes('bindState')) throw new Error('synthetic baseline trap');
      return false;
    },
  });
  const trapExpected = withSolver(false, () => jsTrap.evaluate(makeState(), 'p1', baselineOptions()));
  const trapActual = withSolver(true, () => wasmTrap.evaluate(trapState, 'p1', baselineOptions()));
  const trapAfter = counts(wasmTrap);
  assert.deepEqual(published(trapActual), published(trapExpected), 'trapped baseline falls back to JS');
  assert.equal(trapActual.metrics.coldSolver, undefined);
  assert.equal(trapAfter.baselineFailed, trapBefore.baselineFailed + 1, 'baselineFailed incremented');
  assert.equal(trapAfter.failed, trapBefore.failed, 'ordinary failed untouched');
  assert.match(trapAfter.status, /^refused:trap:/);
});
