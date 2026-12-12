import test from 'node:test';
import assert from 'node:assert/strict';
import { affordableTransportPaths, addTransportCosts, affordableTransportCost } from '../app/core/transport-access.mjs';
import { evaluateEquipment } from '../app/tasks/equipment.mjs';
import { buildAccessIndex, calculateAccess, collectBaseItemSources } from '../app/tasks/access.mjs';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { resolveSavedTaskId, resolvePersistedIdentity } from '../app/tasks/fact-projection.mjs';

test('affordableTransportPaths with globalFrom/globalToBySource matches explicit bipartite edges and via trails', () => {
  const nodes = ['A', 'B', 'C', 'D', 'E'];
  const baseGraph = new Map([
    ['A', [{ to: 'B', cost: {} }]],
    ['B', [{ to: 'C', cost: { 'currencies:coins': 10 } }]],
    ['D', [{ to: 'E', cost: {} }]],
  ]);
  const globalFrom = [
    { to: 'D', cost: { 'items:Ring': 1 }, detail: 'Ring teleport' },
    { to: 'E', cost: { 'currencies:coins': 5 }, detail: 'Cheap charter' },
  ];
  const explicitGraph = new Map();
  for (const id of nodes) explicitGraph.set(id, [...(baseGraph.get(id) ?? [])]);
  for (const edge of globalFrom) {
    for (const from of nodes) explicitGraph.get(from).push({ to: edge.to, cost: edge.cost, detail: edge.detail });
  }
  const budget = { 'items:Ring': 1, 'currencies:coins': 12 };
  const viaExplicit = new WeakMap(), viaGlobal = new WeakMap();
  const expected = affordableTransportPaths([{ id: 'A' }], explicitGraph, budget, viaExplicit);
  const actual = affordableTransportPaths([{ id: 'A' }], baseGraph, budget, viaGlobal, { globalFrom });
  assert.deepEqual([...actual.keys()].sort(), [...expected.keys()].sort());
  for (const id of expected.keys()) {
    assert.deepEqual(actual.get(id), expected.get(id), `outward pareto costs for ${id}`);
  }

  // Reverse broadcast via globalToBySource matches explicit bipartite reverse edges.
  const reverseBase = new Map();
  for (const [from, edges] of baseGraph) for (const edge of edges) {
    const list = reverseBase.get(edge.to) ?? [];
    list.push({ to: from, cost: edge.cost });
    reverseBase.set(edge.to, list);
  }
  const explicitReverse = new Map();
  for (const id of nodes) explicitReverse.set(id, [...(reverseBase.get(id) ?? [])]);
  const globalToBySource = new Map();
  for (const edge of globalFrom) {
    for (const target of nodes) explicitReverse.get(edge.to).push({ to: target, cost: edge.cost, detail: edge.detail });
    const list = globalToBySource.get(edge.to) ?? [];
    list.push({ cost: edge.cost, detail: edge.detail });
    globalToBySource.set(edge.to, list);
  }
  for (const target of nodes) explicitReverse.get('A').push({ to: target, cost: {}, detail: 'Home lodestone' });
  globalToBySource.set('A', [{ cost: {}, detail: 'Home lodestone' }]);

  const backExpected = affordableTransportPaths([{ id: 'A' }, { id: 'D' }], explicitReverse, budget);
  const backActual = affordableTransportPaths([{ id: 'A' }, { id: 'D' }], reverseBase, budget, undefined, { globalToBySource, allNodes: nodes });
  assert.deepEqual([...backActual.keys()].sort(), [...backExpected.keys()].sort());
  for (const id of backExpected.keys()) {
    assert.deepEqual(backActual.get(id), backExpected.get(id), `reverse pareto costs for ${id}`);
  }
  assert.deepEqual(addTransportCosts({ 'items:Ring': 1 }, { 'items:Ring': 1, 'currencies:coins': 5 }), { 'items:Ring': 2, 'currencies:coins': 5 });
  assert.equal(affordableTransportCost({ 'items:Ring': 1 }, budget), true);
  assert.equal(affordableTransportCost({ 'items:Ring': 2 }, budget), false);
});

test('compact evaluateEquipment matches full tasks, catalogue and alternatives across dual-wield, shield, ammo and Prayer', () => {
  const definitions = {
    equipment: {
      'Bronze crossbow': { slot: 'main hand weapon', class: 'ranged', tier: 10, ability_damage: 96, accuracy: 200, speed: 5, members: false },
      'Iron crossbow': { slot: 'main hand weapon', class: 'ranged', tier: 20, ability_damage: 192, accuracy: 400, speed: 5, members: false },
      'Steel crossbow': { slot: 'main hand weapon', class: 'ranged', tier: 30, ability_damage: 288, accuracy: 600, speed: 5, members: false },
      'Steel crossbow B': { slot: 'main hand weapon', class: 'ranged', tier: 30, ability_damage: 288, accuracy: 600, speed: 5, members: false },
      'Off-hand bronze crossbow': { slot: 'off-hand weapon', class: 'ranged', tier: 10, ability_damage: 48, accuracy: 200, speed: 5, members: false },
      'Off-hand steel crossbow': { slot: 'off-hand weapon', class: 'ranged', tier: 30, ability_damage: 144, accuracy: 600, speed: 5, members: false },
      'Off-hand steel crossbow B': { slot: 'off-hand weapon', class: 'ranged', tier: 30, ability_damage: 144, accuracy: 600, speed: 5, members: false },
      'Oak shield': { slot: 'off-hand', class: 'ranged', tier: 20, armour: 120, lp: 0, accuracy: 0, members: false },
      'Willow shield': { slot: 'off-hand', class: 'ranged', tier: 30, armour: 200, lp: 50, accuracy: 0, members: false },
      'Bronze bolts': { slot: 'ammo', class: 'ranged', tier: 10, ability_damage: 96, members: false },
      'Steel bolts': { slot: 'ammo', class: 'ranged', tier: 30, ability_damage: 288, members: false },
      'Steel bow': { slot: '2h weapon', class: 'ranged', tier: 30, ability_damage: 288, accuracy: 600, speed: 5, members: false },
      'Steel arrows': { slot: 'ammo', class: 'ranged', tier: 30, ability_damage: 288, members: false },
      'Prayer mace': { slot: 'main hand weapon', class: 'melee', tier: 20, ability_damage: 192, accuracy: 400, prayer: 5, members: false },
      'Prayer book': { slot: 'off-hand', class: 'all', tier: 20, armour: 50, prayer: 4, members: false },
      'Leather body': { slot: 'torso', class: 'ranged', tier: 10, armour: 80, ranged_damage: 5, members: false },
      'Hardleather body': { slot: 'torso', class: 'ranged', tier: 20, armour: 140, ranged_damage: 10, members: false },
    },
    codeItems: {
      ammoTools: {
        'Bolts[+]': { 'Bronze crossbow': true, 'Iron crossbow': true, 'Steel crossbow': true, 'Steel crossbow B': true, 'Off-hand bronze crossbow': true, 'Off-hand steel crossbow': true, 'Off-hand steel crossbow B': true },
        'Arrows[+]': { 'Steel bow': true },
        'No ammo': { 'Prayer mace': true },
      },
      itemsPlus: {
        'Bolts[+]': ['Bronze bolts', 'Steel bolts'],
        'Arrows[+]': ['Steel arrows'],
      },
    },
    challenges: {},
  };
  const result = {
    tasks: [],
    equipment: Object.keys(definitions.equipment).map(name => ({
      name, obligation: true, slot: definitions.equipment[name].slot, class: definitions.equipment[name].class,
      sources: [{ kind: 'shop', source: 'Test shop', location: '12850', own: true }],
    })),
    access: { areas: [] },
    training: { Ranged: { level: 99, primary: true }, Attack: { level: 99, primary: true } },
    metrics: { playOnly: true },
  };
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.rules = { 'content.f2p': false };
  for (const extraRules of [
    {},
    { 'Show Best in Slot 1H and 2H': true, 'Show Best in Slot Shield': true },
    { 'Show Best in Slot Prayer Tasks': true, 'BIS Prayer': true },
    { 'Show Best in Slot Defensive Tasks': true },
  ]) {
    state.taskRules = extraRules;
    const full = evaluateEquipment(result, state, 'p1', definitions, { compact: false });
    const compact = evaluateEquipment(result, state, 'p1', definitions, { compact: true });
    assert.deepEqual(compact.tasks.map(t => ({ id: t.id, goals: t.equipmentGoals, label: t.record.Label })),
      full.tasks.map(t => ({ id: t.id, goals: t.equipmentGoals, label: t.record.Label })));
    assert.deepEqual(compact.catalogue.map(t => ({ id: t.id, goals: t.equipmentGoals, label: t.record.Label })),
      full.catalogue.map(t => ({ id: t.id, goals: t.equipmentGoals, label: t.record.Label })));
    assert.deepEqual(compact.alternatives, full.alternatives);
  }
});

test('hoisted Members base item source collection preserves order, shared drop tables and invalidation', () => {
  const definitions = {
    chunks: {
      '12850': { Monster: { Imp: true, Goblin: true }, Object: { Crate: true } },
      '12851': { Monster: { Imp: true, Goblin: true }, Object: { Crate: true } },
    },
    walkableChunks: ['12850', '12851'],
    walkableChunksF2P: ['12850', '12851'],
    drops: {
      Imp: { Beads: { '1': '1/10' }, 'RareDropTable+': { '1': '1/16' } },
      Goblin: { Bones: { '1': 'Always' }, 'RareDropTable+': { '1': '1/16' } },
    },
    objectItems: {
      Crate: { 'Bronze dagger': '1/4', 'RareDropTable+': '1/32' },
    },
    codeItems: {
      dropTables: {
        'RareDropTable+': { 'Loop half of a key': '1/20', 'GemDropTableLegends+': '1/10' },
        'GemDropTableLegends+': { 'Dragon spear': '1/100' },
      },
    },
    challenges: {},
  };
  const index = buildAccessIndex(definitions, { cacheWalking: false, cacheResources: false, cacheArchaeology: false });
  const state = createGroupState([{ id: 'p1', name: 'P1', unlocked: ['12850', '12851'] }]);
  state.rules = { 'content.f2p': false };
  const access = calculateAccess(index, state, 'p1');
  const expansionCache = new Map(), entityCache = new Map();

  // Without Legends' Quest
  const r1 = collectBaseItemSources(definitions, access, { rules: { F2P: false }, validTasks: new Set(), expansionCache, entityCache });
  assert.equal(r1.items.has('Loop half of a key'), true);
  assert.equal(r1.items.has('Dragon spear'), false);
  // Source order must be location outer, monster/drop inner (12850 before 12851 for Imp, then 12850 before 12851 for Goblin)
  const keyLocs = r1.sources.get('Loop half of a key').map(s => `${s.kind}:${s.source}@${s.location}`);
  assert.deepEqual(keyLocs, [
    'drop:Imp@12850', 'drop:Imp@12851',
    'drop:Goblin@12850', 'drop:Goblin@12851',
    'object:Crate@12850', 'object:Crate@12851',
  ]);

  // With Legends' Quest (must invalidate cached expansion & entity entries)
  const legends = new Set(["Quest\u0000~|Legends' Quest|~ Complete the quest"]);
  const r2 = collectBaseItemSources(definitions, access, { rules: { F2P: false }, validTasks: legends, expansionCache, entityCache });
  assert.equal(r2.items.has('Dragon spear'), true);
  assert.equal(r2.sources.get('Dragon spear').length, 6);

  // The engine replaces natural locations with Sets as tasks build objects.
  // A cached drop template must follow those locations, including their order.
  access.locations.set('Object:Crate', new Set(['12851', '12850']));
  const built = collectBaseItemSources(definitions, access, { rules: { F2P: false }, validTasks: legends, expansionCache, entityCache });
  assert.deepEqual(built.sources.get('Bronze dagger').map(row => row.location), ['12851', '12850']);
  assert.deepEqual(r2.sources.get('Bronze dagger').map(row => row.location), ['12850', '12851']);

  // Backlogging Imp must remove Imp drops while preserving Goblin & Crate drops
  state.members[0].sourceBacklogs = { monsters: { Imp: true } };
  const accessBacklogged = calculateAccess(index, state, 'p1');
  const r3 = collectBaseItemSources(definitions, accessBacklogged, { rules: { F2P: false }, validTasks: legends });
  assert.equal(r3.items.has('Beads'), false);
  assert.equal(r3.items.has('Bones'), true);
  assert.deepEqual(r3.sources.get('Loop half of a key').map(s => `${s.kind}:${s.source}@${s.location}`), [
    'drop:Goblin@12850', 'drop:Goblin@12851', 'object:Crate@12850', 'object:Crate@12851',
  ]);
});

test('resolveSavedTaskId fast path matches resolvePersistedIdentity across missing, resolved, ambiguous and category-scoped aliases', () => {
  const registry = {
    entries: {
      'rs3:task:a': { category: 'Mining', aliases: ['rs3:Mining:OldA'] },
      'rs3:task:b': { category: 'Smithing', aliases: ['rs3:Smithing:Shared'] },
      'rs3:task:c': { category: 'Cooking', aliases: ['rs3:Cooking:Shared'] },
    },
    aliases: {
      'rs3:Mining:OldA': 'rs3:task:a',
      'rs3:Smithing:Shared': ['rs3:task:b', 'rs3:task:c'],
    },
  };
  for (const [id, category] of [
    ['rs3:task:a', undefined],
    ['rs3:task:a', 'Mining'],
    ['rs3:task:unknown', undefined],
    ['rs3:Mining:OldA', undefined],
    ['rs3:Mining:OldA', 'Mining'],
    ['rs3:Mining:OldA', 'Cooking'],
    ['rs3:Smithing:Shared', undefined],
    ['rs3:Smithing:Shared', 'Smithing'],
    ['rs3:Smithing:Shared', 'Cooking'],
  ]) {
    const ref = resolvePersistedIdentity(id, registry, category);
    const expected = ref.status === 'resolved' ? ref.id : id;
    assert.equal(resolveSavedTaskId(registry, id, category), expected, `${id} (${category})`);
  }
});

test('duo custom teleport and source backlog edits invalidate cached engine evaluations cleanly', () => {
  const definitions = {
    chunks: {
      '12850': { Object: { Furnace: true }, Spawn: { 'Copper ore': 1 } },
      '12854': { Object: { Anvil: true }, Spawn: { 'Tin ore': 1 } },
    },
    sections: { '12850': { '0': [] }, '12854': { '0': [] } },
    walkableChunks: ['12850', '12854'],
    walkableChunksF2P: ['12850', '12854'],
    challenges: {
      Extra: {
        'Use partner anvil': { Objects: ['Anvil'] },
        'Collect tin': { Items: ['Tin ore'] },
      },
    },
    codeItems: {},
  };
  const engine = createTaskEngine(definitions, { cacheWalking: false, cacheResources: false, cacheArchaeology: false, reviewedOverlays: false, metadataCorrections: false, equipmentCorrections: false, lodestones: [] });
  const state = createGroupState([
    { id: 'p1', name: 'P1', unlocked: ['12850'], teleports: [{ id: 'tp-partner', label: 'Partner TP', destination: '12854', available: true, consumable: false }, { id: 'tp-home', label: 'Home TP', destination: '12850', available: true, consumable: false }] },
    { id: 'p2', name: 'P2', unlocked: ['12854'] },
  ]);
  state.rules = { 'content.f2p': false, 'access.transport': true };
  const r1 = engine.evaluate(state, 'p1');
  assert.equal(r1.access.objects.includes('Anvil'), true);
  assert.equal(r1.items.some(i => i.name === 'Tin ore'), true);

  // Disabling the custom teleport must invalidate partner reachability
  state.members[0].teleports[0].available = false;
  state.revision++;
  const r2 = engine.evaluate(state, 'p1');
  assert.equal(r2.access.objects.includes('Anvil'), false);
  assert.equal(r2.items.some(i => i.name === 'Tin ore'), false);

  // Re-enabling teleport and backlogging Tin ore must keep Anvil while removing Tin ore
  state.members[0].teleports[0].available = true;
  state.members[0].sourceBacklogs = { items: { 'Tin ore': true } };
  state.revision++;
  const r3 = engine.evaluate(state, 'p1');
  assert.equal(r3.access.objects.includes('Anvil'), true);
  assert.equal(r3.items.some(i => i.name === 'Tin ore'), false);
});
