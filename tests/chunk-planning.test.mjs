import test from 'node:test';
import assert from 'node:assert/strict';
import { serialize } from 'node:v8';
import { chunkPlanningIndexBytes } from '../app/tasks/chunk-planning-index.mjs';
import { snapshotBytes, trackPlanningIndex, createSnapshotCache, createWorkerCacheBudget } from '../app/tasks/snapshot-cache.mjs';
import { baseLocationId, buildChunkPlanningIndex, buildChunkPlanningIndexIncremental, createChunkPlanning } from '../app/web/chunk-planning.mjs';

// Observe the fake DOM's completed replacement instead of counting event-loop turns.
function afterReplacement(node, action) {
  const ready = Promise.withResolvers(), replace = node.replaceChildren;
  const timer = setTimeout(() => ready.reject(new Error('Panel did not finish rendering')), 10000);
  node.replaceChildren = function (...nodes) {
    replace.apply(this, nodes);
    if (nodes[0]?.textContent === 'Loading tasks for this chunk…') return;
    ready.resolve();
  };
  try { action(); } catch (error) { ready.reject(error); }
  return ready.promise.finally(() => { clearTimeout(timer); node.replaceChildren = replace; });
}
async function openSection(section) {
  const body = section.children[1];
  await afterReplacement(body, () => { section.open = true; section.events.toggle(); });
  assert.equal(body.children[0]?.textContent, 'Tasks that use something in this chunk.', 'derived section finished successfully');
  return section;
}

const fixture = () => ({ chunks: { '12342': { Sections: { '1': { Object: { Anvil: 1 } }, '2': { NPC: { Banker: 1 } } } }, 'Puro-Puro': { Object: { Portal: 1 } }, 'Dorgesh-Kaan': {}, '9000': { Name: 'Dorgesh-Kaan' } }, clues: { easy: { '12342-1': true, 'Puro-Puro': false } }, codeItems: { chunksPlus: { 'Village[+]': ['12342-1', 'Puro-Puro'] } } });
const task = (id, record, sources = []) => ({ id, label: id, category: 'Extra', record, sources, status: 'blocked', blockers: [{ detail: 'Personal quest required.' }] });

test('incremental planning preserves the complete index and cancels changed views between slices', async t => {
  const definitions = fixture(), result = { tasks: Array.from({ length: 10 }, (_, index) => task(`task:${index}`, { Objects: ['Anvil'] })) };
  const expected = buildChunkPlanningIndex(definitions, result);
  let clock = 0; t.mock.method(performance, 'now', () => clock += 5);
  const actual = await buildChunkPlanningIndexIncremental(definitions, result);
  assert.deepEqual(actual.byLocation, expected.byLocation); assert.deepEqual(actual.clueLocations, expected.clueLocations);
  assert.equal(actual.canonical('9000'), expected.canonical('9000'));
  let current = true;
  const cancelled = buildChunkPlanningIndexIncremental(definitions, result, undefined, () => current); current = false;
  await assert.rejects(cancelled, /viewed chunk changed/);
});

test('numeric sections aggregate into their base without truncating named interiors', () => {
  assert.equal(baseLocationId('12342-1'), '12342'); assert.equal(baseLocationId('Puro-Puro'), 'Puro-Puro'); assert.equal(baseLocationId('Dorgesh-Kaan'), 'Dorgesh-Kaan');
  const definitions = fixture(), row = task('section', { Chunks: ['12342-1'] });
  const index = buildChunkPlanningIndex(definitions, { tasks: [row] });
  assert.ok(index.byLocation.get('12342').has(row.id)); assert.ok(index.byLocation.get('12342-1').has(row.id)); assert.equal(index.byLocation.get('12342-2'), undefined);
});

test('declared aliases, feature locations and interior aliases retain exact physical evidence', () => {
  const definitions = fixture(), alias = task('alias', { Chunks: ['Village[+]'] }), feature = task('feature', { Objects: ['Anvil'] }), interior = task('interior', { Chunks: ['Dorgesh-Kaan'] });
  const index = buildChunkPlanningIndex(definitions, { tasks: [alias, feature, interior] });
  assert.ok(index.byLocation.get('Puro-Puro').has('alias')); assert.ok(index.byLocation.get('12342').has('feature'));
  assert.equal(index.byLocation.get('12342').get('feature').evidence[0].location, '12342-1');
  assert.ok(index.byLocation.get('9000').has('interior')); assert.equal(index.byLocation.get('Puro'), undefined);
});

test('clue markers remain separate from gated task doability and source associations', () => {
  const definitions = fixture(), clue = task('clue', { ClueTier: 'easy' }, [{ location: 'Puro-Puro', kind: 'objects', name: 'Portal' }]);
  const index = buildChunkPlanningIndex(definitions, { tasks: [clue] });
  assert.deepEqual(index.clueLocations.get('Puro-Puro'), [{ tier: 'easy', location: 'Puro-Puro', marker: false }]);
  assert.equal(index.byLocation.get('Puro-Puro').get('clue').task.status, 'blocked');
  assert.equal(index.byLocation.get('Puro-Puro').get('clue').task.blockers[0].detail, 'Personal quest required.');
  assert.ok(index.clueLocations.get('12342').length); assert.equal(index.byLocation.get('12342'), undefined, 'A true clue-location marker invents no task');
});

test('primed location indexes survive result wrappers and first panel open without traversing tasks again', async () => {
  class Node {
    constructor(tag, text) { this.tag = tag; this.textContent = text ?? ''; this.children = []; this.events = {}; this.value = ''; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute() {}
    addEventListener(name, action) { this.events[name] = action; }
  }
  const el = (tag, text) => new Node(tag, text), state = { revision: 1, members: [{ id: 'a' }] };
  let definitions = fixture(), traversals = 0;
  const row = task('primed', {}); Object.defineProperty(row, 'record', { get() { traversals++; return { Chunks: ['12342-1'] }; } });
  let result = { memberId: 'a', stateRevision: 1, tasks: [row] };
  const planning = createChunkPlanning({ el, button: (text, action) => { const node = el('button', text); node.events.click = action; return node; }, details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; }, list: () => el('ul'), plain: value => value, state: () => state, memberId: () => 'a', selectedChunkId: () => '12342', definitions: () => definitions, ensureResult: async () => result, showTask() {} });
  const primed = planning.prime(result); assert.equal(traversals, 1);
  assert.equal(planning.prime(result), primed); assert.equal(traversals, 1);
  state.revision = 2; result = { ...result, stateRevision: 2 };
  assert.equal(planning.prime(result), primed); assert.equal(traversals, 1);
  const node = planning.render('12342'); await openSection(node.children[1]);
  assert.equal(traversals, 1, 'First Possible Tasks open uses the primed index');
  const walk = node => [node, ...node.children.flatMap(walk)];
  // The panel opens on "Highest level" (doable tasks only); All shows every linked task.
  walk(node.children[1]).find(node => node.tag === 'button' && node.textContent.startsWith('All')).events.click();
  assert.ok(walk(node.children[1]).some(node => node.textContent === 'primed'));
  result = { ...result, tasks: [...result.tasks] }; assert.notEqual(planning.prime(result), primed); assert.equal(traversals, 2);
  definitions = fixture(); planning.prime(result); assert.equal(traversals, 3);
});

test('preferred derived section auto-opens and pending evidence cannot replace a different chunk view', async () => {
  class Node {
    constructor(tag, text) { this.tag = tag; this.textContent = text ?? ''; this.children = []; this.events = {}; this.value = ''; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute() {}
    addEventListener(name, action) { this.events[name] = action; }
  }
  const el = (tag, text) => new Node(tag, text), state = { revision: 1, members: [{ id: 'a' }] }; let selected = '12342', release;
  const pending = new Promise(resolve => { release = resolve; });
  const planning = createChunkPlanning({ el, button: (text, action) => { const node = el('button', text); node.events.click = action; return node; }, details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; }, list: () => el('ul'), plain: value => value, state: () => state, memberId: () => 'a', selectedChunkId: () => selected, definitions: fixture, preferences: () => ({ defaultChunkinfo: 'clues' }), ensureResult: async () => pending, showTask() {} });
  const node = planning.render('12342'); assert.equal(node.children[0].open, true); assert.equal(node.children[1].open, false);
  node.children[0].events.toggle(); selected = 'Puro-Puro'; release({ stateRevision: 1, tasks: [] });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(node.children[0].children[1].children[0].textContent, 'Loading tasks for this chunk…');
});

test('focused planning rows preserve every filter, clue marker and hidden task shown by the full index', async () => {
  class Node {
    constructor(tag, text) { Object.assign(this, { tag, textContent: text ?? '', children: [], events: {}, attributes: {}, value: '' }); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(name, action) { this.events[name] = action; }
  }
  const el = (tag, text) => new Node(tag, text), definitions = fixture(), state = { revision: 1, members: [{ id: 'a' }] };
  const tasks = [
    { ...task('highest', { Objects: ['Anvil'] }), category: 'Smithing', level: 50, status: 'available' },
    { ...task('lower', { Objects: ['Anvil'] }), category: 'Smithing', level: 10, status: 'available' },
    { ...task('hidden', { Chunks: ['12342-1'] }), hidden: true },
    task('clue', { ClueTier: 'easy' }, [{ location: '12342-1', name: 'Anvil' }]),
  ];
  const full = { tasks, memberId: 'a', stateRevision: 1, access: { bases: ['12342'], sections: ['12342-1'], areas: [] } };
  const index = buildChunkPlanningIndex(definitions, full);
  const focused = { format: 'chunk-planning-v1', chunkId: '12342', memberId: 'a', stateRevision: 1, access: full.access,
    rows: [...index.byLocation.get('12342').values()].map(({ task: { record, sources, ...display }, evidence }) => ({ task: { ...display, ...(record.ClueTier ? { record: { ClueTier: record.ClueTier } } : {}) }, evidence })),
    clueLocations: index.clueLocations.get('12342') };
  let fullRequests = 0, focusedRequests = 0;
  const context = { el, button: (text, action) => { const node = el('button', text); node.events.click = action; return node; },
    details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; }, list: () => el('ul'), plain: value => value,
    state: () => state, memberId: () => 'a', selectedChunkId: () => '12342', showTask() {}, ensureResult: async () => { fullRequests++; return full; } };
  const fallbackView = createChunkPlanning({ ...context, definitions: () => definitions }).render('12342');
  const focusedView = createChunkPlanning({ ...context, definitions: () => { throw new Error('Focused planning must not rebuild the declaration index'); },
    ensurePlanningResult: async chunkId => { assert.equal(chunkId, '12342'); focusedRequests++; return focused; } }).render('12342');
  await Promise.all([fallbackView, focusedView].flatMap(view => view.children.map(openSection)));
  const walk = node => [node, ...node.children.flatMap(walk)];
  const projection = node => walk(node).map(({ tag, textContent, attributes }) => ({ tag, textContent, attributes }));
  for (const filter of ['Highest level', 'Doable', 'Blocked', 'All']) {
    for (const view of [fallbackView, focusedView]) walk(view.children[1]).find(node => node.tag === 'button' && node.textContent.startsWith(filter)).events.click();
    assert.deepEqual(projection(focusedView), projection(fallbackView), filter);
  }
  assert.ok(walk(focusedView).some(node => node.textContent === 'hidden'), 'Hidden catalogue tasks remain visible in location planning');
  assert.equal(fullRequests, 2); assert.equal(focusedRequests, 2);
});

test('If unlocked lists the predicted new tasks, highest per skill, only for chunks this member has not unlocked', async () => {
  class Node {
    constructor(tag, text) { this.tag = tag; this.textContent = text ?? ''; this.children = []; this.events = {}; this.value = ''; }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute() {}
    addEventListener(name, action) { this.events[name] = action; }
  }
  const el = (tag, text) => new Node(tag, text), state = { revision: 1, members: [{ id: 'a' }] };
  const result = { memberId: 'a', stateRevision: 1, tasks: [task('linked', {})] };
  const predicted = { delta: { tasksAdded: [
    { id: 'w50', label: 'Cut a willow', category: 'Woodcutting', level: 30 },
    { id: 'w60', label: 'Cut a maple', category: 'Woodcutting', level: 45 },
    { id: 'q', label: 'Finish a quest', category: 'Quest' },
  ] } };
  let unlockable = true, predictions = 0;
  const context = { el, button: (text, action) => { const node = el('button', text); node.events.click = action; return node; },
    details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; }, list: () => el('ul'), plain: value => value,
    state: () => state, memberId: () => 'a', selectedChunkId: () => '12342', definitions: fixture, ensureResult: async () => result, showTask() {},
    unlockable: () => unlockable, predictUnlock: async () => { predictions++; return predicted; } };
  const walk = node => [node, ...node.children.flatMap(walk)];
  const open = () => openSection(createChunkPlanning(context).render('12342').children[1]);
  let section = await open();
  const chip = walk(section).find(node => node.tag === 'button' && node.textContent.startsWith('If unlocked'));
  assert.ok(chip); assert.equal(chip.textContent, 'If unlocked'); assert.equal(predictions, 0, 'no prediction until asked');
  chip.events.click();
  const predictionBody = walk(section).find(node => node.children[0]?.textContent === 'Working out what unlocking this chunk would add…');
  await afterReplacement(predictionBody, () => {});
  assert.equal(chip.textContent, 'If unlocked 2', 'highest woodcutting task plus the quest');
  const texts = walk(section).map(node => node.textContent);
  assert.ok(texts.includes('Cut a maple')); assert.ok(texts.includes('Finish a quest'));
  assert.ok(texts.some(text => /Lower-level tasks in the same skills \(1\)/.test(text)));
  unlockable = false; section = await open();
  assert.ok(!walk(section).some(node => node.tag === 'button' && node.textContent.startsWith('If unlocked')), 'hidden for unlocked chunks');
  assert.ok(predictions >= 1);
});


test('clue locations show place names and section numbers while raw markers require Advanced', async () => {
  class Node {
    constructor(tag, text) { Object.assign(this, { tag, textContent: text ?? '', children: [], events: {}, value: '' }); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute() {}
    addEventListener(name, action) { this.events[name] = action; }
  }
  const el = (tag, text) => new Node(tag, text);
  const walk = node => [node, ...node.children.flatMap(walk)];
  for (const [advanced, canWrite] of [[false, true], [true, true], [true, false]]) {
    const context = {
      el, button: text => el('button', text), details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; },
      plain: String, state: () => ({ revision: 1, members: [{ id: 'a' }] }), memberId: () => 'a', selectedChunkId: () => '12342',
      world: () => ({ chunks: new Map([['12342', { name: 'Edgeville' }]]) }), preferences: () => ({ advanced }), canWrite: () => canWrite,
      ensurePlanningResult: async () => ({ format: 'chunk-planning-v1', stateRevision: 1, rows: [], clueLocations: [{ tier: 'easy', location: '12342-1', marker: true }], access: { sections: ['12342-1'] } }),
    };
    const view = createChunkPlanning(context).render('12342'), clues = view.children[0];
    await openSection(clues);
    const text = walk(clues).map(node => node.textContent).join('\n');
    assert.match(text, /easy · Edgeville · Section 1/);
    assert.match(text, /Reachable with your current chunks/);
    assert.equal(/Location ID: 12342-1/.test(text), advanced && canWrite);
    assert.equal(/Reference marker: true/.test(text), advanced && canWrite);
  }
});

test('On the map lists exactly the badge tasks and says whose the rest are', async t => {
  // Force several index slices even on an idle machine. A single immediate is
  // insufficient when the real 8 ms slice budget expires under CI load.
  let clock = 0; t.mock.method(performance, 'now', () => clock += 9);
  class Node {
    constructor(tag, text) { Object.assign(this, { tag, textContent: text ?? '', children: [], events: {}, attributes: {}, value: '' }); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(name, action) { this.events[name] = action; }
  }
  const el = (tag, text) => new Node(tag, text), state = { revision: 1, members: [{ id: 'a', name: 'Maple' }, { id: 'b', name: 'Reed' }] };
  const tasks = [
    { ...task('top', { Objects: ['Anvil'] }), category: 'Smithing', level: 50, status: 'available' },
    { ...task('low', { Objects: ['Anvil'] }), category: 'Smithing', level: 10, status: 'available' },
    { ...task('backlogged', { Objects: ['Anvil'] }), status: 'available' },
    task('blocked', { Objects: ['Anvil'] }),
  ];
  const result = { memberId: 'a', stateRevision: 1, tasks };
  let onMap = [{ memberIds: ['a'], taskIdByMember: { a: 'top' } }, { memberIds: ['a', 'b'], taskIdByMember: { a: 'low', b: 'low' } }, { memberIds: ['b'], taskIdByMember: { b: 'theirs' } }];
  const context = { el, button: (text, action) => { const node = el('button', text); node.events.click = action; return node; },
    details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; }, list: () => el('ul'), plain: value => value,
    state: () => state, memberId: () => 'a', selectedChunkId: () => '12342', definitions: fixture, ensureResult: async () => result, showTask() {},
    mapTasksAt: id => { assert.equal(id, '12342'); return onMap; } };
  const walk = node => [node, ...node.children.flatMap(walk)];
  const open = () => openSection(createChunkPlanning(context).render('12342').children[1]);
  let section = await open();
  const chip = walk(section).find(node => node.tag === 'button' && node.textContent.startsWith('On the map'));
  assert.equal(chip.textContent, 'On the map 2'); chip.events.click();
  const texts = walk(section).map(node => node.textContent);
  assert.ok(texts.includes('top') && texts.includes('low')); assert.ok(!texts.includes('backlogged') && !texts.includes('blocked'));
  assert.ok(texts.some(text => text.startsWith("The map number here (3) counts the group's active tasks: 2 yours and 1 for Reed")));
  onMap = []; section = await open();
  assert.ok(!walk(section).some(node => node.tag === 'button' && node.textContent.startsWith('On the map')), 'no badge, no map view');
  assert.ok(walk(section).some(node => node.textContent === 'Highest level 2' && node.attributes['aria-pressed'] === 'true'), 'falls back to Highest level');
  onMap = [{ memberIds: ['a'], taskIdByMember: { a: 'top' } }]; section = await open();
  assert.ok(walk(section).some(node => node.textContent === 'On the map 1' && node.attributes['aria-pressed'] === 'true'), 'the map choice is remembered');
  assert.ok(walk(section).some(node => /^The map number here \(1\) counts your active tasks/.test(node.textContent)));
});

test('producer planning bounds match validated accounting and cover joint native bytes', async () => {
  const definitions = fixture();
  const result = { tasks: Array.from({ length: 8300 }, (_, i) => ({ id: `task-${i}`, record: { Chunks: ['12342-1'] },
    sources: [{ location: '12342-1', name: i % 2 ? 'Latin \u00e9' : 'wide \u6f22\u5b57' }] })) };
  result.tasks[0].id = ('漢' + 'sliced-id-'.repeat(30)).slice(1);
  result.tasks[0].sources[0].name = ('漢' + 'sliced-source-'.repeat(20)).slice(1);
  result.tasks[1].sources[0].name = 'wide 漢字'.repeat(300);
  result.tasks[0].sources.push(...Array.from({ length: 180 }, (_, i) => ({ location: '12342-1', name: `extra-${i} \u6f22` })));
  for (const index of [buildChunkPlanningIndex(definitions, result), await buildChunkPlanningIndexIncremental(definitions, result)]) {
    assert.ok(chunkPlanningIndexBytes(index, result) > 0);
    const snapshot = { baseline: result, planningIndex: trackPlanningIndex(index, result) };
    const budget = createWorkerCacheBudget(64 * 1024 * 1024), cache = createSnapshotCache(new Map(), budget);
    cache.set('a', snapshot, undefined, '1');
    assert.equal(budget.bytes, snapshotBytes(snapshot, undefined) + 2, 'producer counters match independently validated traversal across width boundaries');
    assert.ok(budget.bytes >= serialize([result, index.byLocation, index.clueLocations]).byteLength);
    const rows = index.byLocation; index.byLocation = new Map(rows);
    assert.equal(chunkPlanningIndexBytes(index, result), undefined, 'replacing a root revokes the producer measurement');
    index.byLocation = rows;
    assert.equal(chunkPlanningIndexBytes(index, { ...result }), undefined);
  }
});

test('Possible Tasks shows the map tasks the browser already knows while the chunk plan loads', async () => {
  class Node {
    constructor(tag, text) { Object.assign(this, { tag, textContent: text ?? '', children: [], events: {}, attributes: {}, value: '' }); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(name, action) { this.events[name] = action; }
  }
  const texts = node => [node.textContent, ...node.children.flatMap(texts)].filter(Boolean);
  const el = (tag, text) => new Node(tag, text), state = { revision: 4, members: [{ id: 'a', name: 'Synth A' }] };
  const known = { id: 'task:known', label: 'Known synthetic task', category: 'Extra', status: 'available' };
  const plan = Promise.withResolvers();
  const planning = createChunkPlanning({ el, button: (text, action) => { const node = el('button', text); node.events.click = action; return node; },
    details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; }, list: () => el('ul'), plain: value => value,
    state: () => state, memberId: () => 'a', selectedChunkId: () => '12342', definitions: fixture, preferences: () => ({ defaultChunkinfo: 'challenges' }),
    result: () => ({ memberId: 'a', stateRevision: 4, tasks: [known, { id: 'task:elsewhere', label: 'Elsewhere', category: 'Extra', status: 'available' }] }),
    mapTasksAt: id => id === '12342' ? [{ memberIds: ['a'], taskIdByMember: { a: 'task:known' } }] : [],
    ensurePlanningResult: () => plan.promise, showTask() {} });
  const section = planning.render('12342').children[1], body = section.children[1];
  section.events.toggle();
  assert.equal(body.children[0].textContent, 'Updating… · Tasks on the map here');
  assert.ok(texts(body).includes('Known synthetic task'), 'the known map task is listed at once');
  assert.ok(!texts(body).includes('Elsewhere'));
  assert.ok(texts(body).includes('Extra · checking…'), 'a provisional row does not claim to be doable');
  assert.ok(!texts(body).some(text => /doable now|^(All|Doable|Blocked|Highest level|On the map) \d+$|^No /.test(text)), 'no counts, filters or empty states before the plan');
  plan.resolve({ format: 'chunk-planning-v1', stateRevision: 4, rows: [{ task: known }, { task: { id: 'task:blocked', label: 'Blocked here', category: 'Extra', status: 'blocked', blockers: [{ detail: 'Needs a quest.' }] } }], clueLocations: [] });
  for (let i = 0; i < 20 && body.children[0].textContent !== 'Tasks that use something in this chunk.'; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(body.children[0].textContent, 'Tasks that use something in this chunk.');
  assert.ok(texts(body).some(text => /^All 2$/.test(text)), 'the full plan replaces the provisional rows');
});

test('last-known chunk tasks from an older save show no status, counts or empty states until the current plan arrives', async () => {
  class Node {
    constructor(tag, text) { Object.assign(this, { tag, textContent: text ?? '', children: [], events: {}, attributes: {}, value: '' }); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(name, action) { this.events[name] = action; }
  }
  const texts = node => [node.textContent, ...node.children.flatMap(texts)].filter(Boolean);
  const el = (tag, text) => new Node(tag, text), state = { revision: 5, members: [{ id: 'a', name: 'Synth A' }] };
  // Doable at revision 4; the save at revision 5 blocked it.
  const old = { id: 'task:old', label: 'Old synthetic task', category: 'Extra', status: 'available' };
  const remembered = { format: 'chunk-planning-v1', stateRevision: 4, rows: [{ task: old }], clueLocations: [] };
  const plan = Promise.withResolvers(), stored = [];
  const viewCache = { token: () => 1, current: () => true, remember: (...args) => stored.push(args),
    peek: (kind, key, revision) => kind === 'planning' && revision === 5 ? { value: remembered, revision: 4 } : undefined };
  const planning = createChunkPlanning({ el, button: (text, action) => { const node = el('button', text); node.events.click = action; return node; },
    details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; }, list: () => el('ul'), plain: value => value,
    state: () => state, memberId: () => 'a', selectedChunkId: () => '12342', definitions: fixture, preferences: () => ({ defaultChunkinfo: 'challenges' }),
    viewCache, result: () => undefined, mapTasksAt: () => [], ensurePlanningResult: () => plan.promise, showTask() {} });
  const section = planning.render('12342').children[1], body = section.children[1];
  section.events.toggle();
  assert.equal(body.children[0].textContent, 'Updating… · Last known chunk tasks');
  assert.ok(texts(body).includes('Old synthetic task'), 'the last-known row is shown at once');
  assert.ok(texts(body).includes('Extra · checking…'));
  assert.ok(!texts(body).some(text => /doable now|^(All|Doable|Blocked|Highest level) \d+$|^No /.test(text)), 'nothing from revision 4 is presented as current');
  plan.resolve({ format: 'chunk-planning-v1', stateRevision: 5, rows: [{ task: { ...old, status: 'blocked', blockers: [{ detail: 'Needs a quest.' }] } }], clueLocations: [] });
  for (let i = 0; i < 20 && body.children[0].textContent !== 'Tasks that use something in this chunk.'; i++) await new Promise(resolve => setImmediate(resolve));
  assert.equal(body.children[0].textContent, 'Tasks that use something in this chunk.');
  assert.ok(texts(body).includes('Blocked 1') && texts(body).includes('Doable 0'), 'counts appear with the current plan');
  assert.ok(texts(body).includes('Nothing doable uses this chunk yet. Try Blocked or All.'), 'empty states wait for the current plan');
  assert.ok(!texts(body).includes('Extra · checking…'));
});

test('a focused provisional row keeps keyboard focus when the current plan replaces it', async t => {
  const previous = globalThis.document, document = { activeElement: undefined };
  globalThis.document = document;
  t.after(() => { globalThis.document = previous; });
  class Node {
    constructor(tag, text) { Object.assign(this, { tag, tagName: tag.toUpperCase(), textContent: text ?? '', children: [], events: {}, attributes: {}, dataset: {}, value: '' }); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes[key] = value; }
    getAttribute(key) { return this.attributes[key]; }
    addEventListener(name, action) { this.events[name] = action; }
    descendants() { return this.children.flatMap(node => node instanceof Node ? [node, ...node.descendants()] : []); }
    contains(node) { return node === this || this.descendants().includes(node); }
    querySelectorAll(selector) { const tags = selector.split(','); return this.descendants().filter(node => tags.includes(node.tag)); }
    focus() { document.activeElement = this; }
  }
  const el = (tag, text) => new Node(tag, text), state = { revision: 4, members: [{ id: 'a', name: 'Synth A' }] };
  const known = { id: 'task:known', label: 'Known synthetic task', category: 'Extra', status: 'available' };
  const plan = Promise.withResolvers();
  const planning = createChunkPlanning({ el, button: (text, action) => { const node = el('button', text); node.events.click = action; return node; },
    details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; }, list: () => el('ul'), plain: value => value,
    state: () => state, memberId: () => 'a', selectedChunkId: () => '12342', definitions: fixture, preferences: () => ({ defaultChunkinfo: 'challenges' }),
    result: () => ({ memberId: 'a', stateRevision: 4, tasks: [known] }),
    mapTasksAt: id => id === '12342' ? [{ memberIds: ['a'], taskIdByMember: { a: 'task:known' } }] : [],
    ensurePlanningResult: () => plan.promise, showTask() {} });
  const section = planning.render('12342').children[1], body = section.children[1];
  section.events.toggle();
  const rowFor = () => body.descendants().find(node => node.tag === 'button' && node.dataset.viewKey === 'chunk-task:task:known');
  const provisional = rowFor();
  assert.ok(provisional, 'the provisional row is keyed by its task id');
  assert.equal(provisional.attributes['aria-label'], 'Known synthetic task: still checking. Open task details.');
  provisional.focus();
  plan.resolve({ format: 'chunk-planning-v1', stateRevision: 4, rows: [{ task: known }], clueLocations: [] });
  for (let i = 0; i < 20 && body.children[0].textContent !== 'Tasks that use something in this chunk.'; i++) await new Promise(resolve => setImmediate(resolve));
  const final = rowFor();
  assert.ok(final && final !== provisional, 'the current plan replaced the provisional row');
  assert.equal(final.attributes['aria-label'], 'Known synthetic task: doable now. Open task details.');
  assert.equal(document.activeElement, final, 'focus moves to the same task in the current plan');
});

test('the plan request starts before any provisional row is built, and at most one page is built', async () => {
  class Node {
    constructor(tag, text) { Object.assign(this, { tag, textContent: text ?? '', children: [], events: {}, attributes: {}, dataset: {}, value: '' }); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(name, action) { this.events[name] = action; }
  }
  const walk = node => [node, ...node.children.flatMap(walk)];
  const el = (tag, text) => new Node(tag, text), state = { revision: 5, members: [{ id: 'a', name: 'Synth A' }] };
  const rows = Array.from({ length: 1000 }, (_, i) => ({ task: { id: `task:${i}`, label: `Synthetic task ${i}`, category: 'Extra', status: 'available' } }));
  const remembered = { format: 'chunk-planning-v1', stateRevision: 4, rows, clueLocations: [] };
  const plan = Promise.withResolvers();
  let requestedWith;
  const viewCache = { token: () => 1, current: () => true, remember() {},
    peek: (kind, key, revision) => kind === 'planning' && revision === 5 ? { value: remembered, revision: 4 } : undefined };
  const planning = createChunkPlanning({ el, button: (text, action) => { const node = el('button', text); node.events.click = action; return node; },
    details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; }, list: () => el('ul'), plain: value => value,
    state: () => state, memberId: () => 'a', selectedChunkId: () => '12342', definitions: fixture, preferences: () => ({ defaultChunkinfo: 'challenges' }),
    viewCache, result: () => undefined, mapTasksAt: () => [], showTask() {},
    ensurePlanningResult: () => { requestedWith = walk(body).filter(node => node.tag === 'button').length; return plan.promise; } });
  const section = planning.render('12342').children[1], body = section.children[1];
  section.events.toggle();
  assert.equal(requestedWith, 0, 'the current plan is requested before any provisional row is built');
  assert.equal(walk(body).filter(node => node.tag === 'button').length, 60, 'one page of provisional rows');
  assert.ok(walk(body).some(node => node.textContent === 'More rows appear with the current plan.'));
  assert.ok(!walk(body).some(node => /\b1000\b/.test(node.textContent)), 'no count from the older plan');
  plan.resolve({ format: 'chunk-planning-v1', stateRevision: 5, rows: [], clueLocations: [] });
});

test('when a focused provisional task is hidden by the final filter, focus moves to the active filter chip', async t => {
  const previousDocument = globalThis.document;
  const document = { activeElement: null };
  globalThis.document = document;
  t.after(() => { globalThis.document = previousDocument; });
  class Node {
    constructor(tag, text, className) { Object.assign(this, { tag, tagName: tag.toUpperCase(), textContent: text ?? '', className: className ?? '', children: [], events: {}, attributes: {}, dataset: {}, value: '' }); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes[key] = value; }
    getAttribute(key) { return this.attributes[key]; }
    addEventListener(name, action) { this.events[name] = action; }
    descendants() { return this.children.flatMap(node => node instanceof Node ? [node, ...node.descendants()] : []); }
    contains(node) { return node === this || this.descendants().includes(node); }
    querySelectorAll(selector) { const tags = selector.split(','); return this.descendants().filter(node => tags.includes(node.tag)); }
    focus() { document.activeElement = this; }
  }
  const el = (tag, text, cls) => new Node(tag, text, cls), state = { revision: 5, members: [{ id: 'a', name: 'Synth A' }] };
  const blocked = { id: 'task:blocked', label: 'Now-blocked synthetic task', category: 'Extra', status: 'blocked', blockers: [{ detail: 'Needs level 50' }] };
  const plan = Promise.withResolvers();
  const viewCache = { token: () => 1, current: () => true, remember() {},
    peek: (kind, key, revision) => kind === 'planning' && revision === 5 ? { value: { format: 'chunk-planning-v1', stateRevision: 4, rows: [{ task: { ...blocked, status: 'available' } }], clueLocations: [] }, revision: 4 } : undefined };
  const planning = createChunkPlanning({ el, button: (text, action, cls) => { const node = el('button', text, cls); node.events.click = action; return node; },
    details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; }, list: () => el('ul'), plain: value => value,
    state: () => state, memberId: () => 'a', selectedChunkId: () => '12342', definitions: fixture, preferences: () => ({ defaultChunkinfo: 'challenges' }),
    viewCache, result: () => ({ memberId: 'a', stateRevision: 5, tasks: [blocked] }), mapTasksAt: () => [],
    ensurePlanningResult: () => plan.promise, showTask() {} });
  const section = planning.render('12342').children[1], body = section.children[1];
  section.events.toggle();
  const provisional = body.descendants().find(node => node.tag === 'button' && node.dataset.viewKey === 'chunk-task:task:blocked');
  assert.ok(provisional);
  provisional.focus();
  plan.resolve({ format: 'chunk-planning-v1', stateRevision: 5, rows: [{ task: blocked }], clueLocations: [] });
  for (let i = 0; i < 20 && body.children[0].textContent !== 'Tasks that use something in this chunk.'; i++) await new Promise(resolve => setImmediate(resolve));
  const activeChip = body.descendants().find(node => node.tag === 'button' && node.attributes['aria-pressed'] === 'true');
  assert.ok(activeChip, 'an active filter chip exists');
  assert.equal(document.activeElement, activeChip, 'focus falls back to the active filter chip rather than the unlabelled container');
});

test('the Clues provisional preview caps combined locations and steps to 60 and notes truncation', () => {
  class Node {
    constructor(tag, text, className) { Object.assign(this, { tag, textContent: text ?? '', className: className ?? '', children: [], events: {}, attributes: {}, dataset: {}, value: '' }); }
    append(...nodes) { this.children.push(...nodes); }
    replaceChildren(...nodes) { this.children = nodes; }
    setAttribute(key, value) { this.attributes[key] = value; }
    addEventListener(name, action) { this.events[name] = action; }
  }
  const walk = node => [node, ...node.children.flatMap(walk)];
  const el = (tag, text, cls) => new Node(tag, text, cls), state = { revision: 5, members: [{ id: 'a', name: 'Synth A' }] };
  const clueLocations = Array.from({ length: 45 }, (_, i) => ({ tier: 'Easy', location: `12342`, index: i }));
  const rows = Array.from({ length: 40 }, (_, i) => ({ task: { id: `clue:${i}`, label: `Clue ${i}`, category: 'Clues', status: 'available', record: { ClueTier: 'Easy' } } }));
  const remembered = { format: 'chunk-planning-v1', stateRevision: 4, rows, clueLocations };
  const plan = Promise.withResolvers();
  const viewCache = { token: () => 1, current: () => true, remember() {},
    peek: (kind, key, revision) => kind === 'planning' && revision === 5 ? { value: remembered, revision: 4 } : undefined };
  const planning = createChunkPlanning({ el, button: (text, action, cls) => { const node = el('button', text, cls); node.events.click = action; return node; },
    details: (title, ...nodes) => { const node = el('details'); node.append(el('summary', title), ...nodes); return node; }, list: () => el('ul'), plain: value => value,
    state: () => state, memberId: () => 'a', selectedChunkId: () => '12342', definitions: fixture, preferences: () => ({ defaultChunkinfo: 'clues' }),
    viewCache, result: () => undefined, mapTasksAt: () => [],
    ensurePlanningResult: () => plan.promise, showTask() {} });
  const section = planning.render('12342').children[0], body = section.children[1];
  section.events.toggle();
  const places = walk(body).filter(node => node.className === 'info-row').length;
  const steps = walk(body).filter(node => node.tag === 'button').length;
  assert.equal(places, 45);
  assert.equal(steps, 15, 'locations + steps combined stay capped at 60');
  assert.ok(walk(body).some(node => node.textContent === 'More rows appear with the current plan.'), 'truncation note appears');
  plan.resolve({ format: 'chunk-planning-v1', stateRevision: 5, rows: [], clueLocations: [] });
});
