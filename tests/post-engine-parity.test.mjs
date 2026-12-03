// @test dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { genericWorkerData } from './helpers/worker-dataset.mjs';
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
  const hiddenDuties = dutyEquipment.catalogue.filter(task => !visible.has(task.id)).map(task => ({ ...task,
    hidden: true, hiddenReasons: [...(task.hiddenReasons ?? []), 'Hidden by the Show Best in Slot Tasks display setting.'] }));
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

// Exact SHA-256 digests (first 16 hex chars) of real worker.mjs payloads captured
// on 5f4a06f1 before post-engine optimizations, with elapsedMs normalized away.
const BASELINE_WORKER_DIGESTS = {
  'empty:bisOn:a': { play: 'f3cc5b37ba0142ee', duo: '8e184a994b26efef', sidebar: '8e184a994b26efef', full: '9a8e72cf11f17608', hiddenBisCount: 0 },
  'empty:bisOn:b': { play: 'dd61807f51beb8e0', duo: '0a7d0fbcc5848e6e', sidebar: '0a7d0fbcc5848e6e', full: '3a5a4e73244f0fa0', hiddenBisCount: 0 },
  'empty:bisOff:a': { play: '9d08ce7f66a672f4', duo: 'aaac824297309c06', sidebar: 'aaac824297309c06', full: '9699f063d44791a2', hiddenBisCount: 1 },
  'empty:bisOff:b': { play: '611fa01d85def800', duo: '199eb48e51260a54', sidebar: '199eb48e51260a54', full: 'fa7d4f7b8157bb59', hiddenBisCount: 1 },
  'progress:bisOn:a': { play: '4257f2fa2fe977a0', duo: '96720eedb1637e45', sidebar: '96720eedb1637e45', full: '5c5c13ab5d610f80', hiddenBisCount: 0 },
  'progress:bisOn:b': { play: '3e1443a70ff6a59c', duo: '5e6b87606bf89b3e', sidebar: '5e6b87606bf89b3e', full: 'b36db52b94314f8e', hiddenBisCount: 0 },
  'progress:bisOff:a': { play: 'd22c1114c07e6122', duo: '8ac2e8fd21bdb8d4', sidebar: '8ac2e8fd21bdb8d4', full: '828a763fda4b7a9e', hiddenBisCount: 1 },
  'progress:bisOff:b': { play: 'b811bd2223b44a96', duo: '25130d84dfb8c2e8', sidebar: '25130d84dfb8c2e8', full: 'dfe44b2a17761838', hiddenBisCount: 1 },
};

test('real worker outputs match 5f4a06f1 baseline across duo saves, progress, hidden Best in Slot reasons and play-v2 hydration', async t => {
  const { definitions, world } = fixture();
  const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), {
    workerData: genericWorkerData({
      definitions,
      world: { chunks: world.chunks, surface: world.surface },
      playV2: true,
      publishTaskCatalogue: true,
    }),
  });
  t.after(() => worker.terminate());
  let catalogueBytes;
  worker.on('message', msg => { if (msg.type === 'task-catalogue') catalogueBytes = Buffer.from(msg.bytes).toString('utf8'); });
  const [ready] = await once(worker, 'message');
  assert.equal(ready.type, 'ready');
  const ask = msg => new Promise((resolve, reject) => {
    const onMsg = reply => {
      if (reply.id === msg.id && reply.type !== 'progress') {
        worker.off('message', onMsg);
        if (reply.error) reject(new Error(reply.error)); else resolve(reply);
      }
    };
    worker.on('message', onMsg);
    worker.postMessage(msg);
  });
  const sha = text => createHash('sha256').update(text).digest('hex').slice(0, 16);
  const decode = sab => JSON.parse(Buffer.from(sab).toString('utf8'));
  let reqId = 1, rev = 0;
  for (const progress of [false, true]) for (const bisOff of [false, true]) for (const memberId of ['a', 'b']) {
    const label = `${progress ? 'progress' : 'empty'}:${bisOff ? 'bisOff' : 'bisOn'}:${memberId}`;
    const expected = BASELINE_WORKER_DIGESTS[label];
    const state = { ...save(progress, bisOff), revision: rev++ };
    const playRes = await ask({ id: reqId++, type: 'evaluate', state, memberId, input: `p-${label}`, resultTransport: 'json-shared-v1', resultView: 'play-v1', duoProjection: true, duoSidebarProjection: true });
    const fullRes = await ask({ id: reqId++, type: 'evaluate', state, memberId, input: `f-${label}`, resultTransport: 'json-shared-v1', resultView: 'full' });
    const play = decode(playRes.playJSON);
    const duo = decode(playRes.duoJSON);
    const sidebar = decode(playRes.duoSidebarJSON);
    const full = decode(fullRes.resultJSON);
    assert.equal(sha(bytes(play)), expected.play, `${label}: playJSON matches 5f4a06f1 baseline`);
    assert.equal(sha(bytes(duo)), expected.duo, `${label}: duoJSON matches 5f4a06f1 baseline`);
    assert.equal(sha(bytes(sidebar)), expected.sidebar, `${label}: duoSidebarJSON matches 5f4a06f1 baseline`);
    assert.equal(sha(bytes(full)), expected.full, `${label}: full resultJSON matches 5f4a06f1 baseline`);
    assert.ok(playRes.playV2JSON && catalogueBytes, `${label}: play-v2 emitted`);
    assert.equal(bytes(hydratePlayV2(decode(playRes.playV2JSON), JSON.parse(catalogueBytes))), bytes(play), `${label}: play-v2 hydrates identically`);
    const hiddenBis = full.tasks.filter(task => task.hidden && task.hiddenReasons?.includes('Hidden by the Show Best in Slot Tasks display setting.'));
    assert.equal(hiddenBis.length, expected.hiddenBisCount, `${label}: hidden Best in Slot reasons`);
  }
});

test('direct presentation selector handles Object.prototype keys (__proto__, constructor, toString) as own properties', () => {
  const { definitions } = fixture();
  const state = save(false, false);
  const rows = [
    { id: '__proto__', label: 'Blocked proto', rawLabel: 'Blocked proto', category: 'Extra', status: 'blocked', hidden: false, obligation: true, record: {} },
    { id: 'constructor', label: 'Available ctor', rawLabel: 'Available ctor', category: 'Extra', status: 'available', hidden: false, obligation: true, record: {} },
    { id: 'toString', label: 'Available toString', rawLabel: 'Available toString', category: 'Extra', status: 'available', hidden: false, obligation: true, record: {} },
  ];
  const presented = selectPresentedTasks({ tasks: rows, items: [], access: {}, training: {}, metrics: { processingPasses: 1 } }, state, 'a', definitions);
  assert.equal(Object.getPrototypeOf(presented.suppressed), Object.prototype, 'suppressed prototype is not mutated');
  assert.equal(Object.hasOwn(presented.suppressed, '__proto__'), true, '__proto__ is stored as an own suppression key');
  assert.deepEqual(presented.suppressed['__proto__'], ['Task is not available.']);
  assert.equal(presented.metrics.suppressedCount, Object.keys(presented.suppressed).length);
  assert.deepEqual(presented.tasks.map(row => row.id), ['constructor', 'toString']);

  // Nullish own suppression entries in selectCollectionGoals append cleanly without throwing.
  const peers = [
    { id: 'source-a', rawLabel: 'Every Drop A', item: 'Token', category: 'Extra', record: { Label: 'Every Drop' } },
    { id: 'source-b', rawLabel: 'Every Drop B', item: 'Token', category: 'Extra', record: { Label: 'Every Drop' } },
  ];
  for (const nullish of [null, undefined]) {
    const selected = selectCollectionGoals({ tasks: peers, alternatives: {}, suppressed: { 'source-b': nullish }, diagnostics: [], metrics: { suppressedCount: 1 } }, state, 'a');
    assert.deepEqual(selected.suppressed['source-b'], ['An alternative source for the same Every Drop item.']);
  }
});
