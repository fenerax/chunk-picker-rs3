// @test full solo
// Closure-solver scope, phase 2A: catalogue variant packs (skill guide tasks,
// corrections and milestones, Early Travel Unlocks) with background
// publication per variant, migrated legacy envelopes, and automatic transport
// with personal progress for the owner and the partner. Every in-scope input is
// a differential test (RS3_WASM_SOLVER=1 against 0) over the full result, the
// play fast path and the solver counters; every unsupported input keeps the
// exact JS answer. All states are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions, preparedDefinitionStages } from '../app/dataset-pipeline.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { projectPlayTask } from '../app/play-view.mjs';
import { SKILL_GUIDE_TASKS_RULE, SKILL_GUIDE_CORRECTIONS_RULE, SKILL_GUIDE_MILESTONES_RULE } from '../app/data/skill-guide-rules.mjs';
import { EARLY_TRAVEL_UNLOCKS_RULE } from '../app/data/settings.mjs';
import { TRANSPORT_ROUTES } from '../app/data/transport-routes.mjs';
import { packCacheKey } from '../app/tasks/cold-solver/solver.mjs';
import { stateScopeProblems, automaticSeedFacts } from '../app/tasks/cold-solver/state-bind.mjs';
import { createColdSolverPublication, coldSolverVariantKey, coldSolverPackRequest, COLD_SOLVER_DEFAULT_VARIANT } from '../app/tasks/cold-solver/pack-publication.mjs';

const DEFAULT = COLD_SOLVER_DEFAULT_VARIANT;
const GUIDE_CORRECTIONS = 'true:true:false:false', GUIDE_ALL = 'true:true:true:false', EARLY = 'false:false:false:true';
const AUTOMATIC = { 'access.transport': true, 'travel.automatic': true };
const COMBAT = ['Attack', 'Strength', 'Defence', 'Constitution', 'Ranged', 'Magic', 'Prayer'];

// value: '0', '1' or undefined (unset: cached mode).
const withMode = (value, run) => {
  const before = process.env.RS3_WASM_SOLVER;
  if (value === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = value;
  try { return run(); } finally { if (before === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = before; }
};
const withSolver = (enabled, run) => withMode(enabled ? '1' : '0', run);
// Enumerable result fields; elapsed time is the only expected difference.
const comparable = result => JSON.parse(JSON.stringify({ ...result, metrics: { ...result.metrics, elapsedMs: 0 } }));
const counts = (engine, key = DEFAULT) => ({ accepted: 0, proposed: 0, outOfScope: 0, playAccepted: 0, ...engine.coldSolverState().variants[key] });
const observed = (memberId, level, xp = level * 1000) => ({ level, xp, source: 'game-plugin', memberId, fetchedAt: '2026-01-01T00:00:00.000Z' });
const questObservation = (task, memberId) => ({ title: task.label, source: 'game-plugin', memberId, fetchedAt: '2026-01-01T00:00:00.000Z' });

// ---- publication queue and scope (no dataset) ------------------------------

test('variant keys and maintenance requests keep the default wire shape', () => {
  assert.equal(coldSolverVariantKey(undefined), DEFAULT);
  assert.equal(coldSolverVariantKey(null), DEFAULT);
  assert.equal(coldSolverVariantKey(GUIDE_ALL), GUIDE_ALL);
  for (const invalid of ['', 'true:true', 'yes:no:no:no', 'true:true:true:true:true', 7, {}]) assert.equal(coldSolverVariantKey(invalid), undefined, String(invalid));
  assert.deepEqual(coldSolverPackRequest(DEFAULT), { type: 'cold-solver-pack' });
  assert.deepEqual(coldSolverPackRequest(EARLY), { type: 'cold-solver-pack', coldSolverVariant: EARLY });
});

test('publication queues missing variants FIFO, deduplicates them, runs one at a time and disables only a variant it cannot store', async t => {
  const keepAlive = setInterval(() => {}, 20);
  t.after(() => clearInterval(keepAlive));
  const directory = path.resolve('warm-store');
  const requests = [];
  let running = 0, maxRunning = 0, yields = 0;
  const replies = { [GUIDE_ALL]: { published: false, reason: 'memory-cap' } };
  const publication = createColdSolverPublication({ semantic: true }, { persistentDirectory: directory, delayMs: 2, rearmCooldownMs: 60000,
    run: message => {
      requests.push(message);
      running++; maxRunning = Math.max(maxRunning, running);
      const variant = coldSolverVariantKey(message.coldSolverVariant);
      const promise = new Promise((resolve, reject) => setTimeout(() => {
        running--;
        // The first Early Travel attempt yields to interactive work.
        if (variant === EARLY && yields++ === 0) reject(Object.assign(new Error('yielded'), { code: 'MAINTENANCE_YIELDED' }));
        else resolve(replies[variant] ?? { published: true, reason: 'compiled', variant });
      }, 5));
      return { promise, cancel() {} };
    } });
  const missing = coldSolverVariant => ({ id: 1, type: 'progress', coldSolverPack: 'missing', ...(coldSolverVariant ? { coldSolverVariant } : {}) });
  withMode(undefined, () => {
    publication.accept({ type: 'ready', coldSolverPack: 'missing' });
    for (const variant of [EARLY, GUIDE_CORRECTIONS, EARLY, GUIDE_ALL, GUIDE_CORRECTIONS]) {
      const message = missing(variant);
      publication.accept(message);
      assert.deepEqual([message.coldSolverPack, message.coldSolverVariant], [undefined, undefined], 'the flag and variant are consumed');
    }
    publication.accept(missing('not-a-variant'));
    publication.accept({ type: 'progress', coldSolverVariant: GUIDE_ALL });
  });
  withMode('1', () => publication.accept(missing('false:true:false:false')));
  assert.equal(publication.status, 'scheduled');
  assert.equal(requests.length, 0, 'nothing starts before the delay');
  while (publication.status === 'scheduled' || publication.status === 'running') await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(maxRunning, 1, 'one publication at a time');
  assert.deepEqual(requests, [{ type: 'cold-solver-pack' }, coldSolverPackRequest(EARLY), coldSolverPackRequest(EARLY),
    coldSolverPackRequest(GUIDE_CORRECTIONS), coldSolverPackRequest(GUIDE_ALL)], 'FIFO, deduplicated, a yielded variant keeps its place');
  assert.deepEqual([DEFAULT, EARLY, GUIDE_CORRECTIONS, GUIDE_ALL, 'false:true:false:false'].map(key => publication.variantStatus(key)),
    ['done', 'done', 'done', 'disabled', 'idle']);
  // A variant that could not be stored stays disabled; the others still publish.
  withMode(undefined, () => { publication.accept(missing(GUIDE_ALL)); publication.accept(missing(GUIDE_CORRECTIONS)); publication.accept(missing('false:true:false:false')); });
  while (publication.status === 'scheduled' || publication.status === 'running') await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(requests.slice(5), [coldSolverPackRequest('false:true:false:false')], 'disabled and recently published variants are not requeued');
  assert.equal(publication.variantStatus('false:true:false:false'), 'done');
  await publication.clear();
  assert.equal(publication.variantStatus(EARLY), 'closed');
});

test('a failed publication disables every queued variant', async t => {
  const keepAlive = setInterval(() => {}, 20);
  t.after(() => clearInterval(keepAlive));
  const requests = [];
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  const publication = createColdSolverPublication({}, { persistentDirectory: path.resolve('warm-store'), delayMs: 1,
    run: message => { requests.push(message); return { promise: Promise.reject(Object.assign(new Error('out of memory'), { name: 'RangeError' })), cancel() {} }; } });
  withMode(undefined, () => { for (const variant of [EARLY, GUIDE_ALL]) publication.accept({ type: 'progress', coldSolverPack: 'missing', coldSolverVariant: variant }); });
  while (publication.status === 'scheduled' || publication.status === 'running') await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(publication.status, 'disabled');
  assert.deepEqual(requests, [coldSolverPackRequest(EARLY)]);
  withMode(undefined, () => publication.accept({ type: 'ready', coldSolverPack: 'missing' }));
  assert.equal(publication.status, 'disabled');
  await publication.clear();
});

test('a miss reported during the rearm cooldown publishes once the cooldown ends; cancel, clear and a failure drop the wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  const create = requests => createColdSolverPublication({}, { persistentDirectory: path.resolve('warm-store'), delayMs: 10, rearmCooldownMs: 1000,
    run: message => {
      requests.push(message);
      return { promise: message.coldSolverVariant === GUIDE_ALL ? Promise.reject(Object.assign(new Error('out of memory'), { name: 'RangeError' }))
        : Promise.resolve({ published: true, reason: 'compiled' }), cancel() {} };
    } });
  const miss = (publication, variant = EARLY) => withMode(undefined, () => publication.accept({ type: 'progress', coldSolverPack: 'missing', coldSolverVariant: variant }));
  // run() and its settlement chain, then the next publication's arm.
  const publish = async publication => { t.mock.timers.tick(10); await publication.settled(); for (let i = 0; i < 5; i++) await Promise.resolve(); };

  const requests = [], publication = create(requests);
  miss(publication);
  await publish(publication);
  assert.deepEqual([requests.length, publication.variantStatus(EARLY)], [1, 'done']);
  // The pack is evicted before a lane loads it; the lane reports the miss once, inside the cooldown.
  t.mock.timers.tick(400);
  miss(publication); miss(publication);
  assert.deepEqual(publication.coolingDown, [EARLY], 'the miss is kept, once');
  assert.equal(publication.status, 'done');
  t.mock.timers.tick(599);
  assert.deepEqual([requests.length, publication.status], [1, 'done'], 'nothing before the cooldown ends');
  t.mock.timers.tick(1);
  assert.deepEqual([publication.coolingDown, publication.status], [[], 'scheduled'], 'the cooldown end queues the variant without another report');
  await publish(publication);
  assert.deepEqual(requests, [coldSolverPackRequest(EARLY), coldSolverPackRequest(EARLY)]);
  assert.equal(publication.variantStatus(EARLY), 'done');
  // A miss after the cooldown re-arms at once, as before.
  t.mock.timers.tick(1000);
  miss(publication);
  assert.deepEqual([publication.coolingDown, publication.status], [[], 'scheduled']);
  await publish(publication);
  assert.equal(requests.length, 3);
  // cancel() and clear() drop a pending cooldown.
  t.mock.timers.tick(100);
  miss(publication);
  assert.deepEqual(publication.coolingDown, [EARLY]);
  publication.cancel();
  assert.deepEqual(publication.coolingDown, []);
  await publication.clear();
  t.mock.timers.tick(5000);
  assert.deepEqual([requests.length, publication.status], [3, 'closed']);

  // A fatal failure of another variant during the cooldown disables the wait too.
  const failing = [], other = create(failing);
  miss(other);
  await publish(other);
  t.mock.timers.tick(100);
  miss(other);
  miss(other, GUIDE_ALL);
  await publish(other);
  assert.deepEqual([other.status, other.coolingDown], ['disabled', []]);
  t.mock.timers.tick(5000);
  assert.deepEqual(failing, [coldSolverPackRequest(EARLY), coldSolverPackRequest(GUIDE_ALL)], 'no publication after the failure');
  await other.clear();
});

test('migrated legacy envelopes are in scope; consulted unmigrated or unknown legacy fails closed', () => {
  const base = () => {
    const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
    state.members[0].sourceMapId = 'synthetic-map-a'; state.members[1].sourceMapId = 'synthetic-map-b';
    return state;
  };
  // The marker tasks/migration.mjs writes.
  const migrated = (schemaVersion = 2, members = ['p1', 'p2']) => ({ schemaVersion, progressAliasesVersion: 1, randomLootSources: {},
    migratedMembers: members.map(memberId => ({ memberId, sourceMapId: `synthetic-map-${memberId === 'p1' ? 'a' : 'b'}` })),
    journalMigratedMembers: [], imported: {}, unresolved: [], taskStatusProvenance: [], warnings: [] });
  const presentation = { chunks: { 12850: 'unlocked' }, chunkOrder: ['12850'], settings: { theme: 'synthetic' }, chunkNotes: 'synthetic' };
  // Task checks, backlogs, pins, alternatives and forced tasks: presentation, collection rows and migration only.
  const presentationChunkinfo = { checkedChallenges: { Mining: { x: true } }, backlog: { Extra: { y: true } }, favoriteTasks: { Mining: { x: true } },
    altChallenges: { Mining: { g: 'x' } }, manualTasks: { Mining: { x: true } } };
  const inScope = {
    'no legacy': () => {},
    'presentation-only unmigrated maps': state => { state.legacy = { maps: { 'synthetic-map-a': { ...presentation, rules: {} }, 'synthetic-map-b': presentation } }; },
    'migrated maps (schema 2) with their deletable fields': state => {
      const chunkinfo = { manualSections: { 12850: { 0: true } }, manualAreas: { 'Synthetic area': true }, backloggedSources: { monsters: { 'Synthetic monster': true } } };
      state.legacy = { maps: { 'synthetic-map-a': { ...presentation, rules: { Boosting: true, [EARLY_TRAVEL_UNLOCKS_RULE]: true }, chunkinfo }, 'synthetic-map-b': { rules: { 'Multi Step Processing': true } } },
        gameplayMigration: migrated() };
    },
    'presentation chunk info, unmigrated': state => { state.legacy = { maps: { 'synthetic-map-a': { ...presentation, chunkinfo: presentationChunkinfo } } }; },
    'a null sourceMapId with no maps.null': state => { state.members[0].sourceMapId = null; state.legacy = { maps: { 'synthetic-map-b': { rules: { Boosting: true } } }, gameplayMigration: migrated(2, ['p2']) }; },
    'schema 1 migrates every owner': state => { state.legacy = { maps: { 'synthetic-map-a': { rules: { Boosting: true }, chunkinfo: { manualSections: { 12850: { 0: true } } } } }, gameplayMigration: { schemaVersion: 1 } }; },
    'a map for no member': state => { state.legacy = { maps: { 'synthetic-map-z': { rules: { Boosting: true }, chunkinfo: { manualMonsters: { x: 1 } } } } }; },
    'empty unknown branches': state => { state.legacy = { maps: {}, futureBranch: {}, gameplayMigration: { schemaVersion: 2, migratedMembers: [], randomLootSources: { 'synthetic-map-a': {} } } }; },
  };
  for (const [label, mutate] of Object.entries(inScope)) {
    const state = base(); mutate(state);
    assert.deepEqual(stateScopeProblems(state, 'p1', { maxMembers: 5 }), [], label);
  }
  const outOfScope = {
    'unmigrated rules': [state => { state.legacy = { maps: { 'synthetic-map-b': { rules: { Boosting: true } } } }; }, 'p2 legacy.maps.synthetic-map-b.rules (unmigrated)'],
    'rules of a member another migration skipped': [state => { state.legacy = { maps: { 'synthetic-map-b': { rules: { Boosting: true } } }, gameplayMigration: migrated(2, ['p1']) }; }, 'p2 legacy.maps.synthetic-map-b.rules (unmigrated)'],
    'unmigrated manual sections': [state => { state.legacy = { maps: { 'synthetic-map-a': { chunkinfo: { manualSections: { 12850: { 0: true } } } } } }; }, 'p1 legacy.maps.synthetic-map-a.chunkinfo.manualSections (unmigrated)'],
    'area overrides before schema 2': [state => { state.legacy = { maps: { 'synthetic-map-a': { chunkinfo: { manualAreas: { x: true } } } }, gameplayMigration: migrated(1) }; }, 'p1 legacy.maps.synthetic-map-a.chunkinfo.manualAreas (unmigrated)'],
    'source backlogs before schema 2': [state => { state.legacy = { maps: { 'synthetic-map-a': { chunkinfo: { backloggedSources: { x: true } } } }, gameplayMigration: migrated(1) }; }, 'p1 legacy.maps.synthetic-map-a.chunkinfo.backloggedSources (unmigrated)'],
    'always-read manual monsters': [state => { state.legacy = { maps: { 'synthetic-map-a': { chunkinfo: { manualMonsters: { x: 1 } } } }, gameplayMigration: migrated() }; }, 'p1 legacy.maps.synthetic-map-a.chunkinfo.manualMonsters'],
    'always-read assigned XP rewards': [state => { state.legacy = { maps: { 'synthetic-map-b': { chunkinfo: { assignedXpRewards: { x: 'Mining' } } } }, gameplayMigration: migrated() }; }, 'p2 legacy.maps.synthetic-map-b.chunkinfo.assignedXpRewards'],
    'map-level manual primary': [state => { state.legacy = { maps: { 'synthetic-map-a': { manualPrimary: { x: true } } }, gameplayMigration: migrated() }; }, 'p1 legacy.maps.synthetic-map-a.manualPrimary'],
    'random loot sources': [state => { state.legacy = { gameplayMigration: { ...migrated(), randomLootSources: { 'synthetic-map-a': { Items: { 'Bronze bar': true } } } } }; }, 'legacy.gameplayMigration.randomLootSources'],
    'an unknown legacy branch': [state => { state.legacy = { futureBranch: { x: 1 } }; }, 'legacy.futureBranch'],
    'malformed maps': [state => { state.legacy = { maps: [] }; }, 'legacy.maps shape'],
    'malformed map': [state => { state.legacy = { maps: { 'synthetic-map-a': { chunkinfo: [] } } }; }, 'p1 legacy.maps.synthetic-map-a shape'],
    'malformed migration': [state => { state.legacy = { gameplayMigration: 'yes' }; }, 'legacy.gameplayMigration shape'],
    // Every reader indexes maps[member.sourceMapId]: null reads maps.null, absent reads maps.undefined.
    'a null sourceMapId reads maps.null': [state => { state.members[0].sourceMapId = null; state.legacy = { maps: { null: { chunkinfo: { passiveSkill: { Mining: 50 } } } }, gameplayMigration: migrated() }; },
      'p1 legacy.maps.null.chunkinfo.passiveSkill'],
    'a null sourceMapId is never migrated': [state => { state.members[0].sourceMapId = null; state.legacy = { maps: { null: { rules: { Boosting: true } } }, gameplayMigration: migrated() }; },
      'p1 legacy.maps.null.rules (unmigrated)'],
    'an absent sourceMapId reads maps.undefined': [state => { delete state.members[0].sourceMapId; state.legacy = { maps: { undefined: { chunkinfo: { maxSkill: { Mining: 10 } } } } }; },
      'p1 legacy.maps.undefined.chunkinfo.maxSkill'],
    'an unknown map key': [state => { state.legacy = { maps: { 'synthetic-map-a': { ...presentation, futureGameplay: { x: 1 } } }, gameplayMigration: migrated() }; },
      'p1 legacy.maps.synthetic-map-a.futureGameplay (unknown)'],
    'an unknown chunk info key, even empty': [state => { state.legacy = { maps: { 'synthetic-map-b': { chunkinfo: { futureOverrides: {} } } }, gameplayMigration: migrated() }; },
      'p2 legacy.maps.synthetic-map-b.chunkinfo.futureOverrides (unknown)'],
    'an unversioned migration marker': [state => { const { schemaVersion, ...marker } = migrated(); state.legacy = { gameplayMigration: marker }; }, 'legacy.gameplayMigration shape'],
    'an unknown migration schema': [state => { state.legacy = { gameplayMigration: { ...migrated(), schemaVersion: 3 } }; }, 'legacy.gameplayMigration shape'],
    'a string migration schema': [state => { state.legacy = { gameplayMigration: { ...migrated(), schemaVersion: '2' } }; }, 'legacy.gameplayMigration shape'],
    'schema 2 without owner markers': [state => { const { migratedMembers, ...marker } = migrated(); state.legacy = { gameplayMigration: marker }; }, 'legacy.gameplayMigration shape'],
    'a malformed owner marker': [state => { state.legacy = { gameplayMigration: { ...migrated(), migratedMembers: [{ memberId: 'p1' }] } }; }, 'legacy.gameplayMigration shape'],
    'a malformed journal marker': [state => { state.legacy = { gameplayMigration: { ...migrated(), journalMigratedMembers: ['p1'] } }; }, 'legacy.gameplayMigration shape'],
    'an unknown migration key': [state => { state.legacy = { gameplayMigration: { ...migrated(), migratedAt: '2026-01-01T00:00:00.000Z' } }; }, 'legacy.gameplayMigration shape'],
    'malformed legacy': [state => { state.legacy = 'yes'; }, 'legacy shape'],
  };
  for (const [label, [mutate, problem]] of Object.entries(outOfScope)) {
    const state = base(); mutate(state);
    assert.deepEqual(stateScopeProblems(state, 'p1', { maxMembers: 5 }), [problem], label);
  }
});

test('automatic transport binds personal progress; a partner on another Early Travel variant fails closed', () => {
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.rules = { ...state.rules, ...AUTOMATIC };
  state.tasks = [{ id: 'q1', label: 'Synthetic Quest One', category: 'Quest' }, { id: 'q2', label: 'Synthetic Quest Two', category: 'Quest' }, { id: 'q3', label: 'Synthetic Quest Three', category: 'Quest' }];
  Object.assign(state.members[0], {
    transportFacts: { levels: { Magic: 5, Agility: 60 }, quests: { 'Explicit Quest': true }, currencies: { Coins: 25000 } },
    skillProgress: { Magic: observed('p1', 45), Mining: observed('p2', 70) },
    completedTasks: ['q1', 'q2', 'q4'],
    questProgress: { q2: { title: 'Synthetic Quest Two', source: 'game-plugin', memberId: 'p2' }, q4: { title: 'Observed Quest Four', source: 'game-plugin', memberId: 'p1' }, q5: { title: 'Not Completed', source: 'game-plugin', memberId: 'p1' } },
  });
  assert.deepEqual(stateScopeProblems(state, 'p1', { maxMembers: 5 }), []);
  // deriveAutomaticTransport: own observations override explicit levels; quests
  // come from own completed quest progress and completed Quest rows without
  // foreign progress; foreign observations never count.
  assert.deepEqual(automaticSeedFacts(state, state.members[0]), {
    levels: { Magic: 45, Agility: 60 }, quests: { 'Explicit Quest': true, 'Observed Quest Four': true, 'Synthetic Quest One': true },
    items: {}, currencies: { Coins: 25000 }, conditions: {}, confirmations: {} });
  // The Early Travel Unlocks catalogue variant must match across members.
  state.members[0].taskRules = { [EARLY_TRAVEL_UNLOCKS_RULE]: true };
  const problem = `p2 taskRules.${EARLY_TRAVEL_UNLOCKS_RULE} differs from p1 under automatic transport (another catalogue variant)`;
  assert.deepEqual(stateScopeProblems(state, 'p1', { maxMembers: 5 }), [problem]);
  assert.deepEqual(stateScopeProblems(state, 'p2', { maxMembers: 5 }), [`p1 taskRules.${EARLY_TRAVEL_UNLOCKS_RULE} differs from p2 under automatic transport (another catalogue variant)`]);
  state.taskRules = { [EARLY_TRAVEL_UNLOCKS_RULE]: true };
  assert.deepEqual(stateScopeProblems(state, 'p1', { maxMembers: 5 }), [], 'a group rule selects the same variant for both');
  state.taskRules = {};
  state.rules['travel.automatic'] = false;
  assert.deepEqual(stateScopeProblems(state, 'p1', { maxMembers: 5 }), [], 'explicit transport evaluates no partner baseline');
});

// ---- native dataset differentials -----------------------------------------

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
function duo(size = 20) {
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.members[0].unlocked = region('12850', size); state.members[1].unlocked = region('12854', size);
  return state;
}
function solo(size = 25) {
  const state = createGroupState([{ id: 'p1', name: 'P1' }]);
  state.members[0].unlocked = region('12850', size);
  return state;
}

// Members-content saves: the seeded pass discovers produced objects, and so
// their location lists, in another order than JS discovery (the same sets; a
// difference main already has on the default variant). Only access.objects and
// access.locations, in access and obligationAccess, are compared as sets here;
// every other field, access.areas included (the accessible-areas list order),
// is compared in order. accessOrder records the two fields' order; it is
// reported, and asserted only outside members content.
const ORDERLESS_ACCESS = ['objects', 'locations'];
const orderless = value => Array.isArray(value) ? value.map(orderless).map(entry => JSON.stringify(entry)).sort()
  : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(key => [key, orderless(value[key])])) : value;
const accessFacts = access => access && { ...access, ...Object.fromEntries(ORDERLESS_ACCESS.filter(key => Object.hasOwn(access, key)).map(key => [key, orderless(access[key])])) };
const accessOrder = result => [result.access, result.obligationAccess].map(access => access && Object.fromEntries(ORDERLESS_ACCESS.map(key => [key, access[key]])));
const accessOrderDiffers = [];
// Everything the play view reads from an engine result (tests/play-fast-path.test.mjs).
const sourceSet = sources => (sources ?? []).map(source => JSON.stringify(source, Object.keys(source).sort())).sort();
function playFacts(result) {
  return {
    rows: result.tasks.map(row => ({ ...projectPlayTask(row), detail: row.hidden ? null : row.blockers?.[0]?.detail ?? null, primaryMethod: row.primaryMethod,
      sourceEligible: row.sourceEligible, personalCompleted: row.personalCompleted, challengeSatisfied: row.challengeSatisfied,
      hiddenReasons: row.hiddenReasons, sources: row.hidden ? undefined : sourceSet(row.sources) })),
    items: result.items.map(item => [item.name, sourceSet(item.sources)]),
    access: accessFacts(result.access), obligationAccess: accessFacts(result.obligationAccess), accessOrder: accessOrder(result), bossGates: result.bossGates, partnerConnections: result.partnerConnections,
    ownItems: result.ownItems, ownItemOrigins: result.ownItemOrigins, training: result.training, points: result.points,
    houseStorage: result.houseStorage, effectiveSlayerLock: result.effectiveSlayerLock,
    processing: { ...result.processing, diagnostics: undefined },
    metrics: { availableCount: result.metrics.availableCount, unsupportedCount: result.metrics.unsupportedCount, catalogueCount: result.metrics.catalogueCount },
  };
}

// One in-memory pack cache for the force-mode engines of this file.
const sharedPackEntries = new Map();
const sharedPackCache = { namespace: '3'.repeat(64), get: key => sharedPackEntries.get(key), put: (key, bytes) => { sharedPackEntries.set(key, bytes); return true; } };
let engines;
const nativeEngines = () => engines ??= {
  js: createTaskEngine(native.definitions, { dataset: selectedDataset }),
  wasm: createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: sharedPackCache }),
};

// In scope: the solver's proposal is accepted, the full result and the play
// fast path equal JS discovery.
function differential(label, state, { memberId = 'p1', variant = DEFAULT, play = true, pair = nativeEngines() } = {}) {
  const { js, wasm } = pair;
  const options = { reuseEligibility: false };
  const before = counts(wasm, variant);
  const expected = withSolver(false, () => js.evaluate(state, memberId, options));
  const actual = withSolver(true, () => wasm.evaluate(state, memberId, options));
  const after = counts(wasm, variant);
  assert.equal(after.status, 'ready', `${label}: ${after.status}`);
  assert.equal(after.accepted, before.accepted + 1, `${label}: proposal accepted`);
  assert.equal(after.outOfScope, before.outOfScope, `${label}: in scope`);
  assert.deepEqual(comparable(actual), comparable(expected), label);
  assert.equal(actual.metrics.processingPasses, 1, label);
  assert.deepEqual([actual.metrics.coldSolver.noxpDup, actual.metrics.coldSolver.obligationMismatches], [0, 0], label);
  if (play) {
    const fast = withSolver(true, () => wasm.evaluate(state, memberId, { ...options, playFastPath: true }));
    assert.equal(counts(wasm, variant).playAccepted, after.playAccepted + 1, `${label}: play fast path (${counts(wasm, variant).playDeclineReason})`);
    assert.equal(fast.metrics.playOnly, true, label);
    assert.equal(fast.tasks.length, expected.tasks.length, label);
    const actualFacts = playFacts(fast), expectedFacts = playFacts(expected);
    for (let i = 0; i < expectedFacts.rows.length; i++) assert.deepEqual(actualFacts.rows[i], expectedFacts.rows[i], `${label} play row ${i} (${expectedFacts.rows[i].id})`);
    for (const key of Object.keys(expectedFacts)) if (key !== 'rows' && key !== 'accessOrder') assert.deepEqual(actualFacts[key], expectedFacts[key], `${label} play ${key}`);
    if (JSON.stringify(actualFacts.accessOrder) !== JSON.stringify(expectedFacts.accessOrder)) accessOrderDiffers.push(label);
  }
  return actual;
}
// Out of scope: no proposal, and both paths return the exact JS answer.
function fallback(label, state, problem, { memberId = 'p1', variant = DEFAULT, checkPlay = true } = {}) {
  const { js, wasm } = nativeEngines();
  const problems = stateScopeProblems(state, memberId, { maxMembers: 5 });
  assert(problems.includes(problem), `${label}: ${JSON.stringify(problems)}`);
  const options = { reuseEligibility: false };
  const before = counts(wasm, variant);
  const expected = withSolver(false, () => js.evaluate(state, memberId, options));
  const actual = withSolver(true, () => wasm.evaluate(state, memberId, options));
  const after = counts(wasm, variant);
  assert.deepEqual([after.proposed, after.outOfScope], [before.proposed, before.outOfScope + 1], `${label}: no proposal`);
  assert.equal(actual.metrics.coldSolver, undefined, label);
  assert.deepEqual(comparable(actual), comparable(expected), label);
  if (checkPlay) {
    const fast = withSolver(true, () => wasm.evaluate(state, memberId, { ...options, playFastPath: true }));
    assert.equal(fast.metrics.playOnly, undefined, `${label}: no play fast path`);
    assert.deepEqual(comparable(fast), comparable(expected), `${label}: play request`);
  }
  return expected;
}

test('skill guide and Early Travel catalogue variants compile their own packs with exact parity', { skip }, () => {
  const { js, wasm } = nativeEngines();
  const pick = (predicate, n) => js.catalogue.filter(predicate).slice(0, n).map(task => task.id);
  const variants = {
    [GUIDE_CORRECTIONS]: {
      select: state => { state.rules = { ...state.rules, [SKILL_GUIDE_TASKS_RULE]: true, [SKILL_GUIDE_CORRECTIONS_RULE]: true }; },
      members: { 'raw-state access': ['p1'], 'members content with Boosting and Multi Step': ['p1', 'p2'], 'personal progress': ['p1'], 'automatic transport': ['p1'] },
    },
    [GUIDE_ALL]: {
      select: state => { state.rules = { ...state.rules, [SKILL_GUIDE_TASKS_RULE]: true, [SKILL_GUIDE_CORRECTIONS_RULE]: true, [SKILL_GUIDE_MILESTONES_RULE]: true }; },
      members: { 'raw-state access': ['p1'], 'members content with Boosting and Multi Step': ['p1'], 'personal progress': ['p1'] },
    },
    // A member rule (engine.mjs variantForMember), here on both members.
    [EARLY]: {
      select: state => { for (const member of state.members) member.taskRules = { ...member.taskRules, [EARLY_TRAVEL_UNLOCKS_RULE]: true }; },
      members: { 'raw-state access': ['p1'], 'members content with Boosting and Multi Step': ['p1'], 'personal progress': ['p2'], 'automatic transport': ['p1'] },
    },
  };
  let guideAllTaskCount = 0;
  for (const [variant, { select, members: memberMap }] of Object.entries(variants)) {
    const compilesBefore = wasm.coldSolverState().compiles;
    const scenarios = {
      'raw-state access': duo(20),
      'members content with Boosting and Multi Step': (() => { const state = duo(22); state.rules = { ...state.rules, 'content.f2p': false }; state.members[0].taskRules = { 'Multi Step Processing': true, Boosting: true }; return state; })(),
      'personal progress': (() => {
        const state = duo(24);
        state.members[0].completedTasks = [...pick(task => task.category === 'Quest', 3), ...pick(task => task.category === 'Mining', 3)];
        state.members[0].skillProgress = { Mining: observed('p1', 35), Smithing: observed('p1', 25) };
        state.members[1].taskStatus = Object.fromEntries(pick(task => task.category === 'Woodcutting', 2).map(id => [id, { backlogged: true }]));
        return state;
      })(),
      'automatic transport': (() => { const state = duo(21); state.rules = { ...state.rules, ...AUTOMATIC }; return state; })(),
    };
    for (const [label, state] of Object.entries(scenarios)) {
      const members = memberMap[label];
      if (!members) continue;
      select(state);
      for (const memberId of members) {
        const actual = differential(`${variant} ${label} ${memberId}`, state, { memberId, variant });
        if (variant === GUIDE_ALL && label === 'raw-state access' && memberId === 'p1') guideAllTaskCount = actual.tasks.length;
      }
    }
    assert.equal(wasm.coldSolverState().compiles, compilesBefore + 1, `${variant}: one pack compile`);
    assert(sharedPackEntries.has(packCacheKey(sharedPackCache.namespace, variant)), `${variant}: the pack is cached under its variant key`);
    assert.equal(counts(wasm, variant).timings.source, 'compiled');
  }
  // The skill guide milestone catalogue has rows the default one lacks.
  assert(guideAllTaskCount > withSolver(false, () => js.evaluate(duo(20), 'p1')).tasks.length);
  // Early Travel under automatic transport needs the same variant for every member.
  const mismatch = duo(20);
  mismatch.rules = { ...mismatch.rules, ...AUTOMATIC };
  mismatch.members[0].taskRules = { [EARLY_TRAVEL_UNLOCKS_RULE]: true };
  fallback('Early Travel on one member under automatic transport', mismatch,
    `p2 taskRules.${EARLY_TRAVEL_UNLOCKS_RULE} differs from p1 under automatic transport (another catalogue variant)`, { variant: EARLY });
  // With explicit transport the partner baseline is not evaluated: in scope.
  mismatch.rules['travel.automatic'] = false;
  differential('Early Travel on one member with explicit transport', mismatch, { variant: EARLY });
});

test('migrated legacy envelopes keep exact parity; consulted legacy keeps JS discovery', { skip }, () => {
  // The marker tasks/migration.mjs writes.
  const migration = { schemaVersion: 2, progressAliasesVersion: 1, randomLootSources: {},
    migratedMembers: [{ memberId: 'p1', sourceMapId: 'synthetic-map-a' }, { memberId: 'p2', sourceMapId: 'synthetic-map-b' }],
    journalMigratedMembers: [], imported: {}, unresolved: [], taskStatusProvenance: [], warnings: [] };
  const legacyDuo = (legacy, size = 20) => {
    const state = duo(size);
    state.members[0].sourceMapId = 'synthetic-map-a'; state.members[1].sourceMapId = 'synthetic-map-b';
    state.legacy = legacy;
    return state;
  };
  const presentation = { chunks: { 12850: 'unlocked' }, settings: { theme: 'synthetic' }, chunkNotes: 'synthetic' };
  const scenarios = {
    'presentation-only unmigrated maps': [legacyDuo({ maps: { 'synthetic-map-a': { ...presentation, rules: {} }, 'synthetic-map-b': presentation } }), ['p1']],
    // Migrated members ignore their map rules and deletable chunk info.
    'migrated maps with rules and deletable chunk info': [legacyDuo({ gameplayMigration: migration, maps: {
      'synthetic-map-a': { ...presentation, rules: { Boosting: true, 'Multi Step Processing': true, [EARLY_TRAVEL_UNLOCKS_RULE]: true },
        chunkinfo: { manualSections: { 12850: { 0: true } }, manualAreas: { 'Synthetic area': true }, backloggedSources: { monsters: { 'Synthetic monster': true } } } },
      'synthetic-map-b': { rules: { Boosting: true } } } }, 21), ['p1', 'p2']],
    'schema 1 migration': [legacyDuo({ gameplayMigration: { schemaVersion: 1 }, maps: { 'synthetic-map-a': { rules: { Boosting: true } } } }, 22), ['p1']],
    'migrated with automatic transport': [(() => {
      const state = legacyDuo({ gameplayMigration: migration, maps: { 'synthetic-map-b': { rules: { [EARLY_TRAVEL_UNLOCKS_RULE]: true } } } }, 23);
      state.rules = { ...state.rules, ...AUTOMATIC };
      return state;
    })(), ['p1', 'p2']],
  };
  for (const [label, [state, members]] of Object.entries(scenarios)) {
    assert.deepEqual(stateScopeProblems(state, 'p1', { maxMembers: 5 }), [], label);
    for (const memberId of members) differential(`${label} ${memberId}`, state, { memberId });
  }
  // Consulted legacy keeps JS discovery and its exact result.
  fallback('unmigrated rules', legacyDuo({ maps: { 'synthetic-map-a': { rules: { Boosting: true, 'Multi Step Processing': true } } } }),
    'p1 legacy.maps.synthetic-map-a.rules (unmigrated)');
  fallback('a partner\'s unmigrated rules', legacyDuo({ maps: { 'synthetic-map-b': { rules: { Boosting: true } } }, gameplayMigration: { ...migration, migratedMembers: migration.migratedMembers.slice(0, 1) } }),
    'p2 legacy.maps.synthetic-map-b.rules (unmigrated)', { checkPlay: false });
  fallback('random loot sources', legacyDuo({ gameplayMigration: { ...migration, randomLootSources: { 'synthetic-map-a': { Items: { 'Bronze bar': true } } } } }),
    'legacy.gameplayMigration.randomLootSources', { checkPlay: false });
  // Every reader indexes maps[member.sourceMapId]: a null sourceMapId reads
  // maps.null, and JS applies its declared passive Mining level.
  const nullMap = legacyDuo({ gameplayMigration: migration, maps: { null: { chunkinfo: { passiveSkill: { Mining: 50 } } } } });
  nullMap.members[0].sourceMapId = null;
  const nullExpected = fallback('a null sourceMapId reads maps.null', nullMap, 'p1 legacy.maps.null.chunkinfo.passiveSkill');
  assert.equal(nullExpected.playerControls.passiveLevels.Mining, 50, 'JS applies the maps.null passive level');
  {
    const state = legacyDuo({ gameplayMigration: { ...migration, migratedMembers: migration.migratedMembers.slice(1) }, maps: { 'synthetic-map-b': { ...presentation, rules: { Boosting: true } } } });
    state.members[0].sourceMapId = null;
    assert.deepEqual(stateScopeProblems(state, 'p1', { maxMembers: 5 }), [], 'a null sourceMapId with no maps.null');
    for (const memberId of ['p1', 'p2']) differential(`a null sourceMapId with no maps.null ${memberId}`, state, { memberId });
  }
  fallback('an unknown chunk info key', legacyDuo({ gameplayMigration: migration, maps: { 'synthetic-map-b': { chunkinfo: { futureOverrides: { synthetic: true } } } } }),
    'p2 legacy.maps.synthetic-map-b.chunkinfo.futureOverrides (unknown)', { checkPlay: false });
  fallback('an unversioned migration marker', legacyDuo({ gameplayMigration: { ...migration, schemaVersion: undefined }, maps: { 'synthetic-map-a': { chunkinfo: { manualAreas: { 'Synthetic area': true } } } } }),
    'legacy.gameplayMigration shape', { checkPlay: false });
});

test('automatic transport with personal progress matches JS discovery for owner and partner', { skip }, () => {
  const { js } = nativeEngines();
  const quests = js.catalogue.filter(task => task.category === 'Quest').slice(0, 8);
  const rows = category => js.catalogue.filter(task => task.category === category).slice(0, 4);
  const plain = withSolver(false, () => js.evaluate(duo(25), 'p1')).tasks;
  const blocked = plain.filter(task => task.status === 'blocked').map(task => task.id);
  const available = plain.filter(task => task.status === 'available').map(task => task.id);
  const automatic = (state, extra = {}) => { state.rules = { ...state.rules, ...AUTOMATIC, ...extra }; return state; };
  // Owner and partner progress: completed quests (one with the partner's
  // observation), quest progress, observed levels overriding explicit facts,
  // completed rows whose rewards count as item evidence, backlogs.
  const progress = (state, { owner = true, partner = true } = {}) => {
    state.tasks = [...quests, ...rows('Mining'), ...rows('Smithing')].map(({ id, label, category }) => ({ id, label, category }));
    if (owner) Object.assign(state.members[0], {
      completedTasks: [...quests.slice(0, 4).map(task => task.id), ...rows('Mining').map(task => task.id), ...blocked.slice(0, 20)],
      questProgress: { [quests[0].id]: questObservation(quests[0], 'p1'), [quests[1].id]: questObservation(quests[1], 'p2') },
      skillProgress: { Magic: observed('p1', 40), Agility: observed('p1', 35), Mining: observed('p1', 30), Fishing: observed('p2', 60) },
      transportFacts: { levels: { Magic: 1, Thieving: 20 }, currencies: { Coins: 10000 } },
      obtainedEquipment: ['Bronze pickaxe'],
      taskRules: { 'Multi Step Processing': true, Boosting: true },
    });
    if (partner) Object.assign(state.members[1], {
      completedTasks: [...quests.slice(4, 7).map(task => task.id), ...rows('Smithing').map(task => task.id), ...blocked.slice(20, 40)],
      questProgress: { [quests[4].id]: questObservation(quests[4], 'p2') },
      skillProgress: { Agility: observed('p2', 50), Woodcutting: observed('p2', 45) },
      taskStatus: { ...Object.fromEntries(available.slice(0, 12).map(id => [id, { backlogged: true }])), [quests[7].id]: { challengeCompleted: true } },
    });
    return state;
  };
  const scenarios = {
    'solo F2P': [() => { const state = automatic(solo(25)); state.tasks = quests.map(({ id, label, category }) => ({ id, label, category }));
      Object.assign(state.members[0], { completedTasks: [...quests.slice(0, 3).map(task => task.id), ...blocked.slice(0, 15)], skillProgress: { Magic: observed('p1', 33) },
        questProgress: { [quests[0].id]: questObservation(quests[0], 'p1') } }); return state; }, ['p1']],
    'solo members': [() => { const state = automatic(solo(25), { 'content.f2p': false });
      Object.assign(state.members[0], { completedTasks: [...quests.slice(0, 5).map(task => task.id), ...blocked.slice(0, 30)], skillProgress: { Agility: observed('p1', 40), Magic: observed('p1', 50) } }); return state; }, ['p1']],
    'duo owner progress': [() => progress(automatic(duo(25)), { partner: false }), ['p1']],
    'duo partner progress': [() => progress(automatic(duo(25)), { owner: false }), ['p1']],
    'duo both, shared access': [() => progress(automatic(duo(25), { 'access.shared': true })), ['p1', 'p2']],
    'duo both, unshared access': [() => progress(automatic(duo(25), { 'access.shared': false })), ['p1']],
    'duo both, members content': [() => progress(automatic(duo(25), { 'content.f2p': false })), ['p1', 'p2']],
    'duo both, consumable teleports': [() => progress(automatic(duo(25), { 'roll.consumableTeleports': true })), ['p1']],
    'duo both, personal completion scope': [() => progress(automatic(duo(25), { 'tasks.completion': 'personal' })), ['p1']],
  };
  const { wasm } = nativeEngines();
  let sharedWithProgress;
  for (const [label, [build, members]] of Object.entries(scenarios)) {
    const state = build();
    for (const memberId of members) {
      const actual = differential(`${label} ${memberId}`, state, { memberId });
      assert(actual.metrics.coldSolver.baselines > 0, `${label} ${memberId}: partner baselines are solved`);
      if (label === 'duo both, shared access' && memberId === 'p1') sharedWithProgress = actual;
    }
  }
  assert.equal(counts(wasm).status, 'ready');
  // Recorded completions reach the closure under automatic transport.
  {
    const without = automatic(duo(25));
    const changed = sharedWithProgress.tasks.filter(task => task.status === 'available').length;
    assert.notEqual(changed, withSolver(true, () => wasm.evaluate(without, 'p1')).tasks.filter(task => task.status === 'available').length, 'personal progress changes the automatic closure');
  }
  // Partner boss gates are evaluated with the partner's own levels: out of scope.
  const bossPartner = progress(automatic(duo(20)), { owner: false });
  bossPartner.members[1].skillProgress = Object.fromEntries(COMBAT.map(skill => [skill, observed('p2', 99)]));
  const problems = stateScopeProblems(bossPartner, 'p1', { maxMembers: 5 });
  assert.equal(problems.length, 0, 'the raw scope cannot see boss gates; the binder reports them');
  {
    const before = counts(wasm);
    const expected = withSolver(false, () => js.evaluate(bossPartner, 'p1', { reuseEligibility: false }));
    const actual = withSolver(true, () => wasm.evaluate(bossPartner, 'p1', { reuseEligibility: false }));
    assert.deepEqual([counts(wasm).proposed, counts(wasm).outOfScope], [before.proposed, before.outOfScope + 1], 'partner boss gate: no proposal');
    assert.deepEqual(comparable(actual), comparable(expected), 'partner boss gate');
    const fast = withSolver(true, () => wasm.evaluate(bossPartner, 'p1', { reuseEligibility: false, playFastPath: true }));
    assert.equal(fast.metrics.playOnly, undefined);
    assert.deepEqual(comparable(fast), comparable(expected), 'partner boss gate: play request');
  }
  // The same partner levels with explicit transport never evaluate the partner baseline.
  bossPartner.rules['travel.automatic'] = false;
  differential('partner boss levels with explicit transport', bossPartner);
});

// A recorded one-time reward that a transport route needs (reward mask R of the
// automatic baseline). No native catalogue reward is a route item, so the
// fixture adds one synthetic reward to a native quest: Cook's Assistant also
// rewards a Body altar teleport, the consumable tablet of route
// item--body-altar-tablet (roll.consumableTeleports), and the owner claims its
// destination chunk. deriveAutomaticTransport counts the reward only for a
// member who recorded the completion with no quest observation or their own.
test('a recorded one-time reward opens its transport route for its own member only', { skip }, () => {
  const ITEM = 'Body altar teleport';
  const route = TRANSPORT_ROUTES.routes.find(entry => entry.id === 'item--body-altar-tablet');
  assert.deepEqual(route.requirements.items.map(item => item.name), [ITEM]);
  const destination = TRANSPORT_ROUTES.stations.find(station => station.id === route.to).chunkId;
  const quest = nativeEngines().js.catalogue.find(task => task.category === 'Quest' && /Cook's Assistant\|~ Complete the quest$/.test(task.rawLabel));
  assert(quest, 'the native quest');
  const quests = native.definitions.challenges.Quest, record = quests[quest.rawLabel];
  assert(record?.Reward, 'the native quest has a recorded reward');
  assert(![record.Reward].flat().includes(ITEM), 'the native reward is not a route item');
  const definitions = { ...native.definitions, challenges: { ...native.definitions.challenges,
    Quest: { ...quests, [quest.rawLabel]: { ...record, Reward: [...[record.Reward].flat(), ITEM] } } } };
  const entries = new Map();
  const pair = { js: createTaskEngine(definitions, { dataset: selectedDataset }),
    wasm: createTaskEngine(definitions, { dataset: selectedDataset, coldSolverCache: { namespace: '4'.repeat(64), get: key => entries.get(key), put: (key, bytes) => { entries.set(key, bytes); return true; } } }) };
  const build = (mutate, consumable = true) => {
    const state = duo(25);
    state.members[0].unlocked = [...state.members[0].unlocked, destination];
    state.rules = { ...state.rules, ...AUTOMATIC, 'roll.consumableTeleports': consumable };
    mutate?.(state);
    return state;
  };
  const own = state => { state.members[0].completedTasks = [quest.id]; };
  const observation = (state, runescapeName) => {
    own(state); state.members[0].runescapeName = 'Synthetic One';
    state.members[0].questProgress = { [quest.id]: { title: quest.label, source: 'runemetrics', runescapeName, fetchedAt: '2026-01-01T00:00:00.000Z' } };
  };
  const scenarios = {
    'no completion': build(),
    'own completion': build(own),
    'own completion, own observation': build(state => observation(state, 'synthetic_one')),
    "the partner's completion": build(state => { state.members[1].completedTasks = [quest.id]; }),
    "own completion, the partner's plugin observation": build(state => { own(state); state.members[0].questProgress = { [quest.id]: questObservation(quest, 'p2') }; }),
    "own completion, another RuneScape name's observation": build(state => observation(state, 'Synthetic Two')),
    'own completion, consumable teleports off': build(own, false),
    'no completion, consumable teleports off': build(undefined, false),
  };
  const playChecked = new Set(['no completion', 'own completion', 'own completion, own observation', "the partner's completion", 'own completion, consumable teleports off']);
  const results = {};
  for (const [label, state] of Object.entries(scenarios)) {
    results[label] = differential(`reward route: ${label}`, state, { pair, play: playChecked.has(label) });
    assert(results[label].metrics.coldSolver.baselines > 0, `${label}: baselines are solved`);
  }
  const available = label => results[label].tasks.filter(task => task.status === 'available').map(task => task.id);
  const opened = available('own completion').filter(id => !available('no completion').includes(id));
  assert(opened.length > 0, 'the reward opens tasks');
  assert(results['own completion'].access.areas.length > results['no completion'].access.areas.length, 'the reward opens areas');
  assert.deepEqual(available('own completion, own observation'), available('own completion'), 'an own observation keeps the evidence');
  // Without the reward evidence the route stays closed: the same closure as no completion.
  for (const label of ["the partner's completion", "own completion, the partner's plugin observation", "own completion, another RuneScape name's observation"]) {
    assert.deepEqual(available(label), available('no completion'), `${label}: no evidence for p1`);
    assert.deepEqual(results[label].access.areas, results['no completion'].access.areas, `${label}: no evidence for p1`);
  }
  // The opened tasks come from the tablet route: without consumable teleports the completion opens nothing.
  assert.deepEqual(available('own completion, consumable teleports off'), available('no completion, consumable teleports off'), 'the tablet route');
});

test('the play fast path keeps the JS access order outside members content', { skip }, t => {
  t.diagnostic(`access.objects / access.locations order differs (same sets): ${JSON.stringify(accessOrderDiffers)}`);
  assert.deepEqual(accessOrderDiffers.filter(label => !/members/.test(label)), []);
});

// ---- worker publication of a non-default variant ---------------------------

async function startWorker(warmStoreDirectory, extraEnv = {}) {
  const { definitions, world } = native;
  const env = { ...process.env, ...extraEnv };
  delete env.RS3_WASM_SOLVER;
  const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), {
    env,
    workerData: { definitions, datasetSelection: selectedDataset.workerSelection(), datasetDigest: selectedDataset.digest,
      datasetOptions: { reviewedOverlays: true }, preparedDatasetStages: preparedDefinitionStages(definitions),
      world: { chunks: world.chunks, areas: world.areas, surface: world.surface }, extraRules: [], warmStoreDirectory },
  });
  for (;;) { const [message] = await once(worker, 'message'); if (message.type === 'ready') { worker.ready = message; break; } }
  return worker;
}
let sequence = 0;
// The reply and the progress messages posted for its request.
async function request(worker, message) {
  const id = ++sequence, progress = [];
  worker.postMessage({ id, ...message });
  for (;;) {
    const [reply] = await once(worker, 'message');
    if (reply.id !== id) continue;
    if (reply.type === 'progress') { progress.push(reply); continue; }
    if (reply.type) continue;
    assert.equal(reply.error, undefined, reply.error?.message);
    return { reply, progress };
  }
}

test('a cached-mode worker reports a missing variant pack, re-reports after eviction past cooldown, and picks up the published pack', { skip }, async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'rs3-cold-solver-phase2a-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const reportCooldownMs = 12000;
  const lane = await startWorker(directory, { RS3_COLD_SOLVER_REARM_COOLDOWN_MS: String(reportCooldownMs) });
  t.after(() => lane.terminate());
  assert.equal(lane.ready.coldSolverPack, 'missing', 'the default variant is reported at ready');
  const early = size => { const state = duo(size); for (const member of state.members) member.taskRules = { [EARLY_TRAVEL_UNLOCKS_RULE]: true }; return state; };
  const evaluate = (input, state) => request(lane, { type: 'evaluate', state, memberId: 'p1', input, reportProgress: true });
  const first = await evaluate('phase2a-early-1', early(18));
  const firstReportedAt = performance.now();
  const missing = first.progress.filter(message => message.coldSolverPack === 'missing');
  assert.deepEqual(missing.map(message => message.coldSolverVariant), [EARLY], 'only the newly evaluated variant is reported');
  assert.equal(first.progress.some(message => message.coldSolverHit === true), false, 'no pack, no solver run');
  const second = await evaluate('phase2a-early-2', early(17));
  assert.equal(second.progress.some(message => message.coldSolverPack === 'missing'), false, 'a reported variant is suppressed inside the cooldown');

  // The scheduler's maintenance request, in a calculator of its own.
  const publisher = await startWorker(directory);
  try {
    const { reply } = await request(publisher, coldSolverPackRequest(EARLY));
    assert.deepEqual([reply.result.published, reply.result.reason, reply.result.variant], [true, 'compiled', EARLY], JSON.stringify(reply.result));
    assert.equal(reply.result.state.variants[EARLY]?.status ?? 'idle', 'idle', 'publishing never loads the pack into the publisher');
    const again = await request(publisher, coldSolverPackRequest(EARLY));
    assert.equal(again.reply.result.reason, 'cached');
    const unknown = await request(publisher, { type: 'cold-solver-pack', coldSolverVariant: 'not-a-variant' });
    assert.deepEqual([unknown.reply.result.published, unknown.reply.result.reason], [false, 'unknown-variant']);

    // Evict the published pack before the lane loads it: once the report
    // cooldown and store recheck elapse, the lane must report the miss again
    // instead of staying stranded on JS discovery.
    rmSync(path.join(directory, 'cold-solver'), { recursive: true, force: true });
    const waitMs = Math.max(2100, reportCooldownMs + 250 - (performance.now() - firstReportedAt));
    await new Promise(resolve => setTimeout(resolve, waitMs));
    const afterEviction = await evaluate('phase2a-early-evicted', early(16));
    assert.equal(afterEviction.progress.some(message => message.coldSolverHit === true), false, 'evicted pack cannot serve the lane');
    assert.deepEqual(
      afterEviction.progress.filter(message => message.coldSolverPack === 'missing').map(message => message.coldSolverVariant),
      [EARLY],
      'a still-missing variant re-reports after cooldown so publication can recover',
    );
    const immediateRetry = await evaluate('phase2a-early-evicted-cooldown', early(15));
    assert.equal(immediateRetry.progress.some(message => message.coldSolverPack === 'missing'), false, 'repeat reports stay rate-limited inside cooldown');

    // Re-publish the evicted pack and confirm the lane loads it without restart.
    const republished = await request(publisher, coldSolverPackRequest(EARLY));
    assert.deepEqual([republished.reply.result.published, republished.reply.result.reason, republished.reply.result.variant], [true, 'compiled', EARLY]);
  } finally { await publisher.terminate(); }

  // The running lane rechecks the store and answers a new state with the solver.
  await new Promise(resolve => setTimeout(resolve, 2100));
  const third = await evaluate('phase2a-early-3', early(19));
  assert(third.progress.some(message => message.coldSolverHit === true), 'the published pack serves the lane without a restart');
  assert.equal(third.progress.some(message => message.coldSolverPack === 'missing'), false);
});
