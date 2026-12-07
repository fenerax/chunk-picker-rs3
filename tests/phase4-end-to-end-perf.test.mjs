// @test full solo
// Phase 4 end-to-end latency: an automatic-transport baseline (the
// transport-off evaluation deriveAutomaticTransport reads for every member after
// each roll, task toggle and chunk prediction) may take the closure solver's
// proposal, verified by the same final projection JS discovery runs. Every
// baseline must equal JS discovery (rows, access, items, training, diagnostics
// and processing; `orderless` below lists the only orders a seeded baseline
// may change), keep the ordinary solver counters untouched and never compile
// or load a pack by itself. All states are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions } from '../app/dataset-pipeline.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { configureAutomaticTransport, deriveAutomaticTransport } from '../app/core/automatic-transport.mjs';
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
// Preserve Set iteration order (notably access.locations[key]) instead of
// letting JSON.stringify collapse Sets to {}.
const published = result => JSON.parse(JSON.stringify(
  { ...result, metrics: undefined, processing: result.processing },
  (_, value) => value instanceof Set ? [...value] : value,
));
// A baseline seeded with the solver's validity materializes sources in
// catalogue order instead of discovery order. Only these orders may differ:
// producer rows, each row's and item's source list (including nested
// sources[].locations arrays), processing.eligibleTaskIds (and multiTaskIds),
// access.objects, and both the keys and location sets of access.locations.
// deriveAutomaticTransport reads producer rows by id and item sources only
// through order-independent renewability checks, and never reads processing,
// access.objects or access.locations (docs/cold-solver.md, Transport
// baselines). Everything else, including item order, is identical.
const byJSON = list => [...list].sort((a, b) => { const x = JSON.stringify(a), y = JSON.stringify(b); return x < y ? -1 : x > y ? 1 : 0; });
const normalizeSource = source => Array.isArray(source?.locations) ? { ...source, locations: [...source.locations].sort() } : source;
const orderless = result => {
  const value = published(result);
  return { ...value,
    tasks: byJSON(value.tasks.map(task => ({ ...task, sources: byJSON(task.sources.map(normalizeSource)) }))),
    items: value.items.map(item => ({ ...item, sources: byJSON(item.sources.map(normalizeSource)) })),
    processing: value.processing ? { ...value.processing,
      eligibleTaskIds: [...(value.processing.eligibleTaskIds ?? [])].sort(),
      multiTaskIds: [...(value.processing.multiTaskIds ?? [])].sort() } : value.processing,
    access: { ...value.access, objects: [...value.access.objects].sort(),
      locations: Object.fromEntries(Object.entries(value.access.locations)
        .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
        .map(([key, locs]) => [key, Array.isArray(locs) ? [...locs].sort() : locs])) } };
};
const comparable = result => JSON.parse(JSON.stringify({ ...result, metrics: { ...result.metrics, elapsedMs: 0 } }));
const counts = engine => ({ accepted: 0, proposed: 0, rejected: 0, outOfScope: 0, failed: 0, playDeclined: 0,
  baselineAccepted: 0, baselineProposed: 0, baselineRejected: 0, baselineOutOfScope: 0, baselineFailed: 0,
  baselineSeeded: 0, baselineSeedDeclined: 0,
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
      assert.deepEqual([after.baselineSeeded, after.baselineSeedDeclined], [before.baselineSeeded + 1, before.baselineSeedDeclined],
        `${name}: the solver's validity seeds the baseline pass`);
      assert.equal(actual.metrics.coldSolver?.seededValidity, true, name);
      assert.deepEqual([after.accepted, after.proposed, after.rejected, after.outOfScope], [before.accepted, before.proposed, before.rejected, before.outOfScope],
        `${name}: ordinary solver counters are untouched`);
      assert.equal(actual.metrics.coldSolver?.transportBaseline, true, name);
      assert.equal(expected.metrics.coldSolver, undefined, name);
      assert.equal(actual.metrics.processingPasses, 1, name);
      assert.ok(actual.tasks.length > 0 && actual.items.length > 0, `${name}: a non-trivial baseline`);
      assert.deepEqual(orderless(actual), orderless(expected), name);
    }
  }
});

test('a declined validity seed reruns the unseeded baseline pass and equals JS discovery exactly', { skip }, () => {
  const { js, wasm } = nativeEngines();
  withSolver(true, () => wasm.evaluate(duo(20, { 'access.transport': false, 'travel.automatic': false }), 'p1', { reuseEligibility: false }));
  // Custom tasks are not catalogue rows: the seed declines before any pass.
  const input = baselineState(duo(25));
  input.tasks = [{ id: 'custom:synthetic', label: 'Synthetic custom task', category: 'Custom' }];
  const before = counts(wasm);
  const expected = withSolver(false, () => js.evaluate(input, 'p1', baselineOptions()));
  const actual = withSolver(true, () => wasm.evaluate(input, 'p1', baselineOptions()));
  const after = counts(wasm);
  assert.deepEqual([after.baselineAccepted, after.baselineSeeded, after.baselineSeedDeclined, after.baselineSeedDeclineReason],
    [before.baselineAccepted + 1, before.baselineSeeded, before.baselineSeedDeclined + 1, 'custom-tasks']);
  assert.equal(actual.metrics.coldSolver?.transportBaseline, true);
  assert.equal(actual.metrics.coldSolver?.seededValidity, undefined);
  assert.deepEqual(published(actual), published(expected));
});

test('a baseline seed declines a produced object that replaces an explicit source location', () => {
  // Producing Bench at 12855 replaces Object:Bench's 12854 location in JS
  // access, while the monotone solver keeps both (see the play fast path).
  const definitions = {
    chunks: { '12854': { Object: { Bench: 1 }, Spawn: { Plank: 1 } }, '12855': {} },
    walkableChunks: ['12854', '12855'], walkableChunksF2P: ['12854', '12855'], equipment: {},
    challenges: {
      Cooking: { 'Make token': { Level: 1, Items: ['Material'], Output: ['Token'], Chunks: ['12854'] } },
      Extra: {
        'Build bench': { Items: ['Plank'], Chunks: ['12855'], 'Output Object': 'Bench', Output: ['Material'] },
        'Use old bench': { Items: ['Token'], Objects: ['Bench'], SourceLocations: [{ field: 'Objects', name: 'Bench', locations: ['12854'] }] },
      },
    },
  };
  const engineOptions = { dataset: selectedDataset, cacheWalking: true, reviewedOverlays: false, retainedTaskCorrections: false, retainedUnsupportedCorrections: false, divinationTraining: false };
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.members[0].unlocked = ['12854', '12855']; state.members[1].unlocked = []; state.rules['content.f2p'] = false;
  const plain = createTaskEngine(definitions, engineOptions), solved = createTaskEngine(definitions, engineOptions);
  // An ordinary evaluation loads the solver the baseline borrows.
  withSolver(true, () => solved.evaluate(state, 'p1', { reuseEligibility: false }));
  const input = baselineState(state);
  const expected = withSolver(false, () => plain.evaluate(input, 'p1', baselineOptions()));
  const actual = withSolver(true, () => solved.evaluate(input, 'p1', baselineOptions()));
  const after = counts(solved);
  assert.deepEqual([after.baselineAccepted, after.baselineSeeded, after.baselineSeedDeclined, after.baselineSeedDeclineReason],
    [1, 0, 1, 'produced-object-location']);
  assert.deepEqual(published(actual), published(expected));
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

const derivedFacts = context => ({
  facts: context.facts,
  renewableBudget: context.renewableBudget,
  estimatedLevels: [...context.estimatedLevels].sort(),
  observedLevels: [...context.observedLevels].sort(),
  reachableLocations: [...context.reachableLocations].sort(),
  reachableBases: [...context.reachableBases].sort(),
  source: context.source,
  safeOrigin: context.safeOrigin,
});

test('a manually blocked Slayer dungeon area blocks the WASM entrance gate and grants no derived travel supplies', () => {
  const definitions = {
    chunks: {
      '12854': { NPC: { Morvran: 1 }, Shop: { 'Slayer Rewards': 1 }, Spawn: { Flour: 1 } },
      '12855': {},
    },
    walkableChunks: ['12854', '12855'],
    walkableChunksF2P: ['12854', '12855'],
    equipment: {},
    challenges: {
      Quest: {
        "Plague's End Complete the quest": { Chunks: ['12854'] },
      },
      Cooking: {
        'Bake bread': { Level: 1, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] },
      },
      Extra: {
        "Unlock the use of ferocious rings in Morvran's dungeon": {
          Shops: ['Slayer Rewards'],
          Category: ['Permanent Unlockables'],
          Output: ['Coins'],
          Chunks: ['12854'],
        },
      },
    },
  };
  const engineOpts = { dataset: selectedDataset, cacheWalking: true, reviewedOverlays: false, retainedTaskCorrections: false, retainedUnsupportedCorrections: false, divinationTraining: false };
  const makeState = blocked => {
    const s = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
    s.members[0].unlocked = ['12854'];
    s.members[1].unlocked = ['12855'];
    if (blocked) s.members[0].areaOverrides = { "Morvran's dungeon": false };
    s.rules = { ...s.rules, 'content.f2p': false, 'access.transport': true, 'travel.automatic': true };
    return s;
  };
  const jsEngine = createTaskEngine(definitions, engineOpts);
  const wasmEngine = createTaskEngine(definitions, engineOpts);
  withSolver(true, () => wasmEngine.prepare({}));

  // With Morvran's dungeon manually blocked, neither JS nor the seeded WASM baseline may grant Coins.
  const blockedState = makeState(true);
  const jsWorld = buildWorld(definitions, engineOpts);
  const wasmWorld = buildWorld(definitions, engineOpts);
  configureAutomaticTransport(jsWorld, { definitions, engine: jsEngine });
  configureAutomaticTransport(wasmWorld, { definitions, engine: wasmEngine });
  const expectedContext = withSolver(false, () => deriveAutomaticTransport(jsWorld, blockedState, 'p1'));
  const actualContext = withSolver(true, () => deriveAutomaticTransport(wasmWorld, blockedState, 'p1'));
  assert.equal(actualContext.baseline.metrics.coldSolver?.seededValidity, true, 'seeded baseline used');
  assert.equal(expectedContext.facts.currencies.coins, undefined, 'JS grants no coins when dungeon is blocked');
  assert.equal(actualContext.facts.currencies.coins, undefined, 'seeded WASM baseline grants no coins when dungeon is blocked');
  assert.equal(actualContext.facts.items.Coins, undefined);
  assert.deepEqual(derivedFacts(actualContext), derivedFacts(expectedContext));
  assert.deepEqual(orderless(actualContext.baseline), orderless(expectedContext.baseline));

  // Unblocked control: the same entrance opens and grants renewable Coins in both JS and WASM.
  const openState = makeState(false);
  const expectedOpen = withSolver(false, () => deriveAutomaticTransport(jsWorld, openState, 'p1'));
  const actualOpen = withSolver(true, () => deriveAutomaticTransport(wasmWorld, openState, 'p1'));
  assert.equal(actualOpen.baseline.metrics.coldSolver?.seededValidity, true);
  assert.equal(expectedOpen.facts.currencies.coins, 1e12, 'unblocked entrance grants renewable coins in JS');
  assert.equal(actualOpen.facts.currencies.coins, 1e12, 'unblocked entrance grants renewable coins in WASM');
  assert.deepEqual(derivedFacts(actualOpen), derivedFacts(expectedOpen));
});

test('reordered non-skill producers keep the same processing eligible set and identical derived automatic-transport facts', () => {
  // Discovery materializes Make early (pass 1) before Make late (pass 2, waiting on Seed),
  // whereas seeded validity materializes in catalogue order (Make late before Make early).
  // Both feed Ingredient -> Cook A (root Seed A) and Cook B (root Seed B), reversing
  // processing.eligibleTaskIds insertion order while keeping the exact set and derived facts.
  const definitions = {
    chunks: {
      '12854': { Spawn: { 'Seed A': 1, 'Seed B': 1, Trigger: 1 } },
      '12855': {},
    },
    walkableChunks: ['12854', '12855'],
    walkableChunksF2P: ['12854', '12855'],
    equipment: {},
    challenges: {
      Nonskill: {
        'Make late': { Items: ['Seed A', 'Gate'], Output: ['Ingredient'], Chunks: ['12854'] },
        'Make early': { Items: ['Seed B'], Output: ['Ingredient'], Chunks: ['12854'] },
      },
      Extra: {
        'Unlock gate': { Items: ['Trigger'], Output: ['Gate'], Chunks: ['12854'] },
      },
      Cooking: {
        'Cook A': { Level: 1, Priority: 2, Items: ['Ingredient'], Output: ['Meal A'], Chunks: ['12854'] },
        'Cook B': { Level: 1, Priority: 1, Items: ['Seed B'], Output: ['Meal B'], Chunks: ['12854'] },
      },
    },
  };
  const engineOpts = { dataset: selectedDataset, cacheWalking: true, reviewedOverlays: false, retainedTaskCorrections: false, retainedUnsupportedCorrections: false, divinationTraining: false };
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.members[0].unlocked = ['12854'];
  state.members[1].unlocked = ['12855'];
  state.rules = { ...state.rules, 'content.f2p': false, 'access.transport': true, 'travel.automatic': true };

  const jsEngine = createTaskEngine(definitions, engineOpts);
  const wasmEngine = createTaskEngine(definitions, engineOpts);
  withSolver(true, () => wasmEngine.prepare({}));
  const jsWorld = buildWorld(definitions, engineOpts);
  const wasmWorld = buildWorld(definitions, engineOpts);
  configureAutomaticTransport(jsWorld, { definitions, engine: jsEngine });
  configureAutomaticTransport(wasmWorld, { definitions, engine: wasmEngine });

  const expectedContext = withSolver(false, () => deriveAutomaticTransport(jsWorld, state, 'p1'));
  const actualContext = withSolver(true, () => deriveAutomaticTransport(wasmWorld, state, 'p1'));
  assert.equal(actualContext.baseline.metrics.coldSolver?.seededValidity, true);
  assert.notDeepEqual(
    actualContext.baseline.processing.eligibleTaskIds,
    expectedContext.baseline.processing.eligibleTaskIds,
    'fixture exercises reversed processing.eligibleTaskIds order',
  );
  assert.deepEqual(
    [...actualContext.baseline.processing.eligibleTaskIds].sort(),
    [...expectedContext.baseline.processing.eligibleTaskIds].sort(),
    'processing.eligibleTaskIds has the exact same set',
  );
  assert.deepEqual(orderless(actualContext.baseline), orderless(expectedContext.baseline));
  assert.deepEqual(derivedFacts(actualContext), derivedFacts(expectedContext));
});

test('non-string ClueTier does not match string Clue keys in WASM and grants no derived travel supplies', () => {
  const makeDefs = clueTier => ({
    chunks: {
      '12854': { Clue: { '1': 1 }, Spawn: { Flour: 1 } },
      '12855': {},
    },
    walkableChunks: ['12854', '12855'],
    walkableChunksF2P: ['12854', '12855'],
    equipment: {},
    challenges: {
      Cooking: { 'Bake bread': { Level: 1, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] } },
      Extra: { 'Clue payout': { ClueTier: clueTier, Output: ['Coins'], Chunks: ['12854'] } },
    },
  });
  const engineOpts = { dataset: selectedDataset, cacheWalking: true, reviewedOverlays: false, retainedTaskCorrections: false, retainedUnsupportedCorrections: false, divinationTraining: false };
  const makeState = () => {
    const s = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
    s.members[0].unlocked = ['12854'];
    s.members[1].unlocked = ['12855'];
    s.rules = { ...s.rules, 'content.f2p': false, 'access.transport': true, 'travel.automatic': true };
    return s;
  };
  for (const [label, clueTier, expectCoins] of [['numeric ClueTier: 1', 1, undefined], ['string ClueTier: "1"', '1', 1e12]]) {
    const definitions = makeDefs(clueTier);
    const jsEngine = createTaskEngine(definitions, engineOpts);
    const wasmEngine = createTaskEngine(definitions, engineOpts);
    withSolver(true, () => wasmEngine.prepare({}));
    const jsWorld = buildWorld(definitions, engineOpts);
    const wasmWorld = buildWorld(definitions, engineOpts);
    configureAutomaticTransport(jsWorld, { definitions, engine: jsEngine });
    configureAutomaticTransport(wasmWorld, { definitions, engine: wasmEngine });
    const state = makeState();
    const expectedContext = withSolver(false, () => deriveAutomaticTransport(jsWorld, state, 'p1'));
    const actualContext = withSolver(true, () => deriveAutomaticTransport(wasmWorld, state, 'p1'));
    assert.equal(actualContext.baseline.metrics.coldSolver?.seededValidity, true, `${label}: seeded baseline used`);
    assert.equal(expectedContext.facts.currencies.coins, expectCoins, `${label}: JS coins`);
    assert.equal(actualContext.facts.currencies.coins, expectCoins, `${label}: WASM coins`);
    assert.deepEqual(derivedFacts(actualContext), derivedFacts(expectedContext), label);
    assert.deepEqual(orderless(actualContext.baseline), orderless(expectedContext.baseline), label);
  }
});

test('produced objects reordering access.locations and sources[].locations keep identical sets and derived facts', () => {
  // Discovery materializes Build early (12855) before Build late (12854, waiting on Gate),
  // whereas seeded validity materializes in catalogue order (12854 before 12855).
  // Both access.locations['Object:Bench'] (Set) and Use bench's sources[].locations
  // reverse order while preserving identical sets and derived automatic-transport facts.
  const definitions = {
    chunks: {
      '12854': { Spawn: { Plank: 1, Trigger: 1 } },
      '12855': { Spawn: { Plank: 1 } },
    },
    walkableChunks: ['12854', '12855'],
    walkableChunksF2P: ['12854', '12855'],
    equipment: {},
    challenges: {
      Cooking: { 'Bake dummy': { Level: 1, Items: ['Plank'], Output: ['Dummy'], Chunks: ['12854'] } },
      Extra: {
        'Build late': { Items: ['Plank', 'Gate'], Chunks: ['12854'], 'Output Object': 'Bench' },
        'Build early': { Items: ['Plank'], Chunks: ['12855'], 'Output Object': 'Bench' },
        'Unlock gate': { Items: ['Trigger'], Output: ['Gate'], Chunks: ['12854'] },
        'Use bench': { Objects: ['Bench'], Output: ['Coins'], Chunks: ['12854'] },
      },
    },
  };
  const engineOpts = { dataset: selectedDataset, cacheWalking: true, reviewedOverlays: false, retainedTaskCorrections: false, retainedUnsupportedCorrections: false, divinationTraining: false };
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.members[0].unlocked = ['12854', '12855'];
  state.members[1].unlocked = [];
  state.rules = { ...state.rules, 'content.f2p': false, 'access.transport': true, 'travel.automatic': true };

  const jsEngine = createTaskEngine(definitions, engineOpts);
  const wasmEngine = createTaskEngine(definitions, engineOpts);
  withSolver(true, () => wasmEngine.prepare({}));
  const jsWorld = buildWorld(definitions, engineOpts);
  const wasmWorld = buildWorld(definitions, engineOpts);
  configureAutomaticTransport(jsWorld, { definitions, engine: jsEngine });
  configureAutomaticTransport(wasmWorld, { definitions, engine: wasmEngine });

  const expectedContext = withSolver(false, () => deriveAutomaticTransport(jsWorld, state, 'p1'));
  const actualContext = withSolver(true, () => deriveAutomaticTransport(wasmWorld, state, 'p1'));
  assert.equal(actualContext.baseline.metrics.coldSolver?.seededValidity, true);
  const expectedPub = published(expectedContext.baseline);
  const actualPub = published(actualContext.baseline);
  assert.deepEqual(expectedPub.access.locations['Object:Bench'], ['12855', '12854'], 'JS preserves discovery order in Set');
  assert.deepEqual(actualPub.access.locations['Object:Bench'], ['12854', '12855'], 'seeded baseline preserves catalogue order in Set');
  const expectedUse = expectedPub.tasks.find(t => t.id.endsWith('Use%20bench'));
  const actualUse = actualPub.tasks.find(t => t.id.endsWith('Use%20bench'));
  assert.deepEqual(expectedUse.sources.find(s => s.kind === 'objects' && s.name === 'Bench')?.locations, ['12855', '12854']);
  assert.deepEqual(actualUse.sources.find(s => s.kind === 'objects' && s.name === 'Bench')?.locations, ['12854', '12855']);
  assert.deepEqual(orderless(actualContext.baseline), orderless(expectedContext.baseline));
  assert.deepEqual(derivedFacts(actualContext), derivedFacts(expectedContext));
});
