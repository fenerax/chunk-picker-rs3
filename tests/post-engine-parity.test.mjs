// @test dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import { createTaskEngine, taskId } from '../app/tasks/engine.mjs';
import { evaluateEquipment } from '../app/tasks/equipment.mjs';
import { selectPresentedTasks } from '../app/tasks/presentation.mjs';
import { createCollectionEngine, selectCollectionGoals } from '../app/tasks/collection.mjs';
import { projectMapTaskLocations } from '../app/tasks/map-task-locations.mjs';
import { projectPlayResult } from '../app/play-view.mjs';
import { projectDuoSidebarResult } from '../app/duo-play-view.mjs';
import { buildTaskCatalogue, encodePlayV2JSON } from '../app/play-v2.mjs';
import { hydratePlayV2 } from '../app/play-v2-hydrate.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { builtInRules, createRuleRegistry } from '../app/core/rules.mjs';

// The worker's post-engine stages (equipment, presentation, collection
// adoption, the catalogue merge, map badges, play-v1, the duo sidebar and
// play-v2) must produce the bytes of their reuse-free reference paths for
// empty and progressed duo saves, with Best in Slot display on and off.
const ids = Array.from({ length: 8 }, (_, index) => String(12337 + index));
const weapon = (tier, members = false) => ({ slot: '2h weapon', class: 'melee', tier, ability_damage: tier * 9.6,
  accuracy: tier * 20, speed: 3, members });
function fixture() {
  const chunks = Object.fromEntries(ids.map((id, index) => [id, {
    Object: { [`Tree ${index % 3}`]: 1, ...(index % 2 ? { Furnace: 1 } : { Anvil: 1 }) },
    Spawn: { [`Seed ${index % 3}`]: index + 1 }, Monster: { Imp: 1, ...(index % 2 ? { Goblin: 1 } : {}) }, Shop: { Supplies: 1 },
  }]));
  const challenges = {
    Nonskill: { First: { Items: ['Seed 0'], Output: 'Key' }, Second: { Tasks: { First: 'Nonskill' }, Output: 'Permit' },
      Wielder: { Items: ['Fixture sword'] }, Member: { Items: ['Fixture member blade'] } },
    Woodcutting: Object.fromEntries([0, 1, 2].map(index => [`Logs ${index}`, {
      Level: index * 10 + 1, Objects: [`Tree ${index}`], Primary: true, Output: `Logs ${index}`,
    }])),
    Firemaking: { ...Object.fromEntries([0, 1, 2].map(index => [`Burn ${index}`, {
      Level: index * 10 + 1, Items: [`Logs ${index}`], Primary: true,
    }])), 'Burn either': { Level: 1, Items: ['Logs 0'], RequirementAlternatives: [{ Items: ['Logs 1'] }] } },
    Quest: { Finish: { Items: ['Key'], QuestPoints: 2, Reward: 'Medal' } },
    Diary: { 'Easy#Task one': { Items: ['Seed 0'] }, 'Easy#Task two': { Items: ['Key'] } },
    Extra: { Alias: { Items: ['Seeds[+]x2'] }, Starred: { Items: ['*Seed 1*'] }, Gate: { Items: ['Medal'] },
      Points: { QuestPointsNeeded: 2 }, Missing: { Items: ['Absent'] } },
  };
  const definitions = { chunks, challenges, walkableChunks: ids, walkableChunksF2P: ids,
    shopItems: { Supplies: { Token: true, 'Seed 0': 3, 'Fixture sword': true, 'Fixture spear': true, 'Fixture member blade': true } },
    drops: { Imp: { 'Fixture spear': { 1: '1/8' }, Token: { 2: '1/4' }, Bones: { 1: 'Always' } },
      Goblin: { Bones: { 1: 'Always' }, Token: { 1: '1/2' } } },
    objectItems: { 'Tree 0': { 'Seed 0': true }, 'Tree 1': { 'Seed 1': '1/2@2' } },
    equipment: { 'Fixture sword': weapon(10), 'Fixture spear': weapon(20), 'Fixture member blade': weapon(40, true) },
    codeItems: { itemsPlus: { 'Seeds[+]': ['Seed 0', 'Seed 1', 'Seed 2'] } } };
  return { definitions, engine: createTaskEngine(definitions), collection: createCollectionEngine(definitions), world: buildWorld(definitions) };
}
const member = (id, unlocked) => ({ id, name: `Fixture ${id}`, unlocked, selected: [], completedTasks: [], sourceMapId: id,
  taskRules: { 'Every Drop': true, 'Kill X': true } });
function save(progress, bisOff) {
  const state = { schemaVersion: 1, revision: 0, history: [], tasks: [], rules: { 'access.shared': true },
    taskRules: { 'Show Nonskill Tasks': true, 'Show Diary Tasks Complete': true }, members: [member('a', ids.slice(0, 4)), member('b', ids.slice(4))] };
  if (progress) {
    const [a, b] = state.members;
    a.completedTasks = [taskId('Nonskill', 'First'), taskId('Woodcutting', 'Logs 0')];
    a.taskStatus = { [taskId('Quest', 'Finish')]: { backlogged: true }, [taskId('Extra', 'Alias')]: { challengeCompleted: true },
      [taskId('Woodcutting', 'Logs 1')]: { challengeCompleted: false } };
    b.completedTasks = [taskId('Diary', 'Easy#Task one')];
    state.legacy = { maps: { b: { chunkinfo: { completedChallenges: { Extra: { Starred: true } }, backlog: { Extra: { Points: true } } } } } };
  }
  if (bisOff) for (const owner of state.members) owner.taskRules['Show Best in Slot Tasks'] = false;
  return state;
}
const bytes = value => JSON.stringify(value, (key, child) => key === 'elapsedMs' ? undefined : child);
const registry = createRuleRegistry(builtInRules.some(rule => rule.id === 'content.f2p') ? []
  : [{ id: 'content.f2p', type: 'boolean', default: true }]);

// The worker's evaluateFull sequence. The reference path disables every
// reuse, copies the presentation and merges with the original array forms.
function postEngine({ definitions, engine, collection, world }, state, memberId, reference) {
  const options = reference ? { reuse: false } : {};
  const result = engine.evaluate(state, memberId);
  const generated = collection.evaluate(state, memberId, result);
  result.tasks.push(...generated.tasks);
  result.collectionPlanning = { completionGroups: generated.completionGroups, obligationIds: generated.obligationIds };
  const equipment = evaluateEquipment(result, state, memberId, definitions, options);
  const owner = state.members.find(value => value.id === memberId);
  const dutyEquipment = owner.taskRules?.['Show Best in Slot Tasks'] === false
    ? evaluateEquipment(result, { ...state, members: state.members.map(value => value.id === memberId
      ? { ...value, taskRules: { ...value.taskRules, 'Show Best in Slot Tasks': true } } : value) }, memberId, definitions, options)
    : equipment;
  const presented = selectPresentedTasks({ ...result, tasks: [...result.tasks, ...equipment.tasks] }, state, memberId, definitions, options);
  result.presentation = reference ? selectCollectionGoals(presented, state, memberId)
    : selectCollectionGoals(presented, state, memberId, { adopt: true });
  result.presentation.alternatives = { ...result.presentation.alternatives, ...equipment.alternatives };
  const visible = new Set(equipment.catalogue.map(task => task.id));
  const hiddenDuties = dutyEquipment.catalogue.filter(task => !visible.has(task.id)).map(task => ({ ...task, hidden: true }));
  if (reference) result.tasks = [...new Map([...result.tasks, ...equipment.catalogue, ...hiddenDuties].map(task => [task.id, task])).values()];
  else {
    const merged = new Map();
    for (const rows of [result.tasks, equipment.catalogue, hiddenDuties]) for (const task of rows) merged.set(task.id, task);
    result.tasks = [...merged.values()];
  }
  const play = { ...projectPlayResult(result, options), taskLocations: projectMapTaskLocations(definitions, result, world) };
  const sidebar = projectDuoSidebarResult(play, state, registry, memberId, options);
  return { result, equipment, dutyEquipment, presented, play, sidebar };
}

test('post-engine stages match their reuse-free references for duo saves, progress and hidden Best in Slot', () => {
  const context = fixture();
  let suppressed = 0, equipmentRows = 0, hiddenDuties = 0, located = 0, everyDrop = 0;
  for (const progress of [false, true]) for (const bisOff of [false, true]) for (const memberId of ['a', 'b']) {
    const label = `${progress ? 'progress' : 'empty'}${bisOff ? ' bisOff' : ''} ${memberId}`;
    const state = save(progress, bisOff), saved = bytes(state);
    const fast = postEngine(context, state, memberId, false), slow = postEngine(context, state, memberId, true);
    assert.equal(bytes(fast.equipment), bytes(slow.equipment), `${label}: equipment`);
    assert.equal(bytes(fast.dutyEquipment), bytes(slow.dutyEquipment), `${label}: duty equipment`);
    assert.equal(bytes(fast.result), bytes(slow.result), `${label}: merged result and presentation`);
    assert.equal(fast.result.presentation.metrics.suppressedCount, Object.keys(fast.result.presentation.suppressed).length, `${label}: adopted count`);
    assert.equal(bytes(fast.play), bytes(slow.play), `${label}: play-v1`);
    assert.equal(bytes(fast.sidebar), bytes(slow.sidebar), `${label}: duo sidebar`);
    assert.equal(bytes(state), saved, `${label}: read-only save`);
    // play-v2 carries the play-v1 bytes through the catalogue it was built on.
    const catalogue = buildTaskCatalogue(fast.result.tasks);
    const v1 = JSON.stringify(fast.play), encoded = encodePlayV2JSON(fast.play, catalogue.index);
    assert.ok(encoded, `${label}: play-v2 encodes`);
    assert.equal(JSON.stringify(hydratePlayV2(JSON.parse(encoded), JSON.parse(catalogue.bytes))), v1, `${label}: play-v2 hydration`);
    suppressed += fast.result.presentation.metrics.suppressedCount;
    equipmentRows += fast.equipment.catalogue.length;
    hiddenDuties += fast.result.tasks.filter(task => task.hidden && fast.dutyEquipment.catalogue.some(row => row.id === task.id)).length;
    located += Object.keys(fast.play.taskLocations).length;
    everyDrop += Object.values(fast.result.presentation.suppressed).filter(reasons => reasons.includes('An alternative source for the same Every Drop item.')).length;
  }
  assert.ok(suppressed > 0 && equipmentRows > 0 && hiddenDuties > 0 && located > 0 && everyDrop > 0,
    JSON.stringify({ suppressed, equipmentRows, hiddenDuties, located, everyDrop }));
});

test('map badges index only presented rows and keep the last catalogue row for a repeated ID', () => {
  const context = fixture(), state = save(false, false);
  const { result } = postEngine(context, state, 'a', false);
  const locations = projectMapTaskLocations(context.definitions, result, context.world);
  const [badged] = Object.keys(locations);
  assert.ok(badged, 'fixture places a badge');
  const row = result.tasks.find(task => task.id === badged), blocked = { ...row, status: 'blocked' };
  const withPresentation = tasks => ({ ...result, tasks });
  assert.deepEqual(projectMapTaskLocations(context.definitions, withPresentation([blocked, ...result.tasks]), context.world), locations);
  const later = projectMapTaskLocations(context.definitions, withPresentation([...result.tasks, blocked]), context.world);
  assert.equal(Object.hasOwn(later, badged), false);
  assert.deepEqual(projectMapTaskLocations(context.definitions,
    { ...result, presentation: { ...result.presentation, tasks: result.presentation.tasks.map(task => task.id) } }, context.world), locations);
});
