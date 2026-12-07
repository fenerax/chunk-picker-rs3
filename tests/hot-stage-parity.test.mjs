// @test quick
// Phase 4D hot-stage rewrites keep their exact outputs. Each case compares the
// fast path with an inline copy of the previous implementation on seeded
// synthetic inputs, by deep equality and by serialized bytes (key order).
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChunkPlanningIndex, baseLocationId, chunkPlanningTaskKeys } from '../app/tasks/chunk-planning-index.mjs';
import { projectMapTaskLocations } from '../app/tasks/map-task-locations.mjs';
import { personalFacts, personalFactLevels, validateTransportFacts, evaluateTransportRoutes, transportBudget } from '../app/core/transport-access.mjs';
import { automaticSeedFacts, createPersonalBinder } from '../app/tasks/cold-solver/state-bind.mjs';
import { configureAutomaticTransport, deriveAutomaticTransport } from '../app/core/automatic-transport.mjs';
import { progressBelongsToMember, isGameProgressSource, sameRuneScapeName } from '../app/core/game-progress.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { recordedEquipment } from '../app/tasks/recorded-equipment.mjs';
import { equipmentTaskIdentity } from '../app/tasks/presentation.mjs';

const same = (actual, expected, message) => {
  assert.deepEqual(actual, expected, message);
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), message);
};
// Deterministic xorshift32: fixed seeds, no clocks.
function random(seed) {
  let x = seed >>> 0 || 1;
  const next = () => { x ^= x << 13; x >>>= 0; x ^= x >>> 17; x ^= x << 5; x >>>= 0; return x / 4294967296; };
  return { next, int: n => Math.floor(next() * n), pick: list => list[Math.floor(next() * list.length)], chance: p => next() < p };
}

// Previous projectMapTaskLocations: the full planning index, then its keys.
function referenceMapTaskLocations(definitions, result, world) {
  const isCustom = task => task?.id?.startsWith('custom:') || task?.id?.startsWith('rs3:task:custom:');
  const tasks = Array.isArray(result?.tasks) ? result.tasks : [];
  const references = result?.presentation?.tasks ?? [];
  const wanted = new Set();
  for (const reference of references) wanted.add(typeof reference === 'string' ? reference : reference?.id);
  const byId = new Map();
  for (const task of tasks) if (wanted.has(task.id)) byId.set(task.id, task);
  const candidates = new Map();
  for (const reference of references) {
    const task = byId.get(typeof reference === 'string' ? reference : reference?.id);
    if (task) candidates.set(task.id, task);
  }
  for (const task of tasks) if (isCustom(task)) candidates.set(task.id, task);
  const eligible = [...candidates.values()].filter(task => task.status === 'available'
    && task.obligation !== false && !task.hidden && !task.record?.NeverShow && !task.neverShow);
  if (!eligible.length) return {};
  const index = buildChunkPlanningIndex(definitions, { ...result, tasks: eligible }, world);
  const surfaceIds = world?.chunks instanceof Map ? new Set([...world.chunks.keys()].map(String)) : new Set(Object.keys(world?.chunks ?? {}));
  const projected = new Map(eligible.map(task => [task.id, new Set()]));
  for (const [location, rows] of index.byLocation) {
    const surfaceId = baseLocationId(location);
    if (!surfaceIds.has(surfaceId)) continue;
    for (const taskId of rows.keys()) projected.get(taskId)?.add(surfaceId);
  }
  return Object.fromEntries([...projected].map(([taskId, locations]) => [taskId, [...locations].sort()]));
}

const NAMES = { Object: ['Anvil', 'Furnace', 'Range'], NPC: ['Banker', 'Cook'], Monster: ['Goblin', 'Cow', 'Imp'], Shop: ['General store'], Spawn: ['Bones', 'Feather'] };
function planningFixture(seed) {
  const r = random(seed);
  const chunks = {}, surface = [], interiors = ['Puro-Puro', 'Dorgesh-Kaan', 'Keldagrim'];
  for (let i = 0; i < 24; i++) {
    const id = String(12000 + i * 7);
    const record = {};
    for (const kind of Object.keys(NAMES)) if (r.chance(0.45)) record[kind] = Object.fromEntries(NAMES[kind].filter(() => r.chance(0.5)).map(name => [name, r.chance(0.15) ? false : 1]));
    if (r.chance(0.3)) record.Sections = { 0: {}, [1 + r.int(2)]: { Object: { [r.pick(NAMES.Object)]: 1 } } };
    if (r.chance(0.12)) record.Name = r.pick(interiors);
    chunks[id] = record;
    if (r.chance(0.85)) surface.push(id);
  }
  for (const name of interiors) chunks[name] = r.chance(0.5) ? { Monster: { [r.pick(NAMES.Monster)]: 1 } } : {};
  const taskUnlocks = { Objects: { Anvil: { [surface[0]]: false, [surface[1]]: 'custom:gate' } }, Monsters: { Imp: { 'Puro-Puro': true, nowhere: true } } };
  const codeItems = { chunksPlus: { Town: [surface[2], surface[3], 'unknown-chunk'] }, objectsPlus: { 'Anvil+': ['Anvil', 'Furnace'] }, monstersPlus: {} };
  const definitions = { chunks, taskUnlocks, codeItems, clues: { easy: { [surface[4]]: { x: 1 } } } };
  const world = { chunks: new Map(surface.map(id => [id, {}])), areas: new Map([['Keldagrim', {}]]) };
  const fields = ['Objects', 'NPCs', 'Monsters', 'Monster', 'Shops', 'Spawns', 'Items'];
  const kindOf = { Objects: 'Object', NPCs: 'NPC', Monsters: 'Monster', Monster: 'Monster', Shops: 'Shop', Spawns: 'Spawn', Items: 'Spawn' };
  const tasks = [];
  for (let i = 0; i < 90; i++) {
    const id = r.chance(0.08) ? `custom:${i}` : r.chance(0.05) ? `rs3:task:custom:${i}` : `rs3:Extra:task-${i}`;
    const record = {};
    if (r.chance(0.4)) record.Chunks = [r.chance(0.2) ? 'Town' : r.chance(0.2) ? `${r.pick(surface)}-1*` : r.pick([...surface, ...interiors, 'missing'])];
    for (const field of fields) if (r.chance(0.25)) record[field] = [r.chance(0.1) && field === 'Objects' ? 'Anvil+' : r.pick(NAMES[kindOf[field]])];
    if (r.chance(0.2)) record.SourceLocations = [{ field: r.pick(fields), name: r.pick(NAMES.Monster.concat(NAMES.Object)), ...(r.chance(0.5) ? { locations: [r.pick(surface)] } : {}) }];
    if (r.chance(0.05)) record.NeverShow = true;
    const sources = [];
    if (r.chance(0.3)) sources.push({ kind: 'drop', name: 'x', location: r.pick([...surface, `${r.pick(surface)}-0`, 'missing']) });
    if (r.chance(0.2)) sources.push({ kind: 'objects', name: 'y', locations: r.chance(0.5) ? r.pick(surface) : [r.pick(surface), r.pick(interiors)] });
    if (r.chance(0.15)) sources.push({ kind: 'chunks', name: r.pick([...surface, ...interiors]) });
    tasks.push({ id, label: id, category: 'Extra', record, status: r.chance(0.8) ? 'available' : 'blocked',
      ...(r.chance(0.1) ? { hidden: true } : {}), ...(r.chance(0.08) ? { obligation: false } : {}), ...(sources.length ? { sources } : {}) });
  }
  if (r.chance(0.5)) tasks.push({ ...tasks[3], record: { Chunks: [r.pick(surface)] } });
  const presented = tasks.filter(() => r.chance(0.7)).map(task => r.chance(0.5) ? task.id : { id: task.id });
  return { definitions, world, result: { tasks, presentation: { tasks: presented } } };
}

test('map task locations from planning keys equal the full planning index projection', () => {
  for (let seed = 1; seed <= 60; seed++) {
    const { definitions, world, result } = planningFixture(seed);
    same(projectMapTaskLocations(definitions, result, world), referenceMapTaskLocations(definitions, result, world), `seed ${seed}`);
    // A plain-object world and no world use the same location rule.
    const plainWorld = { chunks: Object.fromEntries(world.chunks) };
    same(projectMapTaskLocations(definitions, result, plainWorld), referenceMapTaskLocations(definitions, result, plainWorld), `seed ${seed} plain`);
  }
});

test('planning keys per task are exactly the full index rows per task', () => {
  for (let seed = 101; seed <= 130; seed++) {
    const { definitions, world, result } = planningFixture(seed);
    const index = buildChunkPlanningIndex(definitions, result, world), expected = new Map();
    for (const [key, rows] of index.byLocation) for (const taskId of rows.keys()) {
      if (!expected.has(taskId)) expected.set(taskId, new Set());
      expected.get(taskId).add(key);
    }
    const actual = chunkPlanningTaskKeys(definitions, result.tasks, world);
    assert.deepEqual(new Set(actual.keys()), new Set(expected.keys()), `seed ${seed} tasks`);
    for (const [taskId, keys] of expected) assert.deepEqual([...actual.get(taskId)].sort(), [...keys].sort(), `seed ${seed} ${taskId}`);
  }
});

// Previous personalFacts: Array#includes over every saved task.
function referencePersonalFacts(state, member, injected) {
  const explicit = validateTransportFacts(injected ?? member.transportFacts ?? {});
  const levels = { ...(member.passiveLevels ?? {}) }, quests = {};
  for (const [skill, observation] of Object.entries(member.skillProgress ?? {})) if (progressBelongsToMember(observation, member)) levels[skill] = observation.level;
  for (const [id, observation] of Object.entries(member.questProgress ?? {})) if (progressBelongsToMember(observation, member)
    && member.completedTasks?.includes(id)) quests[observation.title] = true;
  for (const task of state.tasks ?? []) if (task.category === 'Quest' && member.completedTasks?.includes(task.id)) {
    const observation = member.questProgress?.[task.id];
    if (!observation || !isGameProgressSource(observation.source) || sameRuneScapeName(observation.runescapeName, member.runescapeName)) quests[task.label] = true;
  }
  return { ...explicit, levels: { ...levels, ...explicit.levels }, quests: { ...quests, ...explicit.quests } };
}
// Previous automaticSeedFacts quest/level projection.
function referenceSeedFacts(state, member) {
  const explicit = member.transportFacts ?? {};
  const facts = Object.fromEntries(['levels', 'quests', 'items', 'currencies', 'conditions', 'confirmations'].map(field => [field, { ...explicit[field] }]));
  for (const [skill, observation] of Object.entries(member.skillProgress ?? {})) if (progressBelongsToMember(observation, member)
    && Number.isSafeInteger(observation.level) && observation.level >= 1) facts.levels[skill] = observation.level;
  for (const [id, observation] of Object.entries(member.questProgress ?? {})) if (progressBelongsToMember(observation, member)
    && member.completedTasks?.includes(id)) facts.quests[observation.title] = true;
  for (const task of state.tasks ?? []) if (task.category === 'Quest' && member.completedTasks?.includes(task.id)) {
    const observation = member.questProgress?.[task.id];
    if (!observation || progressBelongsToMember(observation, member)) facts.quests[task.label] = true;
  }
  return facts;
}

function progressFixture(seed) {
  const r = random(seed);
  const tasks = [];
  for (let i = 0; i < 160; i++) {
    const category = r.pick(['Quest', 'Quest', 'Skill', 'Extra', 'Diary']);
    tasks.push({ id: `rs3:${category}:t${i}`, label: `${category} ${i % 40}`, category });
  }
  tasks.push({ ...tasks.find(task => task.category === 'Quest'), label: 'Duplicate quest row' });
  const ids = tasks.map(task => task.id);
  const sources = ['game-plugin', 'runemetrics', 'manual', undefined];
  const member = (id, name) => {
    const completedTasks = ids.filter(() => r.chance(0.3));
    if (completedTasks.length) completedTasks.push(completedTasks[0], 'rs3:Quest:not-in-catalogue');
    const questProgress = {}, skillProgress = {};
    for (const taskId of ids.filter(() => r.chance(0.15)).concat('rs3:Quest:not-in-catalogue')) {
      const source = r.pick(sources);
      questProgress[taskId] = { title: `Title ${taskId.slice(-3)}`, source, memberId: r.chance(0.7) ? id : 'someone-else',
        runescapeName: r.chance(0.7) ? name : 'Other Name' };
    }
    for (const skill of ['Magic', 'Agility', 'Woodcutting']) if (r.chance(0.6)) skillProgress[skill] = { level: r.chance(0.9) ? 1 + r.int(98) : 'x',
      source: r.pick(sources), memberId: id, runescapeName: r.chance(0.8) ? name : 'Other Name' };
    const transportFacts = r.chance(0.5) ? { levels: { Magic: 1 + r.int(98) }, quests: { 'Title 007': r.chance(0.5) }, items: { 'Law rune': r.int(5) } } : undefined;
    return { id, name, runescapeName: name, completedTasks, questProgress, skillProgress,
      ...(r.chance(0.6) ? { passiveLevels: { Agility: 1 + r.int(50), Magic: 1 } } : {}), ...(transportFacts ? { transportFacts } : {}) };
  };
  return { tasks, members: [member('p1', 'Demo One'), member('p2', 'Demo Two')] };
}

test('personal transport facts with set lookups equal the includes projection', () => {
  for (let seed = 1; seed <= 80; seed++) {
    const state = progressFixture(seed);
    for (const member of state.members) {
      same(personalFacts(state, member), referencePersonalFacts(state, member), `seed ${seed} ${member.id}`);
      const injected = { levels: { Woodcutting: 40 }, quests: { 'Quest 3': false } };
      same(personalFacts(state, member, injected), referencePersonalFacts(state, member, injected), `seed ${seed} ${member.id} injected`);
      same(personalFactLevels(member, validateTransportFacts(member.transportFacts ?? {})), referencePersonalFacts(state, member).levels, `seed ${seed} ${member.id} levels`);
      same(automaticSeedFacts(state, member), referenceSeedFacts(state, member), `seed ${seed} ${member.id} seed facts`);
    }
  }
});

test('non-array completions and invalid declarations keep their previous behavior', () => {
  const state = { tasks: [{ id: 'rs3:Quest:a', label: 'A', category: 'Quest' }] };
  for (const completedTasks of [undefined, null]) {
    const member = { id: 'p1', completedTasks };
    same(personalFacts(state, member), referencePersonalFacts(state, member));
    same(automaticSeedFacts(state, member), referenceSeedFacts(state, member));
  }
  const invalid = { id: 'p1', completedTasks: [], transportFacts: { levels: { Magic: 0 } } };
  assert.throws(() => personalFacts(state, invalid), TypeError);
  assert.throws(() => personalFactLevels(invalid, validateTransportFacts(invalid.transportFacts)), TypeError);
});

// Automatic and explicit transport within one evaluation memo: the memoized
// facts and travel signature return the same rows, budgets and contexts.
const requirements = extra => ({ levels: {}, quests: [], items: [], fare: null, conditions: [], confirmations: [], ...extra });
const station = (id, chunkId) => ({ id, name: id, chunkId, locationId: `${chunkId}-0`,
  x: (Number(chunkId) >> 8) * 64 + 1, y: (Number(chunkId) & 255) * 64 + 1, mapId: 28, plane: 0, coordinateEvidence: 'synthetic coordinate' });
const route = (id, extra = {}) => ({ id, name: id, from: 'home', to: 'away', kind: 'teleport', members: false, f2p: true, requirements: requirements(), ...extra });
const worldOptions = { cacheWalking: false, cacheResources: false, cacheArchaeology: false, metadataCorrections: false, equipmentCorrections: false,
  retainedTaskCorrections: false, cacheShops: false, lodestones: [] };
function transportFixture(automatic) {
  const definitions = { chunks: { '12853': { Spawn: { 'Air rune': 1 } }, '13108': { Spawn: { 'Law rune': 1 } }, '11569': {} },
    sections: { '12853': { '0': [] }, '13108': { '0': [] }, '11569': { '0': [] } },
    walkableChunks: ['12853', '13108', '11569'], walkableChunksF2P: ['12853', '13108', '11569'], challenges: {}, codeItems: {} };
  const world = buildWorld(definitions, worldOptions);
  const state = createGroupState([{ id: 'actor1', name: 'Player', unlocked: ['12853'] }, { id: 'reed', name: 'Reed', unlocked: ['11569'] }]);
  Object.assign(state.rules, { 'travel.automatic': automatic, 'access.transport': true, 'content.f2p': false });
  state.tasks = [{ id: 'rs3:Quest:golem', label: 'The Golem', category: 'Quest' }, { id: 'rs3:Quest:other', label: 'Other', category: 'Quest' }];
  state.members[0].completedTasks = ['rs3:Quest:golem'];
  state.members[0].transportFacts = { items: { 'Law rune': 3 }, levels: { Magic: 60 } };
  state.members[0].teleports = [{ id: 'home-teleport', destination: '12853', available: true, consumable: false }];
  state.members[1].teleports = [{ id: 'home-teleport', destination: '11569', available: true, consumable: false }];
  world.transportRoutes = { stations: [station('home', '12853'), station('away', '13108'), station('partner', '11569')], routes: [
    route('golem', { requirements: requirements({ quests: ['The Golem'] }) }),
    route('other', { requirements: requirements({ quests: ['Other'], levels: { Magic: 50 } }) }),
    route('runes', { consumable: true, requirements: requirements({ items: ['Law rune'] }) }),
    route('ferry', { to: 'partner', kind: 'ferry', bidirectional: true, requirements: requirements({ fare: { currency: 'coins', amount: 30 } }) }),
  ] };
  const baseline = { training: { Magic: { level: 70 } }, access: { bases: ['12853'], sections: [] },
    items: [{ name: 'Law rune', sources: [{ kind: 'drop', location: '12853' }] }] };
  configureAutomaticTransport(world, { definitions, engine: { evaluate: () => baseline } });
  return { world, state };
}

for (const automatic of [false, true]) test(`memoized transport facts and signatures keep rows, budgets and contexts (automatic ${automatic})`, () => {
  const { world, state } = transportFixture(automatic);
  for (const memberId of ['actor1', 'reed']) {
    const plain = evaluateTransportRoutes(world, state, memberId, { transportRoutes: world.transportRoutes, returnProofCache: false });
    const transportMemo = {};
    const options = { transportRoutes: world.transportRoutes, transportMemo };
    same(evaluateTransportRoutes(world, state, memberId, options), plain, `${memberId} routes`);
    same(evaluateTransportRoutes(world, state, memberId, { ...options, _physical: true }),
      evaluateTransportRoutes(world, state, memberId, { transportRoutes: world.transportRoutes, _physical: true, returnProofCache: false }), `${memberId} physical`);
    same(transportBudget(state, memberId, undefined, world, undefined, transportMemo), transportBudget(state, memberId, undefined, world), `${memberId} budget`);
    if (automatic) {
      const context = deriveAutomaticTransport(world, state, memberId, { transportMemo });
      assert.equal(deriveAutomaticTransport(world, state, memberId, { transportMemo }), context);
      same(context.facts, deriveAutomaticTransport(world, state, memberId).facts, `${memberId} context`);
    }
  }
  // Reusing one evaluation memo across distinct state objects and distinct
  // injected-facts objects must never serve stale routes, budgets or contexts.
  const sharedMemo = {};
  const baseRoutes = evaluateTransportRoutes(world, state, 'actor1', { transportRoutes: world.transportRoutes, transportMemo: sharedMemo });
  assert.equal(baseRoutes.find(r => r.id === 'other').available, false);
  const nextState = structuredClone(state);
  nextState.members[0].completedTasks.push('rs3:Quest:other');
  nextState.members[0].transportFacts = { items: { 'Law rune': 7 }, levels: { Magic: 60 }, currencies: { coins: 40 } };
  const nextRoutes = evaluateTransportRoutes(world, nextState, 'actor1', { transportRoutes: world.transportRoutes, transportMemo: sharedMemo });
  assert.equal(nextRoutes.find(r => r.id === 'other').available, true, 'distinct state invalidates memoized routes');
  assert.equal(nextRoutes.find(r => r.id === 'ferry').available, true, 'distinct state updates ferry route');
  same(nextRoutes, evaluateTransportRoutes(world, nextState, 'actor1', { transportRoutes: world.transportRoutes, returnProofCache: false }), 'distinct state routes match unmemoized');
  same(transportBudget(nextState, 'actor1', undefined, world, undefined, sharedMemo), transportBudget(nextState, 'actor1', undefined, world), 'distinct state budget matches unmemoized');
  if (automatic) {
    const firstCtx = deriveAutomaticTransport(world, state, 'actor1', { transportMemo: sharedMemo });
    const nextCtx = deriveAutomaticTransport(world, nextState, 'actor1', { transportMemo: sharedMemo });
    assert.notEqual(nextCtx, firstCtx);
    assert.equal(firstCtx.facts.quests.Other, undefined);
    assert.equal(nextCtx.facts.quests.Other, true, 'distinct state invalidates memoized travel signature');
    same(nextCtx.facts, deriveAutomaticTransport(world, nextState, 'actor1').facts, 'distinct state context matches unmemoized');
  }
  const injectedA = { actor1: { items: { 'Law rune': 1 }, levels: { Magic: 60 }, currencies: { coins: 10 } } };
  const injectedB = { actor1: { items: { 'Law rune': 9 }, levels: { Magic: 60 }, currencies: { coins: 100 } } };
  const routesA = evaluateTransportRoutes(world, state, 'actor1', { transportRoutes: world.transportRoutes, transportFactsByMember: injectedA, transportMemo: sharedMemo });
  const routesB = evaluateTransportRoutes(world, state, 'actor1', { transportRoutes: world.transportRoutes, transportFactsByMember: injectedB, transportMemo: sharedMemo });
  assert.equal(routesA.find(r => r.id === 'ferry').available, false);
  assert.equal(routesB.find(r => r.id === 'ferry').available, true, 'distinct injected facts invalidate memoized routes');
  assert.equal(transportBudget(state, 'actor1', injectedA, world, undefined, sharedMemo)['currencies:coins'], 10);
  assert.equal(transportBudget(state, 'actor1', injectedB, world, undefined, sharedMemo)['currencies:coins'], 100, 'distinct injected facts invalidate memoized budget');
  if (automatic) {
    const ctxA = deriveAutomaticTransport(world, state, 'actor1', { transportFactsByMember: injectedA, transportMemo: sharedMemo });
    const ctxB = deriveAutomaticTransport(world, state, 'actor1', { transportFactsByMember: injectedB, transportMemo: sharedMemo });
    assert.notEqual(ctxB, ctxA);
    assert.equal(ctxA.facts.currencies.coins, 10);
    assert.equal(ctxB.facts.currencies.coins, 100, 'distinct injected facts invalidate memoized travel signature');
  }
  // Declarations are still validated when automatic routes never read them.
  const invalidState = structuredClone(state);
  invalidState.members[0].transportFacts = { levels: { Magic: 0 } };
  assert.throws(() => evaluateTransportRoutes(world, invalidState, 'actor1', { transportRoutes: world.transportRoutes, transportMemo: sharedMemo }), TypeError);
  assert.throws(() => transportBudget(invalidState, 'actor1', undefined, world, undefined, sharedMemo), TypeError);
});

test('cold-solver scope check rejects malformed state.tasks rows before transport binding', () => {
  const definitions = {
    chunks: { '12854': { Spawn: { Flour: 1 } }, '12855': {} },
    walkableChunks: ['12854', '12855'], walkableChunksF2P: ['12854', '12855'], equipment: {},
    challenges: { Cooking: { 'Bake bread': { Level: 1, Items: ['Flour'], Output: ['Bread'], Chunks: ['12854'] } } },
  };
  const world = buildWorld(definitions, worldOptions);
  const accessIndex = { world, nodes: new Map(), resolve: id => id, retained: { nodes: new Map() } };
  const binder = createPersonalBinder(
    { compiled: [], byId: new Map(), unsupportedTasks: new Set(), definitions, accessIndex, skillCaps: { Cooking: 99 }, f2pCap: () => 99, plainLabel: s => s },
    { skills: ['Cooking'], recorded: [], controls: [] },
  );
  for (const [label, tasks] of [['null row', [null]], ['sparse row', [, {}]], ['non-array', 'bad']]) {
    const s = createGroupState([{ id: 'actor1', name: 'Player', unlocked: ['12854'] }]);
    s.rules['access.transport'] = true;
    s.tasks = tasks;
    const problems = binder.scopeProblems(s, 'actor1');
    assert.ok(problems.includes('state.tasks shape'), `${label}: reported as scope problem`);
  }
});

test('recordedEquipment uses one enumeration snapshot, tolerates undefined rows and short-circuits PickerId', () => {
  const swordId = equipmentTaskIdentity('Sword', { slot: 'Weapon' }).id;
  // 1. Proxy that flips key order between enumerations still attributes Sword to Sword.
  let reads = 0;
  const backing = { Sword: { slot: 'Weapon' }, Axe: { slot: 'Weapon' } };
  const equipment = new Proxy(backing, {
    ownKeys() { return ++reads % 2 === 1 ? ['Sword', 'Axe'] : ['Axe', 'Sword']; },
    getOwnPropertyDescriptor(target, prop) { return Reflect.getOwnPropertyDescriptor(target, prop); },
  });
  const matched = recordedEquipment({ completedTasks: [swordId], obtainedEquipment: [] }, { equipment });
  assert.equal(matched.length, 1);
  assert.equal(matched[0].name, 'Sword');
  assert.equal(matched[0].taskId, swordId);

  // 2. Undefined equipment value with no completion evidence returns [] without throwing.
  assert.deepEqual(recordedEquipment({ completedTasks: [], obtainedEquipment: [] }, { equipment: { Sword: undefined } }), []);

  // 3. Explicit PickerEntityId short-circuits PickerId getter on both miss and cache hit.
  const entry = { slot: 'Weapon', PickerEntityId: 'rs3:entity:item:test-sword' };
  Object.defineProperty(entry, 'PickerId', {
    enumerable: true,
    get() { throw new Error('PickerId must not be read when PickerEntityId is set'); },
  });
  const explicitId = equipmentTaskIdentity('Sword', { PickerEntityId: 'rs3:entity:item:test-sword' }).id;
  const first = recordedEquipment({ completedTasks: [explicitId], obtainedEquipment: [] }, { equipment: { Sword: entry } });
  const second = recordedEquipment({ completedTasks: [explicitId], obtainedEquipment: [] }, { equipment: { Sword: entry } });
  assert.equal(first[0].taskId, explicitId);
  assert.deepEqual(second, first);

  // 4. Mutating PickerEntityId on a cached entry updates the resolved taskId.
  const mutable = { slot: 'Weapon', PickerEntityId: 'rs3:entity:item:first-sword' };
  const firstMutId = equipmentTaskIdentity('Sword', mutable).id;
  assert.equal(recordedEquipment({ completedTasks: [firstMutId], obtainedEquipment: [] }, { equipment: { Sword: mutable } }).length, 1);
  mutable.PickerEntityId = 'rs3:entity:item:second-sword';
  const secondMutId = equipmentTaskIdentity('Sword', mutable).id;
  assert.equal(recordedEquipment({ completedTasks: [firstMutId], obtainedEquipment: [] }, { equipment: { Sword: mutable } }).length, 0);
  assert.equal(recordedEquipment({ completedTasks: [secondMutId], obtainedEquipment: [] }, { equipment: { Sword: mutable } })[0].taskId, secondMutId);
});
