import test from 'node:test';
import assert from 'node:assert/strict';
import { projectPlayResult, PLAY_VIEW } from '../app/play-view.mjs';
import { projectDuoPlayResult, projectDuoSidebarResult } from '../app/duo-play-view.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { createRuleRegistry } from '../app/core/rules.mjs';
import { buildTaskCatalogue, encodePlayV2, encodePlayV2JSON } from '../app/play-v2.mjs';
import { gzipPrefix, gzipJSONObjectPrefix } from '../app/tasks/gzip-prefix.mjs';
import { constants as zlibConstants, crc32, deflateRawSync, gunzipSync } from 'node:zlib';
import { hydratePlayV2, indexTaskCatalogue, PLAY_V2_VIEW, TASK_CATALOGUE_FORMAT, MAX_PLAY_V2_ROWS, NULL_RUN, INLINE_RUN } from '../app/play-v2-hydrate.mjs';

// Synthetic worker catalogue: challenge rows, an equipment row and a row whose
// requirement alternatives drop level 1. Collection/custom rows are not listed.
const catalogueRows = [
  { id: 'rs3:task:a1', label: 'Mine copper ore', category: 'Mining', rawLabel: 'Mine ~|copper ore|~', aliases: ['rs3:Mining:Mine%20copper'], kind: 'task', level: 1 },
  { id: 'rs3:task:a2', label: 'Mine iron ore', category: 'Mining', rawLabel: 'Mine ~|iron ore|~', kind: 'task', level: 15, record: { Description: 'Synthetic description.', Skills: { Mining: 15 } } },
  { id: 'rs3:task:a3', label: 'Cook a shrimp', category: 'Cooking', rawLabel: 'Cook a ~|shrimp|~', kind: 'task', level: 1, record: { RequirementAlternatives: [['a']], Level: 1 } },
  { id: 'rs3:task:a4', label: 'Complete Example Quest', category: 'Quest', rawLabel: 'Example Quest', kind: 'task', completionGroup: 'quest:example' },
  { id: 'rs3:task:a5', label: 'Kill a goblin', category: 'Combat', rawLabel: 'Kill a ~|goblin|~', kind: 'task', completionIds: ['rs3:task:a5', 'rs3:task:a6'] },
  { id: 'rs3:task:a6', label: 'Kill a goblin (alt)', category: 'Combat', rawLabel: 'Kill a ~|goblin|~ (alt)', kind: 'task' },
  { id: 'rs3:task:a7', label: 'Never shown', category: 'Extra', rawLabel: 'Never shown', kind: 'task' },
  { id: 'rs3:task:a8', label: 'Ünicode “label” ✓', category: 'Nonskill', rawLabel: 'Ünicode “label” ✓', kind: 'task' },
  { id: 'rs3:task:a9', label: 'No category row', kind: 'task' },
  { id: 'rs3:equipment:e1', label: 'Obtain a bronze sword', category: 'BiS', rawLabel: 'Obtain a ~|bronze sword|~', aliases: ['rs3:BiS:Obtain'], kind: 'equipment', objectiveKind: 'equipment', itemId: 'item:1' },
  { id: 'rs3:task:a1', label: 'Duplicate ignored', category: 'Mining', kind: 'task' },
];
const catalogue = buildTaskCatalogue(catalogueRows, { datasetDigest: 'a'.repeat(64), neverShow: row => row.id === 'rs3:task:a7' });
const wireCatalogue = () => JSON.parse(catalogue.bytes.toString('utf8'));
const roundTrip = value => JSON.parse(JSON.stringify(value));

// A full worker result covering visible/hidden, completed/suppressed, blockers,
// warnings, equipment, collection, custom and sparse rows.
function fullResult() {
  const [a1, a2, a3, a4, a5, a6, a7, a8, a9, e1] = catalogueRows;
  const tasks = [
    { ...a1, status: 'available', hidden: false, obligation: true, primary: true, wiki: 'https://runescape.wiki/w/Copper_ore' },
    { ...a2, status: 'blocked', hidden: false, obligation: true, primary: false, blockers: [{ detail: 'Needs 15 Mining.', kind: 'skill' }, { detail: 'Second' }], wiki: 'https://runescape.wiki/w/Iron_ore' },
    { ...a3, status: 'available', hidden: false, obligation: false },
    { ...a4, status: 'completed', hidden: false, obligation: true, aliases: undefined },
    { ...a5, status: 'blocked', hidden: true, obligation: true, blockers: [{ detail: 'Hidden blocker' }] },
    { ...a6, label: 'Kill a goblin (display override)', status: 'unsupported', hidden: true, obligation: false },
    { ...a7, status: 'available', hidden: true, obligation: true },
    { ...a8, status: 'available', hidden: false, obligation: true, warnings: ['Synthetic warning'] },
    { ...a9, status: 'blocked', hidden: false, obligation: true },
    { ...e1, status: 'available', hidden: false, obligation: true, level: 1, primary: false, generated: true, equipmentName: 'Bronze sword', item: { id: 'item:1', name: 'Bronze sword' } },
    { id: 'rs3:collection:c1', label: 'Obtain a feather', category: 'Extra', rawLabel: 'Obtain a ~|feather|~', aliases: ['rs3:Extra:Obtain%20a%20feather'], kind: 'collection', status: 'available', hidden: false, obligation: true, generated: true, completionGroup: 'collection:feather' },
    { id: 'custom:note', label: 'My custom goal', category: 'Custom', status: 'available', hidden: false, obligation: true },
    { id: 'rs3:task:custom:abc', label: 'Custom planning row', category: 'Custom', status: 'completed', hidden: false, obligation: true, description: 'Inline' },
  ];
  delete tasks[3].aliases;
  // A sparse worker array serializes as null in play-v1.
  tasks.length = 15; tasks[14] = { ...a1, id: 'rs3:task:a1', status: 'completed', hidden: false, obligation: true };
  return {
    tasks,
    presentation: { tasks: [{ id: 'rs3:task:a1' }, { id: 'custom:note' }, { id: 'rs3:equipment:e1' }, { id: 'rs3:collection:c1' }],
      suppressed: { 'rs3:task:a4': ['Challenge already satisfied.'], 'rs3:task:custom:abc': ['Challenge already satisfied.'], 'rs3:task:a7': ['NeverShow'] } },
    metrics: { availableCount: 6, elapsedMs: 3 },
    access: { areas: ['12341'] },
    bossGates: [{ id: 'gate', boss: 'Boss', monsters: [], open: false, reason: 'Locked', gear: { items: ['item:1'] } }],
    partnerConnections: { regions: [], byChunk: {} },
    collectionPlanning: { completionGroups: { 'collection:feather': ['rs3:collection:c1'], 'quest:example': ['rs3:task:a4'] }, extra: true },
  };
}

function assertParity(v1, label) {
  const encoded = encodePlayV2(v1, catalogue.index);
  assert.ok(encoded, `${label}: encodes`);
  assert.equal(encoded.format, PLAY_V2_VIEW); assert.equal(encoded.catalogueDigest, catalogue.catalogueDigest);
  const hydrated = hydratePlayV2(roundTrip(encoded), wireCatalogue());
  assert.deepEqual(hydrated, v1, `${label}: hydrated value`);
  assert.equal(JSON.stringify(hydrated), JSON.stringify(v1), `${label}: hydrated bytes and key order`);
  return encoded;
}

test('the task catalogue is deterministic, columnar and digest-bound to its dataset and entries', () => {
  const value = wireCatalogue();
  assert.equal(value.format, TASK_CATALOGUE_FORMAT); assert.equal(value.count, 10, 'the duplicate id keeps its first row');
  assert.deepEqual(value.ids.slice(0, 2), ['rs3:task:a1', 'rs3:task:a2']);
  assert.deepEqual(value.labels.slice(0, 2), ['Mine copper ore', 'Mine iron ore']);
  assert.equal(value.categories[8], -1, 'an absent category stays absent');
  assert.deepEqual(value.kindNames, ['task', 'equipment']); assert.deepEqual(value.neverShow, [6]);
  assert.equal(Object.hasOwn(value.fields, 'aliases'), false, 'aliases are not part of the catalogue template');
  const again = buildTaskCatalogue(catalogueRows, { datasetDigest: 'a'.repeat(64), neverShow: row => row.id === 'rs3:task:a7' });
  assert.equal(again.catalogueDigest, catalogue.catalogueDigest); assert.deepEqual(again.bytes, catalogue.bytes);
  assert.notEqual(buildTaskCatalogue(catalogueRows, { datasetDigest: 'b'.repeat(64) }).catalogueDigest, catalogue.catalogueDigest);
  const relabelled = catalogueRows.map(row => row.id === 'rs3:task:a2' ? { ...row, label: 'Mine iron' } : row);
  assert.notEqual(buildTaskCatalogue(relabelled, { datasetDigest: 'a'.repeat(64) }).catalogueDigest, catalogue.catalogueDigest);
  assert.equal(indexTaskCatalogue(value).catalogueDigest, catalogue.catalogueDigest);
});

test('play-v2 hydrates to the exact play-v1 value for Personal, Group, completed, custom, equipment and collection rows', () => {
  const full = fullResult(), v1 = roundTrip(projectPlayResult(full));
  assert.equal(v1.tasks[13], null, 'the fixture covers a sparse row');
  assert.deepEqual(v1.presentation.completedTasks, [{ id: 'rs3:task:a4' }, { id: 'rs3:task:custom:abc' }]);
  assert.equal(Object.hasOwn(v1.tasks[2], 'level'), false, 'requirement alternatives drop level 1');
  const personal = assertParity(v1, 'Personal');
  assert.deepEqual(personal.tasks.inline.map(row => row?.id), ['rs3:collection:c1', 'custom:note', 'rs3:task:custom:abc']);
  assert.deepEqual(personal.presentation.tasks, [0, 'custom:note', 9, 'rs3:collection:c1']);
  // Server metadata appended after the play projection passes through unchanged.
  assertParity({ ...v1, stateRevision: 9, memberId: 'one', cache: { hit: false, worker: true } }, 'Personal with metadata');
  const state = createGroupState([{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }]);
  state.members[0].completedTasks = ['rs3:task:a5']; state.members[1].taskStatus = { 'rs3:task:a6': { backlogged: true } };
  // Group projections run on the worker's dense rows.
  const dense = { ...v1, memberId: 'one', tasks: v1.tasks.filter(Boolean) };
  const sidebar = roundTrip(projectDuoSidebarResult(dense, state, createRuleRegistry(), 'one'));
  assert.equal(sidebar.projection, 'duo-sidebar-v1'); assert.ok(sidebar.tasks.length < v1.tasks.length);
  assertParity(sidebar, 'Group sidebar');
  assertParity(roundTrip(projectDuoPlayResult(dense, state)), 'Group peer');
  assertParity({ ...v1, projection: 'duo-inspection-v1', neverShowIds: ['rs3:task:a7'] }, 'Group inspection');
  assertParity({ format: PLAY_VIEW, tasks: [] }, 'empty');
});

test('the worker encodes projected objects to bytes that hydrate to the exact play-v1 bytes, and refuses values it cannot describe', () => {
  // The worker encodes the projection object it is about to serialize, before
  // any JSON round trip: undefined members and array holes must match play-v1.
  const projected = projectPlayResult(fullResult());
  projected.tasks[0] = { ...projected.tasks[0], wiki: undefined };
  projected.extra = undefined;
  const v1 = Buffer.from(JSON.stringify(projected)), bytes = encodePlayV2JSON(projected, catalogue.index, v1.length);
  assert.ok(Buffer.isBuffer(bytes) && bytes.length < v1.length);
  assert.equal(JSON.stringify(hydratePlayV2(JSON.parse(bytes), wireCatalogue())), v1.toString());
  assert.equal(encodePlayV2JSON(projected, catalogue.index, bytes.length), undefined, 'a compact form that is not smaller is not carried');
  for (const value of [{ format: 'full', tasks: [] }, { format: PLAY_VIEW }, { format: PLAY_VIEW, tasks: {} }, { format: PLAY_VIEW, tasks: [], catalogueDigest: 'x' },
    { format: PLAY_VIEW, tasks: [], presentation: { encoding: 'refs-v1', tasks: [] } }, { format: PLAY_VIEW, tasks: [5] }, { format: PLAY_VIEW, tasks: [{ label: 'no id' }] },
    { format: PLAY_VIEW, tasks: [new Map()] }, null, 'play-v1']) {
    assert.equal(encodePlayV2JSON(value, catalogue.index), undefined, JSON.stringify(value));
  }
  // A presentation it cannot reference travels verbatim.
  const odd = { format: PLAY_VIEW, tasks: [], presentation: { tasks: [{ id: 'rs3:task:a1', extra: 1 }] } };
  assert.deepEqual(encodePlayV2(odd, catalogue.index).presentation, odd.presentation);
  assert.deepEqual(hydratePlayV2(roundTrip(encodePlayV2(odd, catalogue.index)), catalogue.index), odd);
});

test('hydrated catalogue rows are plain data objects, like parsed play-v1 rows', () => {
  const v1 = roundTrip(projectPlayResult(fullResult()));
  const hydrated = hydratePlayV2(roundTrip(encodePlayV2(v1, catalogue.index)), wireCatalogue());
  const rows = hydrated.tasks.filter(Boolean);
  assert.ok(rows.length > 8);
  for (const row of rows) {
    assert.equal(Object.getPrototypeOf(row), Object.prototype, row.id);
    assert.equal(Object.hasOwn(row, 'constructor'), false); assert.equal(row.constructor, Object);
    assert.deepEqual(Object.keys(row), Object.keys(v1.tasks.find(task => task?.id === row.id && JSON.stringify(task) === JSON.stringify(row))), row.id);
    assert.deepEqual(structuredClone(row), row);
  }
  assert.equal(JSON.stringify(hydrated), JSON.stringify(v1));
});

test('hydration bounds expanded rows before allocating and keeps __proto__ keys as own data', () => {
  const v2 = roundTrip(encodePlayV2(roundTrip(projectPlayResult(fullResult())), catalogue.index));
  // Row bombs: a few bytes of runs may not expand past the protocol row limit,
  // whether in one run or summed across many.
  const half = Math.ceil(MAX_PLAY_V2_ROWS / 2) + 1;
  for (const runs of [[NULL_RUN, MAX_PLAY_V2_ROWS + 1], [NULL_RUN, half, NULL_RUN, half], [NULL_RUN, 2 ** 31], [NULL_RUN, Number.MAX_SAFE_INTEGER],
    Array.from({ length: 64 }, (_, at) => at % 2 ? MAX_PLAY_V2_ROWS / 16 : NULL_RUN), [INLINE_RUN, MAX_PLAY_V2_ROWS + 1]]) {
    const value = roundTrip(v2); value.tasks = { runs, fields: {} };
    const started = performance.now();
    assert.throws(() => hydratePlayV2(value, catalogue.index), { code: 'PLAY_V2_INVALID' }, JSON.stringify(runs.slice(0, 4)));
    assert.ok(performance.now() - started < 250, 'refused before expanding rows');
  }
  // Inline rows are task objects with string ids, exactly as many as the runs name.
  for (const inline of [[5], [null], [[]], ['rs3:task:a1'], [{ id: 7 }], [{ label: 'no id' }]]) {
    const value = roundTrip(v2); value.tasks = { runs: [INLINE_RUN, 1], inline, fields: {} };
    assert.throws(() => hydratePlayV2(value, catalogue.index), { code: 'PLAY_V2_INVALID' }, JSON.stringify(inline));
  }
  // __proto__ arrives as an own JSON key in a top-level member, an inline row
  // and a presentation list; it stays own data and never reaches a prototype.
  const text = JSON.stringify({ format: PLAY_VIEW, tasks: [{ id: 'custom:proto', label: 'Proto', status: 'available' }], presentation: { tasks: [{ id: 'custom:proto' }] } })
    .replace('"label"', '"__proto__":{"polluted":true},"label"').replace('"presentation":{', '"presentation":{"__proto__":[{"id":"custom:proto"}],')
    .replace(/}$/, ',"__proto__":{"polluted":true}}');
  const v1 = JSON.parse(text);
  assert.ok(Object.hasOwn(v1, '__proto__') && Object.hasOwn(v1.tasks[0], '__proto__') && Object.hasOwn(v1.presentation, '__proto__'));
  const encoded = encodePlayV2JSON(v1, catalogue.index), hydrated = hydratePlayV2(JSON.parse(encoded), JSON.parse(catalogue.bytes));
  assert.equal(JSON.stringify(hydrated), text);
  assert.ok(Object.hasOwn(hydrated, '__proto__') && Object.hasOwn(hydrated.presentation, '__proto__') && Object.hasOwn(hydrated.tasks[0], '__proto__'));
  assert.equal(Object.getPrototypeOf(hydrated), Object.prototype); assert.equal(hydrated.polluted, undefined);
  assert.equal(Object.getPrototypeOf(hydrated.presentation), Object.prototype); assert.equal({}.polluted, undefined);
});

test('the catalogue index validates every column type and range', () => {
  const wire = wireCatalogue();
  const broken = [
    value => { value.count = -1; }, value => { value.count = 1.5; }, value => { value.count = MAX_PLAY_V2_ROWS * 2; },
    value => { value.ids[1] = value.ids[0]; }, value => { value.ids[0] = 7; },
    value => { value.labels[0] = 7; }, value => { value.labels[0] = { text: 'x' }; },
    value => { value.categoryNames = [7]; }, value => { value.categoryNames = 'Mining'; },
    value => { value.categories[0] = value.categoryNames.length; }, value => { value.categories[0] = -2; }, value => { value.categories[0] = 'Mining'; },
    value => { value.kindNames = [null]; }, value => { value.kinds[0] = value.kindNames.length; }, value => { value.kinds[0] = 0.5; },
    value => { value.neverShow = [value.count]; }, value => { value.neverShow = ['6']; }, value => { value.neverShow = 6; },
    value => { value.fields = []; }, value => { value.fields = { label: { s: [] } }; }, value => { value.fields = { __proto__: null, wiki: 'x' }; },
    value => { value.catalogueDigest = 7; }, value => { value.datasetDigest = 7; }, value => { value.values = {}; },
  ];
  for (const [index, mutate] of broken.entries()) {
    const value = roundTrip(wire); mutate(value);
    assert.throws(() => indexTaskCatalogue(value), { code: 'PLAY_V2_INVALID' }, `mutation ${index}`);
  }
  assert.equal(indexTaskCatalogue(roundTrip(wire)).count, wire.count);
});

test('hydration refuses another catalogue digest and malformed compact input', () => {
  const v2 = roundTrip(encodePlayV2(roundTrip(projectPlayResult(fullResult())), catalogue.index));
  const other = buildTaskCatalogue(catalogueRows, { datasetDigest: 'c'.repeat(64) });
  assert.throws(() => hydratePlayV2(v2, other.index), { code: 'PLAY_V2_CATALOGUE_MISMATCH' });
  assert.throws(() => hydratePlayV2({ ...v2, catalogueDigest: undefined }, catalogue.index), { code: 'PLAY_V2_CATALOGUE_MISMATCH' });
  assert.throws(() => hydratePlayV2({ ...v2, format: PLAY_VIEW }, catalogue.index), { code: 'PLAY_V2_INVALID' });
  const broken = [
    tasks => { tasks.runs = [0, 99]; },
    tasks => { tasks.runs = [0]; },
    tasks => { tasks.runs = [-7, 1]; },
    tasks => { tasks.runs = [0, 0]; },
    tasks => { tasks.inline = []; },
    tasks => { tasks.inline.push({ id: 'unused' }); },
    tasks => { tasks.fields.status = { c: '.' }; },
    tasks => { tasks.fields.status = { c: tasks.fields.status.c.replace(/[^.-]/, 'Z') }; },
    tasks => { tasks.fields.status = { s: [0] }; },
    tasks => { tasks.fields.status = { s: [999, 0] }; },
    tasks => { tasks.fields.status = { s: [0, 999] }; },
    tasks => { tasks.fields.status = 'x'; },
    tasks => { tasks.fields.unknown = { s: [] }; },
    tasks => { tasks.fields.id = { s: [] }; },
  ];
  for (const [index, mutate] of broken.entries()) {
    const value = roundTrip(v2); mutate(value.tasks);
    assert.throws(() => hydratePlayV2(value, catalogue.index), { code: 'PLAY_V2_INVALID' }, `mutation ${index}`);
  }
  assert.throws(() => hydratePlayV2({ ...v2, presentation: { encoding: 'refs-v1', tasks: [99] } }, catalogue.index), { code: 'PLAY_V2_INVALID' });
  assert.throws(() => indexTaskCatalogue({ ...wireCatalogue(), ids: ['x'] }), { code: 'PLAY_V2_INVALID' });
  assert.throws(() => indexTaskCatalogue({ ...wireCatalogue(), schemaVersion: 2 }), { code: 'PLAY_V2_INVALID' });
  assert.throws(() => indexTaskCatalogue({ ...wireCatalogue(), fields: { status: { s: [] } } }), { code: 'PLAY_V2_INVALID' });
});

test('hydrated rows never share objects with the compact value or each other', () => {
  const v1 = roundTrip(projectPlayResult(fullResult())), index = catalogue.index;
  const v2 = roundTrip(encodePlayV2(v1, index)), first = hydratePlayV2(v2, index), second = hydratePlayV2(v2, index);
  first.tasks[1].blockers[0].detail = 'Mutated'; first.tasks[9].item.name = 'Mutated';
  assert.deepEqual(second, v1);
  assert.deepEqual(hydratePlayV2(v2, index), v1);
});

test('hydration and encoding refuse field values of the wrong type in catalogue, override and inline columns', () => {
  const v1 = roundTrip(projectPlayResult(fullResult())), v2 = roundTrip(encodePlayV2(v1, catalogue.index));
  // A catalogue template column: completionIds of a5 points at a shared value.
  const wire = wireCatalogue(), [, at] = wire.fields.completionIds.s;
  wire.values[at] = {};
  assert.throws(() => indexTaskCatalogue(wire), { code: 'PLAY_V2_INVALID' });
  assert.throws(() => hydratePlayV2(v2, wire), { code: 'PLAY_V2_INVALID' });
  // A per-row override column.
  const override = roundTrip(v2);
  override.tasks.values.push({}); override.tasks.fields.completionIds = { s: [0, override.tasks.values.length - 1] };
  assert.throws(() => hydratePlayV2(override, catalogue.index), { code: 'PLAY_V2_INVALID' });
  for (const [key, value] of [['hidden', 'false'], ['blockers', {}], ['skillRequirements', { Mining: '15' }], ['label', 7]]) {
    const wrong = roundTrip(v2);
    wrong.tasks.values.push(value); wrong.tasks.fields[key] = { s: [0, wrong.tasks.values.length - 1] };
    assert.throws(() => hydratePlayV2(wrong, catalogue.index), { code: 'PLAY_V2_INVALID' }, key);
  }
  // An inline row.
  assert.ok(v2.tasks.inline.length);
  const inline = roundTrip(v2); inline.tasks.inline[0].completionIds = {};
  assert.throws(() => hydratePlayV2(inline, catalogue.index), { code: 'PLAY_V2_INVALID' });
  // The encoder leaves such lists as play-v1 instead of emitting a value hydration refuses.
  const inlineRow = roundTrip(v1); inlineRow.tasks.find(row => row.id === 'custom:note').completionIds = {};
  assert.equal(encodePlayV2(inlineRow, catalogue.index), undefined);
  const catalogueRow = roundTrip(v1); catalogueRow.tasks[0].completionIds = {};
  assert.equal(encodePlayV2(catalogueRow, catalogue.index), undefined);
  const invalidTemplate = buildTaskCatalogue([{ ...catalogueRows[4], completionIds: {} }, catalogueRows[5]], { datasetDigest: 'e'.repeat(64) });
  assert.equal(JSON.parse(invalidTemplate.bytes.toString('utf8')).fields.completionIds, undefined, 'an invalid template value stays out of the catalogue');
});

test('double hydration of inline rows and plain presentation never aliases objects', () => {
  const v1 = roundTrip(projectPlayResult(fullResult()));
  v1.tasks.find(row => row.id === 'custom:note').blockers = [{ detail: 'Inline blocker' }];
  v1.presentation = { tasks: [{ id: 'custom:note', extra: { nested: true } }] };
  const v2 = roundTrip(encodePlayV2(v1, catalogue.index));
  assert.ok(v2.tasks.inline.some(row => row.id === 'custom:note'));
  const first = hydratePlayV2(v2, catalogue.index), second = hydratePlayV2(v2, catalogue.index);
  const firstRow = first.tasks.find(row => row?.id === 'custom:note'), secondRow = second.tasks.find(row => row?.id === 'custom:note');
  assert.notEqual(firstRow, secondRow); assert.notEqual(firstRow.blockers, secondRow.blockers);
  assert.ok(!v2.tasks.inline.includes(firstRow));
  firstRow.blockers[0].detail = 'Mutated'; firstRow.label = 'Mutated';
  first.presentation.tasks[0].extra.nested = false; first.access.areas.push('mutated');
  assert.deepEqual(second, v1);
  assert.deepEqual(hydratePlayV2(v2, catalogue.index), v1);
});

test('worker gzip prefixes inflate exactly and complete as one gzip member with a raw deflate suffix', () => {
  const compact = encodePlayV2JSON(roundTrip(projectPlayResult(fullResult())), catalogue.index);
  let seed = 9;
  const noise = Buffer.from(Array.from({ length: 40000 }, () => (seed = (seed * 1103515245 + 12345) >>> 0) >>> 24));
  for (const raw of [Buffer.alloc(0), Buffer.from('{'), Buffer.alloc(70000, 0x7b), noise, compact, Buffer.from(JSON.stringify(Array.from({ length: 4000 }, (_, i) => ({ id: `r${i}`, s: i % 3 }))))]) {
    const prefix = Buffer.from(gzipPrefix(raw));
    assert.deepEqual(gunzipSync(prefix, { finishFlush: zlibConstants.Z_SYNC_FLUSH }), raw);
    const suffix = Buffer.from(',"x":1}'), trailer = Buffer.alloc(8);
    trailer.writeUInt32LE(crc32(suffix, crc32(raw)), 0); trailer.writeUInt32LE(raw.length + suffix.length, 4);
    assert.deepEqual(gunzipSync(Buffer.concat([prefix, deflateRawSync(suffix), trailer])), Buffer.concat([raw, suffix]));
  }
  const made = gzipJSONObjectPrefix(compact);
  assert.deepEqual(made.metadata, { crc32: crc32(compact.subarray(0, -1)), rawLength: compact.length - 1 });
  assert.deepEqual(gunzipSync(Buffer.from(made.prefix), { finishFlush: zlibConstants.Z_SYNC_FLUSH }), compact.subarray(0, -1));
  assert.equal(gzipJSONObjectPrefix(Buffer.from('[1]')), undefined);
});

// Seeded generator: every row key independently kept, removed or replaced, in
// canonical or shuffled key order, against a catalogue large enough for both
// code-string and sparse columns.
function random(seed) {
  let value = seed >>> 0;
  return () => { value = (value + 0x6D2B79F5) >>> 0; let t = value; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
test('randomized play-v1 lists round-trip exactly through play-v2', () => {
  const next = random(0xA3), pick = values => values[Math.floor(next() * values.length)], chance = p => next() < p;
  const rows = Array.from({ length: 180 }, (_, index) => ({ id: `rs3:task:r${index}`, label: `Row ${index % 70}`, ...(chance(0.9) ? { category: pick(['Mining', 'Quest', 'Extra', 'BiS']) } : {}),
    ...(chance(0.8) ? { rawLabel: `Raw ~|${index}|~` } : {}), ...(chance(0.5) ? { level: Math.floor(next() * 99) + 1 } : {}), ...(chance(0.1) ? { completionGroup: `g${index % 7}` } : {}),
    ...(chance(0.2) ? { record: { Description: `Description ${index % 90}`, Skills: { Mining: index % 99 + 1 } } } : {}), kind: chance(0.9) ? 'task' : 'equipment' }));
  const built = buildTaskCatalogue(rows, { datasetDigest: 'd'.repeat(64) }), wire = JSON.parse(built.bytes.toString('utf8'));
  const keys = ['label', 'category', 'status', 'hidden', 'obligation', 'aliases', 'completionGroup', 'completionIds', 'level', 'primary', 'generated',
    'equipmentName', 'item', 'rawLabel', 'wiki', 'skillRequirements', 'blockers', 'description'];
  const variant = key => {
    switch (key) {
      case 'label': return `Override ${Math.floor(next() * 120)}`;
      case 'category': return pick(['Mining', 'Quest', 'Custom']);
      case 'status': return pick(['available', 'blocked', 'completed', 'unsupported']);
      case 'hidden': case 'obligation': case 'primary': case 'generated': return chance(0.5);
      case 'aliases': case 'completionIds': return [`rs3:alias:${Math.floor(next() * 80)}`];
      case 'level': return Math.floor(next() * 120) + 1;
      case 'item': return { id: `item:${Math.floor(next() * 5)}`, nested: [1, { deep: true }] };
      case 'skillRequirements': return { Mining: Math.floor(next() * 99) + 1 };
      case 'blockers': return [{ detail: `Blocker ${Math.floor(next() * 200)}` }];
      default: return `${key} ${Math.floor(next() * 150)}`;
    }
  };
  const encodings = new Set();
  for (let round = 0; round < 40; round++) {
    const tasks = [];
    for (let position = 0; position < 300; position++) {
      if (chance(0.02)) { tasks.push(null); continue; }
      if (chance(0.03)) { tasks.push({ id: `custom:${position}`, label: 'Custom', status: 'available', hidden: false, obligation: true }); continue; }
      const base = chance(0.7) ? rows[(position + round) % rows.length] : pick(rows);
      const template = roundTrip(projectPlayResult({ tasks: [{ ...base, status: 'available', hidden: chance(0.6), obligation: true }] }).tasks[0]);
      const row = { id: base.id };
      for (const key of keys) {
        const roll = next();
        if (roll < 0.75) { if (Object.hasOwn(template, key)) row[key] = template[key]; }
        else if (roll < 0.9) row[key] = variant(key);
      }
      if (chance(0.03)) { const { id, ...rest } = row; tasks.push({ ...rest, id }); continue; }
      if (chance(0.02)) row.extra = 'not a play-v1 key';
      tasks.push(row);
    }
    const v1 = { format: PLAY_VIEW, tasks, presentation: { tasks: tasks.filter(Boolean).slice(0, 20).map(({ id }) => ({ id })), completedTasks: [] }, stateRevision: round };
    const encoded = encodePlayV2(roundTrip(v1), built.index);
    for (const column of Object.values(encoded.tasks.fields)) encodings.add(Object.hasOwn(column, 'c') ? 'codes' : 'sparse');
    if (encoded.tasks.inline) encodings.add('inline');
    const hydrated = hydratePlayV2(roundTrip(encoded), wire);
    assert.equal(JSON.stringify(hydrated), JSON.stringify(v1), `round ${round}`);
  }
  assert.deepEqual([...encodings].sort(), ['codes', 'inline', 'sparse']);
});

test('warm-results converts nested gzipJSONPrefixes buffers and preserves shared aliases', async t => {
  const { mkdtempSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const { createWarmResults } = await import('../app/tasks/warm-results.mjs');
  const { PLAY_V2_DIGEST } = await import('../app/play-v2-fields.mjs');
  const dir = mkdtempSync(join(tmpdir(), 'rs3-warm-v2-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createWarmResults({ warmStoreDirectory: dir }, { namespace: 'b'.repeat(64) });
  assert.ok(store);
  const shared = text => { const buf = Buffer.from(text), sab = new SharedArrayBuffer(buf.length); Buffer.from(sab).set(buf); return sab; };
  const playJSON = shared('{"format":"play-v1","tasks":[]}');
  const playV2JSON = shared('{"format":"play-v2","tasks":{"runs":[]}}');
  const sharedTwin = shared('{"format":"play-v2","tasks":{"runs":[]},"duo":true}');
  const prefixPlay = gzipJSONObjectPrefix(Buffer.from(playV2JSON));
  const prefixDuo = gzipJSONObjectPrefix(Buffer.from(sharedTwin));
  const prefixPlaySab = new SharedArrayBuffer(prefixPlay.prefix.length); Buffer.from(prefixPlaySab).set(prefixPlay.prefix);
  const prefixDuoSab = new SharedArrayBuffer(prefixDuo.prefix.length); Buffer.from(prefixDuoSab).set(prefixDuo.prefix);
  const key = store.key({ type: 'predict', state: { revision: 1 } });
  const digest = 'c'.repeat(64);
  store.put(key, {
    playJSON, playV2JSON, duoV2JSON: sharedTwin, duoSidebarV2JSON: sharedTwin, [PLAY_V2_DIGEST]: digest,
    gzipJSONPrefixes: { playV2JSON: prefixPlaySab, duoV2JSON: prefixDuoSab, duoSidebarV2JSON: prefixDuoSab },
    gzipJSONPrefixMetadata: { playV2JSON: prefixPlay.metadata, duoV2JSON: prefixDuo.metadata, duoSidebarV2JSON: prefixDuo.metadata },
    unlockReuse: {
      taskInputKey: 'd'.repeat(64), memberId: 'one', sourceRevision: 1,
      playJSON, duoJSON: playJSON, duoSidebarJSON: playJSON,
      playV2JSON, duoV2JSON: sharedTwin, duoSidebarV2JSON: sharedTwin, [PLAY_V2_DIGEST]: digest,
      gzipJSONPrefixes: { playV2JSON: prefixPlaySab, duoV2JSON: prefixDuoSab, duoSidebarV2JSON: prefixDuoSab },
      gzipJSONPrefixMetadata: { playV2JSON: prefixPlay.metadata, duoV2JSON: prefixDuo.metadata, duoSidebarV2JSON: prefixDuo.metadata },
    },
  });
  const restored = store.get(key);
  assert.ok(restored, 'warm reply carrying nested gzipJSONPrefixes must round-trip cleanly');
  assert.ok(restored.gzipJSONPrefixes.playV2JSON instanceof SharedArrayBuffer);
  assert.ok(restored.gzipJSONPrefixes.duoV2JSON instanceof SharedArrayBuffer);
  assert.equal(restored.gzipJSONPrefixes.duoV2JSON, restored.gzipJSONPrefixes.duoSidebarV2JSON, 'prefix alias preserved');
  assert.equal(restored.gzipJSONPrefixes.playV2JSON, restored.unlockReuse.gzipJSONPrefixes.playV2JSON, 'cross-packet prefix alias preserved');
  assert.deepEqual(new Uint8Array(restored.gzipJSONPrefixes.playV2JSON), prefixPlay.prefix);
  assert.deepEqual(new Uint8Array(restored.unlockReuse.gzipJSONPrefixes.duoV2JSON), prefixDuo.prefix);
});
