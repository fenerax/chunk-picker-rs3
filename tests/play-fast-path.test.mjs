// @test full
// Play fast path (engine evaluate option playFastPath, worker compact play-v1
// replies): the closure solver's converged validity, obligation and
// availability seed one projection pass. Its play replies must match JS
// discovery exactly, its result must never become a full baseline, and every
// full-baseline worker caller must upgrade a play-only snapshot in place.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions, preparedDefinitionStages } from '../app/dataset-pipeline.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createEligibilityCache } from '../app/tasks/eligibility-cache.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { projectPlayTask } from '../app/play-view.mjs';
import { PLAY_V2_FIELDS, PLAY_V2_DIGEST } from '../app/play-v2-fields.mjs';
import { hydratePlayV2 } from '../app/play-v2-hydrate.mjs';
import { TASK_WORKER_RESOURCE_LIMITS } from '../app/tasks/worker-limits.mjs';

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
const skip = native ? false : 'needs the native cache-walking dataset';

const withMode = (value, run) => {
  const before = process.env.RS3_WASM_SOLVER;
  if (value === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = value;
  try { return run(); } finally { if (before === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = before; }
};
const withSolver = (enabled, run) => withMode(enabled ? '1' : '0', run);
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
function duo(size = 40) {
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.members[0].unlocked = region('12850', size); state.members[1].unlocked = region('12854', size);
  return state;
}
const observed = (memberId, level, xp) => ({ level, xp, source: 'game-plugin', memberId, fetchedAt: '2026-01-01T00:00:00.000Z' });
// Synthetic personal progress the pack binds: completions, backlog and
// challenge statuses, skill and quest progress, obtained equipment, explicit
// transport, Boosting, Multi Step and the Best in Slot display switch.
function personal(catalogue, { size = 40, scope = 'any', bis = true, automatic = false } = {}) {
  const state = duo(size);
  state.rules = { ...state.rules, 'access.transport': true, 'travel.automatic': automatic, 'tasks.completion': scope };
  const quests = catalogue.filter(task => task.category === 'Quest').slice(0, 4);
  const miningRows = catalogue.filter(task => task.category === 'Mining').slice(0, 3);
  const smithingRows = catalogue.filter(task => task.category === 'Smithing').slice(0, 3);
  const mining = miningRows.map(task => task.id);
  const smithing = smithingRows.map(task => task.id);
  state.tasks = [...quests, ...miningRows, ...smithingRows].map(({ id, label, category }) => ({ id, label, category }));
  state.members[0].taskRules = { 'Multi Step Processing': true, Boosting: true, 'Show Best in Slot Tasks': bis };
  state.members[0].completedTasks = [quests[0].id, quests[1].id, ...mining, ...smithing.slice(0, 2)];
  state.members[0].taskStatus = { [smithing[2]]: { backlogged: true }, [quests[3].id]: { challengeCompleted: true } };
  state.members[0].skillProgress = { Mining: observed('p1', 30, 13363), Fishing: observed('p1', 25, 7842), Magic: observed('p1', 20, 4470) };
  state.members[0].questProgress = { [quests[0].id]: { title: quests[0].label, source: 'game-plugin', memberId: 'p1', fetchedAt: '2026-01-01T00:00:00.000Z' } };
  state.members[0].obtainedEquipment = ['Bronze pickaxe', 'Iron pickaxe'];
  state.members[1].completedTasks = [quests[2].id];
  return state;
}

// Everything the play view and its worker stages read from an engine result.
// Source lists are compared as sets: a seeded pass discovers them in another
// order, and no play reply depends on that order (the worker test below
// compares the replies byte for byte).
// Each source with its keys sorted at every depth (nothing dropped, array order kept).
const canonical = value => Array.isArray(value) ? value.map(canonical)
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, canonical(value[key])])) : value;
const sourceSet = sources => (sources ?? []).map(source => JSON.stringify(canonical(source))).sort();
function playFacts(result) {
  return {
    rows: result.tasks.map(row => ({ ...projectPlayTask(row), detail: row.hidden ? null : row.blockers?.[0]?.detail ?? null, primaryMethod: row.primaryMethod,
      sourceEligible: row.sourceEligible, personalCompleted: row.personalCompleted, challengeSatisfied: row.challengeSatisfied,
      hiddenReasons: row.hiddenReasons, sources: row.hidden ? undefined : sourceSet(row.sources) })),
    items: result.items.map(item => [item.name, sourceSet(item.sources)]),
    access: result.access, obligationAccess: result.obligationAccess, bossGates: result.bossGates, partnerConnections: result.partnerConnections,
    ownItems: result.ownItems, ownItemOrigins: result.ownItemOrigins, training: result.training, points: result.points,
    houseStorage: result.houseStorage, effectiveSlayerLock: result.effectiveSlayerLock,
    processing: { ...result.processing, diagnostics: undefined },
    metrics: { availableCount: result.metrics.availableCount, unsupportedCount: result.metrics.unsupportedCount, catalogueCount: result.metrics.catalogueCount },
  };
}

const sharedPacks = new Map();
const sharedPackCache = { namespace: '1'.repeat(64), get: key => sharedPacks.get(key), put: (key, bytes) => { sharedPacks.set(key, bytes); return true; } };
let cachedCatalogue;
function nativeCatalogue() {
  if (!cachedCatalogue) cachedCatalogue = createTaskEngine(native.definitions, { dataset: selectedDataset }).catalogue;
  return cachedCatalogue;
}

test('the play fast path matches JS discovery on empty and personal saves and never enters the eligibility cache', { skip }, () => {
  const js = createTaskEngine(native.definitions, { dataset: selectedDataset });
  const wasm = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: sharedPackCache });
  withSolver(true, () => wasm.prepare({}));
  assert.equal(counts(wasm).status, 'ready');
  const catalogue = js.catalogue;
  const scenarios = {
    empty: duo(40),
    'personal any': personal(catalogue),
    'personal all, Best in Slot hidden': personal(catalogue, { scope: 'all', bis: false }),
    'personal personal': personal(catalogue, { scope: 'personal' }),
    // deriveAutomaticTransport binds too (automaticSeedFacts, reward mask).
    'personal any, automatic transport': personal(catalogue, { size: 30, automatic: true }),
  };
  for (const [label, state] of Object.entries(scenarios)) for (const memberId of ['p1', 'p2']) {
    const before = counts(wasm).playAccepted;
    const fast = withSolver(true, () => wasm.evaluate(state, memberId, { reuseEligibility: false, playFastPath: true }));
    const expected = withSolver(false, () => js.evaluate(state, memberId, { reuseEligibility: false }));
    assert.equal(counts(wasm).playAccepted, before + 1, `${label} ${memberId}: ${counts(wasm).playDeclineReason}`);
    assert.equal(fast.metrics.playOnly, true);
    assert.equal(Object.keys(fast.metrics).includes('playOnly'), false, 'playOnly is non-enumerable');
    assert.equal(fast.metrics.coldSolver.playFastPath, true);
    assert.equal(fast.tasks.length, expected.tasks.length);
    const actualFacts = playFacts(fast), expectedFacts = playFacts(expected);
    for (let i = 0; i < expectedFacts.rows.length; i++) {
      assert.deepEqual(actualFacts.rows[i], expectedFacts.rows[i], `${label} ${memberId} row ${i} (${expectedFacts.rows[i].id})`);
    }
    for (const key of Object.keys(expectedFacts)) {
      if (key === 'rows') continue;
      assert.deepEqual(actualFacts[key], expectedFacts[key], `${label} ${memberId} ${key}`);
    }
  }

  // Cache separation: a play-only result is never returned to a full caller;
  // a repeat play-fast-path call reuses its hot play-only proof (e.g. across
  // challenge ticks), and a full result already cached answers later fast calls.
  const state = personal(catalogue, { size: 41 });
  const first = withSolver(true, () => wasm.evaluate(state, 'p1', { playFastPath: true }));
  assert.equal(first.metrics.playOnly, true);
  assert.equal(first.metrics.eligibilityCacheHit, false);
  const tickedState = { ...state, members: state.members.map(m => m.id === 'p1'
    ? { ...m, taskStatus: { ...m.taskStatus, [catalogue[0].id]: { challengeCompleted: true } } } : m) };
  const tickedFast = withSolver(true, () => wasm.evaluate(tickedState, 'p1', { playFastPath: true }));
  assert.equal(tickedFast.metrics.playOnly, true);
  assert.equal(tickedFast.metrics.eligibilityCacheHit, true, 'closure-neutral challenge tick reuses hot play-only eligibility');
  const custom = { ...state, tasks: [...state.tasks, { id: 'custom:added', label: 'Added goal', category: 'Custom' }] };
  const declined = withSolver(true, () => wasm.evaluate(custom, 'p1', { playFastPath: true }));
  assert.equal(declined.metrics.playOnly, undefined, 'a warm play proof cannot bypass the custom task fallback');
  assert.equal(counts(wasm).playDeclineReason, 'custom-tasks');
  const undone = withSolver(true, () => wasm.evaluate(state, 'p1', { playFastPath: true }));
  assert.equal(undone.metrics.playOnly, true);
  assert.equal(undone.metrics.eligibilityCacheHit, true);
  const full = withSolver(true, () => wasm.evaluate(state, 'p1'));
  assert.equal(full.metrics.playOnly, undefined, 'a full caller never receives the play-only result');
  assert.equal(full.metrics.eligibilityCacheHit, false);
  const reused = withSolver(true, () => wasm.evaluate(state, 'p1', { playFastPath: true }));
  assert.equal(reused.metrics.playOnly, undefined);
  assert.equal(reused.metrics.eligibilityCacheHit, true, 'the fast option shares the full cache key');
  assert.equal(wasm.eligibilityProofKey(state, 'p1', { playFastPath: true }), wasm.eligibilityProofKey(state, 'p1', {}));
  assert.equal(wasm.eligibilityProofKey(state, 'p1', { playFastPath: true }), wasm.eligibilityProofKey(state, 'p1'));

  // Non-boolean truthy playFastPath never takes the fast path, and the
  // eligibility cache refuses to retain or export any playOnly result directly.
  const otherState = personal(catalogue, { size: 42 });
  const nonBoolean = withSolver(true, () => wasm.evaluate(otherState, 'p1', { playFastPath: 1 }));
  assert.equal(nonBoolean.metrics.playOnly, undefined, 'non-boolean playFastPath is ignored');
  const follow = withSolver(true, () => wasm.evaluate(otherState, 'p1'));
  assert.equal(follow.metrics.playOnly, undefined);
  assert.equal(follow.metrics.eligibilityCacheHit, true);

  const cache = createEligibilityCache();
  let calls = 0;
  const fakePlayOnly = () => {
    calls++;
    const metrics = { elapsedMs: 1 };
    Object.defineProperty(metrics, 'playOnly', { value: true, configurable: true });
    return { tasks: [], metrics };
  };
  const firstDirect = cache.evaluate(otherState, 'p1', undefined, fakePlayOnly);
  assert.equal(firstDirect.metrics.playOnly, true);
  assert.equal(firstDirect.metrics.eligibilityCacheHit, false);
  const secondDirect = cache.evaluate(otherState, 'p1', undefined, fakePlayOnly);
  assert.equal(secondDirect.metrics.eligibilityCacheHit, false, 'playOnly result was never retained');
  assert.equal(calls, 2);
});

test('the play fast path fails closed to the full JS result', { skip }, () => {
  const js = createTaskEngine(native.definitions, { dataset: selectedDataset });
  const wasm = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: sharedPackCache });
  withSolver(true, () => wasm.prepare({}));
  const check = (label, state, reason) => {
    const before = counts(wasm);
    const actual = withSolver(true, () => wasm.evaluate(state, 'p1', { reuseEligibility: false, playFastPath: true }));
    const expected = withSolver(false, () => js.evaluate(state, 'p1', { reuseEligibility: false }));
    assert.equal(actual.metrics.playOnly, undefined, label);
    assert.equal(counts(wasm).playAccepted, before.playAccepted, label);
    if (reason) assert.equal(counts(wasm).playDeclineReason, reason, label);
    const exact = result => JSON.parse(JSON.stringify({ ...result, metrics: { ...result.metrics, elapsedMs: 0 } }));
    assert.deepEqual(exact(actual), exact(expected), label);
  };
  // Custom tasks are not catalogue rows; the full path owns them.
  const custom = duo(30);
  custom.tasks = [{ id: 'custom:synthetic', label: 'Synthetic custom task', category: 'Custom' }];
  check('custom tasks', custom, 'custom-tasks');

  // Small synthetic catalogues: a NoXp duplicate output with unique ids is
  // never proposed; duplicate PickerIds decline the fast path.
  const engineOptions = { dataset: selectedDataset, cacheWalking: true, reviewedOverlays: false, retainedTaskCorrections: false, retainedUnsupportedCorrections: false, divinationTraining: false };
  const definitions = cooking => ({ chunks: { '12854': { Spawn: { Flour: 1 } }, '12855': {} }, walkableChunks: ['12854', '12855'],
    walkableChunksF2P: ['12854', '12855'], equipment: {}, challenges: { Cooking: cooking } });
  const small = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  small.members[0].unlocked = ['12854']; small.members[1].unlocked = ['12855']; small.rules['content.f2p'] = false;
  for (const [label, cooking, reason] of [
    ['NoXp duplicate output', { 'Cook A': { Level: 1, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] },
      'Cook B': { Level: 1, NoXp: true, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] } }],
    ['duplicate PickerId', { 'Cook A': { PickerId: 'rs3:task:dup-cook', Level: 1, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] },
      'Cook B': { PickerId: 'rs3:task:dup-cook', Level: 1, NoXp: true, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] } }, 'duplicate-ids'],
  ]) {
    const plain = createTaskEngine(definitions(cooking), engineOptions), solved = createTaskEngine(definitions(cooking), engineOptions);
    const expected = withSolver(false, () => plain.evaluate(small, 'p1'));
    const actual = withSolver(true, () => solved.evaluate(small, 'p1', { playFastPath: true }));
    assert.equal(actual.metrics.playOnly, undefined, label);
    if (reason) assert.equal(counts(solved).playDeclineReason, reason, label);
    const exact = result => JSON.parse(JSON.stringify({ ...result, metrics: { ...result.metrics, elapsedMs: 0 } }));
    assert.deepEqual(exact(actual), exact(expected), label);
  }

  // Produced object replacing an explicit SourceLocations location: the full
  // engine replaces Object:Bench's location with 12855, blocking and hiding
  // the later task that requires Bench at 12854. Fast play must decline.
  const benchDefs = {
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
  const benchState = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  benchState.members[0].unlocked = ['12854', '12855']; benchState.members[1].unlocked = []; benchState.rules['content.f2p'] = false;
  const plainBench = createTaskEngine(benchDefs, engineOptions), solvedBench = createTaskEngine(benchDefs, engineOptions);
  const expectedBench = withSolver(false, () => plainBench.evaluate(benchState, 'p1'));
  const actualBench = withSolver(true, () => solvedBench.evaluate(benchState, 'p1', { playFastPath: true }));
  assert.equal(actualBench.metrics.playOnly, undefined, 'produced-object-location declines fast play');
  assert.equal(counts(solvedBench).playDeclineReason, 'produced-object-location');
  const expectedOld = expectedBench.tasks.find(row => row.label === 'Use old bench');
  const actualOld = actualBench.tasks.find(row => row.label === 'Use old bench');
  assert.equal(expectedOld.status, 'blocked');
  assert.equal(actualOld.status, 'blocked');
  assert.equal(actualOld.obligation, expectedOld.obligation);
  const exact = result => JSON.parse(JSON.stringify({ ...result, metrics: { ...result.metrics, elapsedMs: 0 } }));
  assert.deepEqual(exact(actualBench), exact(expectedBench), 'produced-object-location matches JS discovery');
});

// ---- worker replies -----------------------------------------------------

async function startWorker(enabled) {
  const { definitions, world } = native;
  const env = { ...process.env, RS3_WASM_SOLVER: enabled ? '1' : '0', RS3_PLAY_V2_LATE_MS: '600000',
    // How's proof depends on finishing inside its wall-clock budget; the
    // play-only side evaluates eligibility cold, so a loaded runner can exhaust
    // the 20 s default and export a budget gap instead of the exact proof.
    RS3_HOW_BUDGET_MS: '600000' };
  const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), {
    env,
    resourceLimits: TASK_WORKER_RESOURCE_LIMITS,
    workerData: { definitions, datasetSelection: selectedDataset.workerSelection(), datasetDigest: selectedDataset.digest,
      playV2: true, publishTaskCatalogue: true, datasetOptions: { reviewedOverlays: true }, preparedDatasetStages: preparedDefinitionStages(definitions),
      world: { chunks: world.chunks, areas: world.areas, surface: world.surface }, extraRules: [] },
  });
  // The compact catalogue this worker encodes play-v2 twins against.
  worker.on('message', message => { if (message.type === 'task-catalogue') worker.taskCatalogue = JSON.parse(decoded(message.bytes)); });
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
// Timings differ by run. The four discovery counters (passes, checks,
// dependencyChecks, accessPasses) describe the work done, which the fast
// path skips; no view reads them.
const COUNTERS = new Set(['passes', 'checks', 'dependencyChecks', 'accessPasses']);
const OPTIONAL_COMPACT_KEYS = new Set([...Object.values(PLAY_V2_FIELDS), PLAY_V2_DIGEST, 'gzipJSONPrefixes', 'gzipJSONPrefixMetadata']);
function canonicalDigest(value, counters = true, { ignoreCompact = false, ignoreBaselineHit = false } = {}) {
  const hash = createHash('sha256');
  const write = node => {
    if (node instanceof SharedArrayBuffer || ArrayBuffer.isView(node) || node instanceof ArrayBuffer) {
      const text = decoded(node);
      try { write(JSON.parse(text)); return; } catch { hash.update(JSON.stringify(Buffer.from(node).toString('base64'))); return; }
    }
    if (node === null || typeof node !== 'object') { hash.update(JSON.stringify(node) ?? 'null'); return; }
    if (Array.isArray(node)) {
      hash.update('[');
      for (let i = 0; i < node.length; i++) { if (i) hash.update(','); write(node[i]); }
      hash.update(']');
      return;
    }
    hash.update('{');
    const keys = Object.keys(node).sort();
    let first = true;
    for (const key of keys) {
      if (/(^|[a-z])(Ms|elapsedMs)$/.test(key) || (ignoreCompact && OPTIONAL_COMPACT_KEYS.has(key)) || (ignoreBaselineHit && (key === 'baselineHit' || key === 'baselineEvaluations')) || counters && COUNTERS.has(key)) continue;
      const v = node[key];
      if (v === undefined) continue;
      if (!first) hash.update(',');
      first = false;
      hash.update(JSON.stringify(key)); hash.update(':'); write(v);
    }
    hash.update('}');
  };
  write(value);
  return hash.digest('hex');
}
const solverState = async worker => (await request(worker, { type: 'cold-solver-pack' })).result.state.variants['false:false:false:false'];

test('compact play-v1 replies match with the fast path; every full-baseline caller upgrades the play-only snapshot', { skip }, async t => {
  const catalogue = nativeCatalogue();
  const replyBody = ({ id: _id, ...rest }) => rest;
  // The partner's pre-cached bytes are its compact play reply, computed on the
  // play fast path like any live play-v1 reply: only work counters may differ.
  const followUpBody = reply => reply.partnerUnlockReuse
    ? { ...replyBody(reply), partnerUnlockReuse: canonicalDigest(reply.partnerUnlockReuse, true, { ignoreCompact: true }) } : replyBody(reply);
  const decodeJSON = reply => Object.fromEntries(Object.entries(reply).filter(([key]) => /JSON$/.test(key)).map(([key, value]) => [key, JSON.parse(decoded(value))]));
  const scenarios = [
    ['empty', { ...duo(40), revision: 0 }],
    ['personal', { ...personal(catalogue), revision: 1 }],
    ['personal all, Best in Slot hidden', { ...personal(catalogue, { scope: 'all', bis: false }), revision: 2 }],
    ['personal personal', { ...personal(catalogue, { scope: 'personal' }), revision: 3 }],
  ];
  const followUpState = { ...personal(catalogue), revision: 4 };
  const neighbour = region('12850', 41).at(-1);
  const followUps = [
    ['why', { type: 'why-task' }, false],
    ['how', { type: 'how-task' }, false],
    ['full', { type: 'evaluate', resultTransport: 'json-shared-v1', resultView: 'full', duoProjection: true }, true],
    ['predict', { type: 'predict', chunkId: neighbour }, false],
    ['sandbox', { type: 'sandbox', chunkId: { changes: { unlockChunks: [neighbour] }, planningChunkId: neighbour } }, false],
    ['planning', { type: 'chunk-planning', chunkId: '12850' }, false],
    ['area', { type: 'area-check', chunkId: { chunkIds: [neighbour], asMembers: false } }, false],
    ['death', { type: 'death-estimates', chunkIds: [neighbour] }, false],
  ];
  const playMsg = (state, memberId, input, pickerId = 'legacy-shared') => ({ type: 'evaluate', pickerId, state, memberId, input, resultTransport: 'json-shared-v1', resultView: 'play-v1', duoProjection: true, duoSidebarProjection: true });

  // Run the JS baseline worker first and terminate it before starting the
  // WASM worker so the test only holds one full-dataset worker at a time.
  // The JS baseline produces a complete snapshot on its first follow-up call,
  // so every follow-up caller on `off` can share that baseline while `on`
  // starts each follow-up from an isolated play-only snapshot.
  const expectedPlay = new Map();
  const expectedFollowUp = new Map();
  let followUpExpectedPlay;
  let subjectId;
  let expectedResident;
  let expectedMissing;
  {
    const off = await startWorker(false);
    try {
      for (const [label, state] of scenarios) {
        await request(off, { type: 'prepare-rules', state: { revision: state.revision, rules: state.rules }, revision: state.revision });
        for (const memberId of ['p1', 'p2']) {
          const input = `${label}-${memberId}`;
          const reply = await request(off, playMsg(state, memberId, input));
          const keys = Object.keys(reply).filter(key => /JSON$/.test(key)).sort();
          assert(keys.includes('playJSON') && keys.includes('duoJSON') && keys.includes('duoSidebarJSON'), input);
          expectedPlay.set(input, { keys, digests: Object.fromEntries(keys.map(k => [k, canonicalDigest(JSON.parse(decoded(reply[k])))])) });
        }
      }
      await request(off, { type: 'prepare-rules', state: { revision: followUpState.revision, rules: followUpState.rules }, revision: followUpState.revision });
      const baseInput = 'follow-up-base';
      const basePlayReply = await request(off, playMsg(followUpState, 'p1', baseInput, baseInput));
      const basePlayJSON = JSON.parse(decoded(basePlayReply.playJSON));
      const baseKeys = Object.keys(basePlayReply).filter(key => /JSON$/.test(key)).sort();
      followUpExpectedPlay = { keys: baseKeys, digests: Object.fromEntries(baseKeys.map(k => [k, canonicalDigest(JSON.parse(decoded(basePlayReply[k])))])) };
      subjectId = basePlayJSON.tasks.find(task => task.status === 'available' && !task.hidden && task.category !== 'Collection').id;
      for (const [name, message, isJson] of followUps) {
        const ask = message.type === 'why-task' || message.type === 'how-task' ? { ...message, chunkId: subjectId } : message;
        const reply = await request(off, { pickerId: baseInput, state: followUpState, memberId: 'p1', input: baseInput, ...ask });
        if (message.type === 'why-task') assert.notEqual(reply.result.unavailable, true, 'Why evidence is exact, not unavailable');
        const hasBaselineHit = message.type === 'sandbox' || message.type === 'area-check' || message.type === 'death-estimates';
        if (hasBaselineHit) assert.equal(reply.result.cache.baselineHit, true, `${name} off baselineHit`);
        if (message.type === 'death-estimates') assert.equal(reply.result.cache.baselineEvaluations, 0, `${name} off baselineEvaluations`);
        expectedFollowUp.set(name, canonicalDigest(isJson ? decodeJSON(reply) : followUpBody(reply), false, {
          ignoreCompact: message.type === 'predict',
          ignoreBaselineHit: hasBaselineHit,
        }));
      }
      expectedResident = canonicalDigest(replyBody(await request(off, { pickerId: baseInput, state: followUpState, memberId: 'p1', input: baseInput, type: 'chunk-planning', chunkId: '12850' })), false);
      const missingReply = await request(off, { pickerId: 'follow-up-none', state: followUpState, memberId: 'p1', input: 'follow-up-none', type: 'why-task', chunkId: catalogue[0].id });
      assert.equal(missingReply.result.unavailable, true);
      expectedMissing = canonicalDigest(replyBody(missingReply), false);
    } finally {
      await off.terminate();
    }
  }

  const on = await startWorker(true);
  t.after(() => on.terminate());
  const checkPlay = async (state, memberId, input, exp, pickerId = 'legacy-shared', { expectCached = false } = {}) => {
    const before = (await solverState(on)).playAccepted ?? 0;
    const reply = await request(on, playMsg(state, memberId, input, pickerId));
    assert.equal((await solverState(on)).playAccepted, expectCached ? before : before + 1, `${input} ${expectCached ? 'reused hot play-only cache' : 'took the fast path'}`);
    const keys = Object.keys(reply).filter(key => /JSON$/.test(key)).sort();
    assert(keys.includes('playJSON') && keys.includes('duoJSON') && keys.includes('duoSidebarJSON'), input);
    for (const key of ['playJSON', 'duoJSON', 'duoSidebarJSON']) {
      assert.equal(canonicalDigest(JSON.parse(decoded(reply[key]))), exp.digests[key], `${input} ${key}`);
    }
    for (const key of keys) if (key in exp.digests && !['playJSON', 'duoJSON', 'duoSidebarJSON'].includes(key)) {
      assert.equal(canonicalDigest(JSON.parse(decoded(reply[key]))), exp.digests[key], `${input} ${key}`);
    }
  };
  for (const [label, state] of scenarios) {
    await request(on, { type: 'prepare-rules', state: { revision: state.revision, rules: state.rules }, revision: state.revision });
    for (const memberId of ['p1', 'p2']) {
      const exp = expectedPlay.get(`${label}-${memberId}`);
      await checkPlay(state, memberId, `${label}-${memberId}-0`, exp);
      if (label === 'personal' && memberId === 'p1') await checkPlay(state, memberId, `${label}-${memberId}-1`, exp, 'legacy-shared', { expectCached: true });
    }
  }
  await request(on, { type: 'prepare-rules', state: { revision: followUpState.revision, rules: followUpState.rules }, revision: followUpState.revision });
  let partnerReply, partnerAccepted;
  for (const [name, message, isJson] of followUps) {
    const input = `follow-up-${name}`;
    await checkPlay(followUpState, 'p1', input, followUpExpectedPlay, input);
    // Repeat play-v1 under the same key exercises the play-only marker path
    // (no full baseline retained), and why-task below still upgrades in place.
    if (name === 'why') await checkPlay(followUpState, 'p1', input, followUpExpectedPlay, input, { expectCached: true });
    const ask = message.type === 'why-task' || message.type === 'how-task' ? { ...message, chunkId: subjectId } : message;
    const acceptedBefore = name === 'predict' ? (await solverState(on)).playAccepted ?? 0 : undefined;
    const reply = await request(on, { pickerId: input, state: followUpState, memberId: 'p1', input, ...ask });
    // Only the partner pre-cache may take the fast path inside a Preview: the
    // owner's baseline and hypothetical evaluations are full.
    if (name === 'predict') { partnerReply = reply; partnerAccepted = (await solverState(on)).playAccepted - acceptedBefore; }
    const hasBaselineHit = message.type === 'sandbox' || message.type === 'area-check' || message.type === 'death-estimates';
    if (hasBaselineHit) assert.equal(reply.result.cache.baselineHit, false, `${name} upgraded play-only snapshot`);
    if (message.type === 'death-estimates') assert.equal(reply.result.cache.baselineEvaluations, 1, `${name} upgraded baselineEvaluations`);
    assert.equal(canonicalDigest(isJson ? decodeJSON(reply) : followUpBody(reply), false, {
      ignoreCompact: message.type === 'predict',
      ignoreBaselineHit: hasBaselineHit,
    }), expectedFollowUp.get(name), `${input} ${message.type}`);
  }

  // The scheduler serves the partner pre-cache as the saved partner's own
  // compact reply. Compare the actual payload, play-v1 bytes and hydrated
  // play-v2 twins alike, with a live compact reply for the saved state.
  assert.equal(partnerAccepted, 1, 'the partner pre-cache took the play fast path');
  const partner = partnerReply.partnerUnlockReuse;
  assert.equal(partner?.memberId, 'p2');
  const saved = { ...followUpState, members: followUpState.members.map(member => member.id === 'p1' ? { ...member, unlocked: [...new Set([...member.unlocked, neighbour])] } : member) };
  const liveBefore = (await solverState(on)).playAccepted;
  const live = await request(on, playMsg(saved, 'p2', 'follow-up-saved-partner', 'follow-up-saved-partner'));
  assert.equal((await solverState(on)).playAccepted, liveBefore + 1, 'the live saved-partner reply took the play fast path');
  const compactCatalogue = on.taskCatalogue;
  assert.ok(compactCatalogue, 'the worker published its compact catalogue');
  for (const [key, twin] of Object.entries(PLAY_V2_FIELDS)) {
    assert.ok(partner[key] instanceof SharedArrayBuffer && live[key] instanceof SharedArrayBuffer, key);
    const expected = JSON.parse(decoded(live[key]));
    assert.equal(canonicalDigest(JSON.parse(decoded(partner[key])), false), canonicalDigest(expected, false), `partner ${key}`);
    assert.ok(partner[twin] instanceof SharedArrayBuffer && live[twin] instanceof SharedArrayBuffer, `${twin} is carried`);
    const hydrated = hydratePlayV2(JSON.parse(decoded(partner[twin])), compactCatalogue);
    assert.equal(canonicalDigest(hydrated, false), canonicalDigest(expected, false), `partner hydrated ${twin}`);
    assert.equal(canonicalDigest(hydrated, false), canonicalDigest(hydratePlayV2(JSON.parse(decoded(live[twin])), compactCatalogue), false), `live hydrated ${twin}`);
  }
  assert.equal(partner[PLAY_V2_DIGEST], live[PLAY_V2_DIGEST]);

  // Resident planning never projects a play-only snapshot; the ordinary
  // request upgrades it and matches.
  const residentInput = 'follow-up-resident';
  await request(on, playMsg(followUpState, 'p1', residentInput, residentInput));
  const resident = await new Promise(resolve => {
    const id = ++sequence;
    const listener = reply => { if (reply.id === id && !reply.type) { on.off('message', listener); resolve(reply); } };
    on.on('message', listener);
    on.postMessage({ id, pickerId: residentInput, type: 'chunk-planning', residentOnly: true, state: followUpState, memberId: 'p1', input: residentInput, chunkId: '12850' });
  });
  assert.equal(resident.residentPlanningMiss, true);
  assert.equal(canonicalDigest(replyBody(await request(on, { pickerId: residentInput, state: followUpState, memberId: 'p1', input: residentInput, type: 'chunk-planning', chunkId: '12850' })), false), expectedResident, 'resident upgrade');

  // A Why request without any snapshot stays unavailable on both workers.
  assert.equal(canonicalDigest(replyBody(await request(on, { pickerId: 'follow-up-none', state: followUpState, memberId: 'p1', input: 'follow-up-none', type: 'why-task', chunkId: catalogue[0].id })), false), expectedMissing, 'missing why');
});
