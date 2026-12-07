import test from 'node:test';
import assert from 'node:assert/strict';
import { createGroupState } from '../app/core/state.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { createTaskEngine, taskId } from '../app/tasks/engine.mjs';
import { evaluateRollPool, createRuleRegistry, builtInRules } from '../app/core/rules.mjs';
import { evaluateTransportRoutes } from '../app/core/transport-access.mjs';
import { configureAutomaticTransport, deriveAutomaticTransport, releaseAutomaticTransportCaches } from '../app/core/automatic-transport.mjs';
import { automaticTravelCacheKey, automaticTravelInputKey } from '../app/core/travel-inputs.mjs';

const requirements = extra => ({ levels: {}, quests: [], items: [], fare: null, conditions: [], confirmations: [], ...extra });
const station = (id, chunkId) => ({ id, name: id, chunkId, locationId: `${chunkId}-0`,
  x: (Number(chunkId) >> 8) * 64 + 1, y: (Number(chunkId) & 255) * 64 + 1, mapId: 28, plane: 0, coordinateEvidence: 'synthetic coordinate' });
const options = { cacheWalking: false, cacheResources: false, cacheArchaeology: false, metadataCorrections: false, equipmentCorrections: false,
  retainedTaskCorrections: false, cacheShops: false, lodestones: [] };
const firstQuest = taskId('Quest', 'A quest'), secondQuest = taskId('Quest', 'Another quest');
const anvil = taskId('Extra', 'Anvil');

function fixture() {
  const definitions = { chunks: { '12853': { Spawn: { 'Air rune': 1, 'Fire rune': 1 } }, '13108': { Spawn: { 'Law rune': 1 } }, '11569': { Object: { Anvil: true } } },
    sections: { '12853': { '0': [] }, '13108': { '0': [] }, '11569': { '0': [] } },
    walkableChunks: ['12853', '13108', '11569'], walkableChunksF2P: ['12853', '13108', '11569'],
    challenges: { Extra: { Anvil: { Objects: ['Anvil'] } }, Quest: { 'A quest': { QuestPoints: 1 }, 'Another quest': { QuestPoints: 1 } } }, codeItems: {} };
  const world = buildWorld(definitions, options);
  const state = createGroupState([{ id: 'actor1', name: 'Player', unlocked: ['12853'] }, { id: 'reed', name: 'Reed', unlocked: ['11569'] }]);
  Object.assign(state.rules, { 'travel.automatic': true, 'access.transport': true, 'roll.neighborMode': 'manual' });
  state.tasks.push({ id: firstQuest, category: 'Quest', label: 'A quest' }, { id: secondQuest, category: 'Quest', label: 'Another quest' });
  state.members[0].completedTasks = [firstQuest, secondQuest, anvil];
  state.members[1].completedTasks = [secondQuest, firstQuest];
  const catalogue = { stations: [station('home', '12853'), station('away', '13108'), station('partner', '11569')], routes: [
    { id: 'quest-spell', name: 'Quest spell', from: null, to: 'away', kind: 'spell', members: false, f2p: true, automatic: { activation: 'default' },
      requirements: requirements({ quests: ['Another quest'], items: [{ name: 'Air rune', quantity: 1 }] }) }] };
  world.transportRoutes = catalogue;
  return { definitions, world, state, catalogue };
}

test('the transport cache key reads completions as sets; save-order keys are unchanged', () => {
  const { state } = fixture();
  const reordered = structuredClone(state);
  reordered.members[0].completedTasks.reverse(); reordered.members[1].completedTasks.reverse();
  assert.equal(automaticTravelCacheKey(reordered), automaticTravelCacheKey(state));
  assert.equal(automaticTravelCacheKey(reordered, { actor1: { levels: { Magic: 5 } } }), automaticTravelCacheKey(state, { actor1: { levels: { Magic: 5 } } }));
  // Eligibility and How keys (and their wire-visible capabilityInputKey) keep save order.
  assert.notEqual(automaticTravelInputKey(reordered), automaticTravelInputKey(state));
  const key = automaticTravelCacheKey(state);
  for (const [name, change] of [
    ['completion removed', next => { next.members[0].completedTasks.pop(); }],
    ['completion added', next => { next.members[1].completedTasks.push(anvil); }],
    ['completion moved to the partner', next => { next.members[0].completedTasks = [firstQuest, secondQuest]; next.members[1].completedTasks.push(anvil); }],
    ['empty completions', next => { next.members[1].completedTasks = []; }],
    ['backlog', next => { next.members[0].taskStatus = { [anvil]: { backlogged: true } }; }],
    ['alias', next => { next.identityRegistry = { aliases: { [anvil]: firstQuest } }; }],
    ['completed quest label', next => { next.tasks.find(task => task.id === secondQuest).label = 'Renamed'; }],
    ['unlock', next => { next.members[1].unlocked.push('13108'); }],
  ]) {
    const next = structuredClone(state); change(next);
    assert.notEqual(automaticTravelCacheKey(next), key, name);
  }
  const backlogs = structuredClone(state);
  backlogs.members[0].taskStatus = { first: { backlogged: true }, second: { backlogged: false } };
  const ordered = automaticTravelCacheKey(backlogs);
  backlogs.members[0].taskStatus = { second: { backlogged: false }, first: { backlogged: true } };
  assert.notEqual(automaticTravelCacheKey(backlogs), ordered, 'Alias backlog merge order stays semantic');
});

test('reordered completions reuse the baseline and equal cold travel, roll pool and task outputs', () => {
  const f = fixture();
  const engine = createTaskEngine(f.definitions, { ...options, transportRoutes: f.catalogue });
  const registry = createRuleRegistry(['travel.automatic', 'access.transport', 'content.f2p'].filter(id => !builtInRules.some(rule => rule.id === id))
    .map(id => ({ id, type: 'boolean', default: false })));
  let proofs = 0;
  configureAutomaticTransport(f.world, { definitions: f.definitions, engine: { evaluate(state, id, evaluateOptions) { proofs++; return engine.evaluate(state, id, evaluateOptions); } } });
  const clean = value => JSON.parse(JSON.stringify(value, (key, child) => key === 'elapsedMs' ? undefined : child));
  const outputs = (state, taskEngine = engine) => clean(Object.fromEntries(state.members.map(member => [member.id, {
    facts: deriveAutomaticTransport(f.world, state, member.id),
    routes: evaluateTransportRoutes(f.world, state, member.id, { transportRoutes: f.catalogue }),
    pool: evaluateRollPool(f.world, state, member.id, registry), tasks: taskEngine.evaluate(state, member.id) }])));
  const original = outputs(f.state);
  assert.ok(original.actor1.facts.facts.quests['Another quest'], 'The fixture reads a recorded completion');
  const before = proofs;
  assert.ok(before > 0);
  for (const [name, change] of [
    ['re-complete moves a completion last', state => { state.members[0].completedTasks = [secondQuest, anvil, firstQuest]; }],
    ['partner order', state => { state.members[1].completedTasks.reverse(); }],
    ['untick and retick', state => { state.members[0].completedTasks = [anvil, firstQuest, secondQuest]; }],
  ]) {
    change(f.state); f.state.revision++;
    const cached = outputs(f.state);
    assert.equal(proofs, before, `${name}: transport baselines are reused`);
    releaseAutomaticTransportCaches(f.world);
    const cold = outputs(f.state, createTaskEngine(f.definitions, { ...options, transportRoutes: f.catalogue }));
    assert.deepEqual(cached, cold, name);
    // Warm the caches again from the reordered state for the next step.
    proofs = before; outputs(f.state); proofs = before;
  }
});
