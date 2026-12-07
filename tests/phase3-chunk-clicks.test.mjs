// Phase 3 fast chunk clicks: one chunk's planning rows come from a per-chunk
// lookup that must equal the full location index exactly, and the Preview
// partner pre-cache may take the play fast path only because its compact
// projections equal the full evaluation's. Plain logic: no calculators.
import test from 'node:test';
import assert from 'node:assert/strict';
import { buildChunkPlanningIndex, chunkPlanningLookup, chunkPlanningLookupSteps } from '../app/tasks/chunk-planning-index.mjs';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions } from '../app/dataset-pipeline.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { prepareChunkPredictionState, predictChunkFromPreparedState } from '../app/core/planning.mjs';
import { projectPlayResult } from '../app/play-view.mjs';

// Deterministic pseudo-random data; no clock or global randomness.
function generator(seed) {
  let value = seed >>> 0;
  const next = () => {
    value = (value + 0x6D2B79F5) >>> 0;
    let t = value;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const int = n => Math.floor(next() * n);
  return { next, int, pick: list => list[int(list.length)], chance: p => next() < p };
}

const KINDS = [['Object', 'Objects', 'objects'], ['NPC', 'NPCs', 'npcs'], ['Monster', 'Monsters', 'monsters'], ['Shop', 'Shops', 'shops'], ['Spawn', 'Spawns', 'items']];

// Sections, numeric name aliases, named interiors, world-only chunks and
// areas, plus-expansions, source gates and clue markers on unknown places.
function syntheticWorld(seed) {
  const random = generator(seed);
  const names = Object.fromEntries(KINDS.map(([kind]) => [kind, Array.from({ length: 6 }, (_, i) => `${kind} ${i}`)]));
  const interiors = ['Puro-Puro', 'Dorgesh-Kaan', 'Zanaris', 'Keldagrim'];
  const chunks = {};
  const features = () => {
    const record = {};
    for (const [kind] of KINDS) if (random.chance(0.45)) {
      record[kind] = {};
      for (let i = 0, n = 1 + random.int(3); i < n; i++) record[kind][random.pick(names[kind])] = random.chance(0.15) ? false : 1 + random.int(3);
    }
    return record;
  };
  const numeric = Array.from({ length: 14 }, (_, i) => String(12000 + i * 7));
  for (const id of numeric) {
    const record = features();
    if (random.chance(0.5)) {
      record.Sections = {};
      for (let s = 1, n = 1 + random.int(3); s <= n; s++) record.Sections[String(s)] = features();
    }
    chunks[id] = record;
  }
  for (const name of interiors) chunks[name] = features();
  // Numeric aliases of named interiors; one alias of a numeric name.
  chunks['9000'] = { Name: 'Dorgesh-Kaan' }; chunks['9001'] = { Name: 'Puro-Puro', ...features() };
  chunks['9002'] = { Name: numeric[3] }; chunks['9003'] = { Name: 'Nowhere' };
  const world = { chunks: new Map([...numeric, '30000', '30001'].map(id => [id, {}])), areas: new Map([['Area-One', {}], ['Area Two', {}]]) };
  const plus = list => Object.fromEntries(list.map((value, i) => [`${value}[+]`, [value, list[(i + 1) % list.length]]]));
  const codeItems = {
    chunksPlus: { 'Village[+]': [`${numeric[0]}-1`, 'Puro-Puro', numeric[5]], 'Cave[+]': ['Zanaris', '9000', '30000'] },
    objectsPlus: plus(names.Object), npcsPlus: plus(names.NPC), monstersPlus: plus(names.Monster), shopsPlus: plus(names.Shop), itemsPlus: plus(names.Spawn),
  };
  const taskUnlocks = {};
  for (const [kind, plural] of KINDS) {
    taskUnlocks[plural] = {};
    for (const name of names[kind]) if (random.chance(0.5)) {
      const gates = {};
      for (let i = 0, n = 1 + random.int(3); i < n; i++) {
        const location = random.chance(0.3) ? 'Area-One' : random.chance(0.2) ? 'Unknown place' : random.pick([...numeric, ...interiors]);
        gates[location] = random.pick([true, false, 'Some task', { task: 'gate' }]);
      }
      taskUnlocks[plural][name] = gates;
    }
  }
  const clues = { easy: {}, hard: {} };
  for (const location of [...numeric.slice(0, 6), `${numeric[1]}-1`, 'Puro-Puro', '9000', '9002', 'Area Two', 'Unknown place', '30001']) {
    clues[random.pick(['easy', 'hard'])][location] = random.chance(0.5);
  }
  return { definitions: { chunks, codeItems, taskUnlocks, clues }, world, names, numeric, interiors };
}

function syntheticResult(seed, { names, numeric, interiors }) {
  const random = generator(seed);
  const places = [...numeric, ...numeric.map(id => `${id}-1`), ...numeric.map(id => `${id}-2`), ...interiors, '9000', '9001', '9002', '9003', '30000', 'Area-One', 'Area Two', 'Unknown place', 12345];
  const tasks = [];
  for (let i = 0; i < 160; i++) {
    const record = {};
    if (random.chance(0.35)) record.Chunks = random.chance(0.5) ? random.pick([...places, 'Village[+]', 'Cave[+]', 'Village[+]*']) : [random.pick(places), random.pick(places)];
    for (const [field, kind] of [['Objects', 'Object'], ['NPCs', 'NPC'], ['Monsters', 'Monster'], ['Monster', 'Monster'], ['Shops', 'Shop'], ['Spawns', 'Spawn'], ['Items', 'Spawn']]) {
      if (!random.chance(0.25)) continue;
      const token = () => random.chance(0.25) ? `${random.pick(names[kind])}[+]` : random.chance(0.1) ? `${random.pick(names[kind])}*` : random.pick(names[kind]);
      record[field] = random.chance(0.5) ? token() : [token(), token()];
    }
    if (random.chance(0.2)) {
      const [kind, plural] = random.pick(KINDS.filter(([kind]) => kind !== 'Spawn'));
      record.SourceLocations = [{ field: plural, name: random.pick(names[kind]), ...(random.chance(0.7) ? { locations: [random.pick(numeric), random.pick(interiors)] } : {}) }, null];
    }
    if (random.chance(0.2)) record.ClueTier = random.pick(['easy', 'hard']);
    const sources = [];
    for (let s = 0, n = random.int(3); s < n; s++) {
      const source = { kind: random.pick(['chunks', 'objects', 'items', undefined]) };
      if (random.chance(0.6)) source.location = random.pick([...places, '', null]);
      if (random.chance(0.3)) source.locations = random.chance(0.5) ? random.pick(places) : [random.pick(places), random.pick(places)];
      if (random.chance(0.6)) source.name = random.pick([...places, 'Anvil']);
      else if (random.chance(0.5)) source.source = 'Shop stock';
      sources.push(source);
    }
    // Repeated IDs keep the first row's task, as the full index does.
    const id = random.chance(0.06) && tasks.length ? tasks[random.int(tasks.length)].id : `task:${i}`;
    tasks.push({ id, label: id, category: random.pick(['Extra', 'Quest', 'Mining']), status: random.pick(['available', 'blocked']),
      hidden: random.chance(0.3), obligation: random.chance(0.8), blockers: [{ detail: 'Synthetic blocker.' }], record, sources });
  }
  if (random.chance(0.5)) tasks.push({ id: 'no-record', label: 'No record', category: 'Extra', status: 'blocked', sources: [{ kind: 'chunks', name: numeric[2] }] });
  return { tasks };
}

// Every key the full index files, plus unknown, alias and numeric keys.
function probeKeys(index, extra) {
  return [...new Set([...index.byLocation.keys(), ...index.clueLocations.keys(), ...extra])];
}

const IMMUTABLE = Object.freeze({ immutable: true });
function assertSameLookup(definitions, result, world, index, chunkId, label, options) {
  const lookup = chunkPlanningLookup(definitions, result, world, chunkId, options);
  const expectedRows = [...index.byLocation.get(String(chunkId))?.values() ?? []];
  assert.equal(lookup.rows.length, expectedRows.length, `${label} ${chunkId}: row count`);
  lookup.rows.forEach((row, i) => {
    assert.equal(row.task, expectedRows[i].task, `${label} ${chunkId}: row ${i} keeps the same task object`);
    assert.deepEqual(row.evidence, expectedRows[i].evidence, `${label} ${chunkId}: row ${i} evidence order`);
  });
  assert.deepEqual(lookup.clueLocations, index.clueLocations.get(String(chunkId)) ?? [], `${label} ${chunkId}: clues`);
}

test('per-chunk planning lookups equal the full location index on randomized synthetic worlds', () => {
  for (let seed = 1; seed <= 24; seed++) {
    const shape = syntheticWorld(seed * 7919);
    // A fresh definitions object per world keeps each declaration index honest.
    const { definitions, world } = shape;
    for (let variant = 0; variant < 3; variant++) {
      const result = syntheticResult(seed * 104729 + variant, shape);
      const index = buildChunkPlanningIndex(definitions, result, world);
      const keys = probeKeys(index, ['9000', '9001', '9002', '9003', '30000', '30001', 'Area-One', 'Area Two', 'Unknown place', 'Puro', '12345', '', 12000, ...shape.numeric]);
      for (const key of keys) {
        assertSameLookup(definitions, result, world, index, key, `seed ${seed}/${variant}`);
        assertSameLookup(definitions, result, world, index, key, `immutable seed ${seed}/${variant}`, IMMUTABLE);
      }
    }
  }
});

test('one definitions object reused across worlds answers each world from its own locations', () => {
  const shape = syntheticWorld(31337), result = syntheticResult(4242, shape), { definitions } = shape;
  const other = { chunks: new Map([['30001', {}], ['30002', {}]]), areas: new Map([['Area Three', {}]]) };
  result.tasks.push({ id: 'world-only', record: { Chunks: ['30000', '30001', '30002', 'Area-One', 'Area Three'] }, sources: [] });
  // No world first, then both worlds, in both caller modes and repeatedly.
  for (const world of [undefined, shape.world, other, shape.world, undefined, other]) {
    const index = buildChunkPlanningIndex(definitions, result, world);
    const keys = probeKeys(index, ['30000', '30001', '30002', 'Area-One', 'Area Three']);
    for (const options of [undefined, IMMUTABLE]) for (const key of keys) assertSameLookup(definitions, result, world, index, key, 'cross-world', options);
  }
  const rows = (world, key, options) => chunkPlanningLookup(definitions, result, world, key, options).rows.map(row => row.task.id);
  for (const options of [undefined, IMMUTABLE]) {
    assert.ok(rows(shape.world, '30000', options).includes('world-only'));
    assert.ok(!rows(other, '30000', options).includes('world-only'), 'the other world has no 30000');
    assert.ok(rows(other, '30002', options).includes('world-only'));
    assert.ok(!rows(shape.world, '30002', options).includes('world-only'), 'the first world has no 30002');
    assert.ok(!rows(undefined, '30002', options).includes('world-only'), 'no world declares no world-only chunk');
  }
  assert.ok(buildChunkPlanningIndex(definitions, result, other).byLocation.get('Area Three')?.has('world-only'));
  assert.equal(buildChunkPlanningIndex(definitions, result, shape.world).byLocation.get('Area Three'), undefined);
});

test('a default (mutable) caller sees edits to task records and clue markers', () => {
  const definitions = { chunks: { '12342': { Sections: { '1': { Object: { Anvil: 1 } } } }, 'Puro-Puro': {} },
    clues: { easy: { '12342-1': true } }, codeItems: {}, taskUnlocks: {} };
  const task = { id: 'edited', label: 'Edited', record: { Chunks: ['12342'] }, sources: [] }, result = { tasks: [task] };
  const ids = key => chunkPlanningLookup(definitions, result, undefined, key).rows.map(row => row.task.id);
  assert.deepEqual(ids('12342'), ['edited']);
  assert.deepEqual(ids('Puro-Puro'), []);
  task.record.Chunks = ['Puro-Puro'];
  assert.deepEqual(ids('12342'), [], 'a mutated record.Chunks drops its old location');
  assert.deepEqual(ids('Puro-Puro'), ['edited'], 'and reaches its new one');
  task.record.Chunks.push('12342-1');
  assert.deepEqual(chunkPlanningLookup(definitions, result, undefined, '12342').rows[0].evidence,
    [{ location: '12342-1', reason: 'Declared location requirement' }], 'an in-place push is read again');
  task.record = { Objects: ['Anvil'] };
  assert.deepEqual(chunkPlanningLookup(definitions, result, undefined, '12342-1').rows[0].evidence,
    [{ location: '12342-1', reason: 'Declared object requirement: Anvil' }], 'a replaced record is expanded afresh');

  const clues = key => chunkPlanningLookup(definitions, result, undefined, key).clueLocations;
  assert.deepEqual(clues('12342'), [{ tier: 'easy', location: '12342-1', marker: true }]);
  definitions.clues.easy['12342-1'] = false;
  definitions.clues.hard = { 'Puro-Puro': true };
  assert.deepEqual(clues('12342'), [{ tier: 'easy', location: '12342-1', marker: false }], 'a mutated clue marker is read again');
  assert.deepEqual(clues('Puro-Puro'), [{ tier: 'hard', location: 'Puro-Puro', marker: true }], 'an added clue tier is read again');
  definitions.chunks['Puro-Puro'].Object = { Portal: 1 };
  result.tasks.push({ id: 'portal', record: { Objects: ['Portal'] }, sources: [] });
  assert.deepEqual(chunkPlanningLookup(definitions, result, undefined, 'Puro-Puro').rows.map(row => row.task.id), ['portal'],
    'a newly declared source is read again');
});

// A large synthetic world: thousands of chunk records, sections, sources,
// world keys and clue markers, so cold static initialization spans many steps.
function largeShape(size = 2400) {
  const chunks = {}, clues = { easy: {} }, ids = [];
  for (let i = 0; i < size; i++) {
    const id = String(20000 + i); ids.push(id);
    chunks[id] = { Object: { [`Rock ${i % 40}`]: 1 }, NPC: { [`Guide ${i % 25}`]: i % 7 ? 1 : false },
      ...(i % 3 ? {} : { Sections: { '1': { Spawn: { [`Ore ${i % 30}`]: 1 } }, '2': {} } }) };
    if (i % 11 === 0) clues.easy[`${id}${i % 2 ? '-1' : ''}`] = i % 4 === 0;
  }
  chunks['7000'] = { Name: ids[5] };
  const world = { chunks: new Map(ids.concat(['40000', '40001']).map(id => [id, {}])), areas: new Map([['Big Area', {}]]) };
  return { definitions: { chunks, clues, codeItems: {}, taskUnlocks: { Objects: { 'Rock 3': { [ids[3]]: 'Gate', 'Big Area': true } } } }, world, ids };
}
const drain = steps => { let yields = 0; while (!steps.next().done) yields++; return yields; };

test('a lookup cancelled during cold static initialization publishes nothing; later lookups stay exact', () => {
  const { ids, world } = largeShape();
  const tasks = Array.from({ length: 60 }, (_, i) => ({ id: `t${i}`, record: { Chunks: [ids[i * 7], `${ids[i * 3]}-1`, '7000'], Objects: [`Rock ${i % 40}`] },
    sources: [{ kind: 'chunks', name: ids[i] }] }));
  const keys = [ids[0], ids[3], ids[5], `${ids[3]}-1`, '7000', ids[ids.length - 1], '40000', 'Big Area'];
  // A default lookup never publishes, so it measures cold initialization.
  const coldYields = drain(chunkPlanningLookupSteps(largeShape().definitions, { tasks: [] }, world, ids[0]));
  assert.ok(coldYields > 40, `cold initialization yields in bounded steps (${coldYields})`);
  for (const at of [1, Math.floor(coldYields / 3), Math.floor(coldYields / 2), coldYields - 1]) {
    const { definitions } = largeShape();
    let yields = 0;
    const steps = chunkPlanningLookupSteps(definitions, { tasks }, world, ids[0], () => yields < at, IMMUTABLE);
    assert.throws(() => { while (!steps.next().done) yields++; }, /viewed chunk changed/);
    assert.equal(yields, at, 'cancelled inside static initialization');
    // The cancelled build left no complete static maps behind: the next
    // immutable lookup still has initialization work, then publishes it.
    const resumed = drain(chunkPlanningLookupSteps(definitions, { tasks: [] }, world, ids[0], undefined, IMMUTABLE));
    assert.ok(resumed > 0 && resumed <= coldYields, `initialization after cancellation at ${at}: ${resumed}`);
    if (at < coldYields / 3) assert.equal(resumed, coldYields, 'an early cancellation publishes nothing');
    assert.equal(drain(chunkPlanningLookupSteps(definitions, { tasks: [] }, world, ids[0], undefined, IMMUTABLE)), 0, 'a completed build is reused');
    const index = buildChunkPlanningIndex(definitions, { tasks }, world);
    for (const key of keys) {
      assertSameLookup(definitions, { tasks }, world, index, key, `after cancellation at ${at}`, IMMUTABLE);
      assertSameLookup(definitions, { tasks }, world, index, key, `mutable after cancellation at ${at}`);
    }
  }
});

test('one large task yields and observes cancellation inside its expansions, sources and selectors', () => {
  const { definitions, world, ids } = largeShape(1200);
  const rocks = Array.from({ length: 40 }, (_, i) => `Rock ${i}`);
  definitions.codeItems = { chunksPlus: { 'Everywhere[+]': ids.flatMap(id => [id, `${id}-1`]) }, objectsPlus: { 'Any rock[+]': rocks } };
  const record = { Chunks: ['Everywhere[+]', ids[2]], Objects: ['Any rock[+]', 'Rock 2'],
    // Many selectors for other names, then one listing many locations.
    SourceLocations: [...Array.from({ length: 600 }, (_, i) => ({ field: 'NPCs', name: `Guide ${i % 25}`, locations: [ids[i]] })),
      { field: 'Objects', name: 'Rock 2', locations: [...ids.slice(0, 900).reverse(), null] }] };
  const sources = Array.from({ length: 1500 }, (_, i) => ({ kind: i % 2 ? 'objects' : 'chunks', name: ids[i % ids.length], location: ids[(i * 13) % ids.length],
    locations: [ids[(i * 5) % ids.length], `${ids[(i * 5) % ids.length]}-1`] }));
  const tasks = [{ id: 'huge', record, sources }, { id: 'small', record: { Chunks: [ids[2]] }, sources: [] }];
  const keys = [ids[2], ids[42], `${ids[3]}-1`, ids[1100], ids[3], '7000'];
  // Static maps are warm, so every yield below comes from the per-task scan.
  drain(chunkPlanningLookupSteps(definitions, { tasks: [] }, world, ids[2], undefined, IMMUTABLE));
  for (const key of keys) {
    const yields = drain(chunkPlanningLookupSteps(definitions, { tasks: [tasks[0]] }, world, key, undefined, IMMUTABLE));
    assert.ok(yields > 30, `one task spans many bounded steps for ${key} (${yields})`);
  }
  const index = buildChunkPlanningIndex(definitions, { tasks }, world);
  // A fresh record object has no cached expansion plan.
  for (const at of [1, 4, 12, 30]) {
    const fresh = [{ ...tasks[0], record: { ...record } }, tasks[1]];
    let yields = 0;
    const steps = chunkPlanningLookupSteps(definitions, { tasks: fresh }, world, ids[2], () => yields < at, IMMUTABLE);
    assert.throws(() => { while (!steps.next().done) yields++; }, /viewed chunk changed/);
    assert.equal(yields, at, 'cancelled inside the first task');
    // A cancelled expansion keeps no partial plan for that record.
    const freshIndex = buildChunkPlanningIndex(definitions, { tasks: fresh }, world);
    for (const key of keys) assertSameLookup(definitions, { tasks: fresh }, world, freshIndex, key, `after cancellation at ${at}`, IMMUTABLE);
  }
  for (const key of keys) assertSameLookup(definitions, { tasks }, world, index, key, 'large task', IMMUTABLE);
});

test('lookup steps stop when the viewed chunk changes and retain no partial rows', () => {
  const shape = syntheticWorld(99), tasks = Array.from({ length: 400 }, (_, i) => ({ id: `t${i}`, record: { Chunks: [shape.numeric[0]] }, sources: [] }));
  let current = true, slices = 0;
  const steps = chunkPlanningLookupSteps(shape.definitions, { tasks }, shape.world, shape.numeric[0], () => current);
  assert.throws(() => { for (;;) { const next = steps.next(); if (next.done) break; if (++slices === 2) current = false; } }, /viewed chunk changed/);
  assert.ok(slices >= 2, 'the lookup yields between task slices');
  const complete = chunkPlanningLookup(shape.definitions, { tasks }, shape.world, shape.numeric[0]);
  assert.equal(complete.rows.length, 400);
  assert.deepEqual(complete.rows[0].evidence, [{ location: shape.numeric[0], reason: 'Declared location requirement' }]);
});

test('existing fixture semantics: sections, aliases, gates and clue markers', () => {
  const definitions = { chunks: { '12342': { Sections: { '1': { Object: { Anvil: 1 } }, '2': { NPC: { Banker: 1 } } } }, 'Puro-Puro': { Object: { Portal: 1 } }, 'Dorgesh-Kaan': {}, '9000': { Name: 'Dorgesh-Kaan' } },
    clues: { easy: { '12342-1': true, 'Puro-Puro': false } }, codeItems: { chunksPlus: { 'Village[+]': ['12342-1', 'Puro-Puro'] } },
    taskUnlocks: { Objects: { Anvil: { '12342': 'Smithing gate' } } } };
  const task = (id, record, sources = []) => ({ id, label: id, category: 'Extra', record, sources, status: 'blocked', blockers: [{ detail: 'Personal quest required.' }] });
  const result = { tasks: [task('alias', { Chunks: ['Village[+]'] }), task('feature', { Objects: ['Anvil'] }), task('interior', { Chunks: ['Dorgesh-Kaan'] }),
    task('clue', { ClueTier: 'easy' }, [{ location: 'Puro-Puro', kind: 'objects', name: 'Portal' }])] };
  const index = buildChunkPlanningIndex(definitions, result);
  for (const key of ['12342', '12342-1', '12342-2', 'Puro-Puro', 'Dorgesh-Kaan', '9000', 'Puro']) assertSameLookup(definitions, result, undefined, index, key, 'fixture');
  assert.deepEqual(chunkPlanningLookup(definitions, result, undefined, '12342').rows.find(row => row.task.id === 'feature').evidence,
    ['12342-1', '12342'].map(location => ({ location, reason: 'Declared object requirement: Anvil · An additional source-task gate is declared' })),
    'a declared gate location joins the feature section as evidence');
});

test('many aliases to one canonical destination stay O(N), yield cleanly and match the full index', () => {
  const aliasIds = Array.from({ length: 1800 }, (_, i) => String(10000 + i));
  const chunks = { 'Shared Hub': { Object: { Fountain: 1 } } };
  for (const id of aliasIds) chunks[id] = { Name: 'Shared Hub' };
  const definitions = { chunks, clues: { hard: { 'Shared Hub': true, [aliasIds[7]]: false } } };
  const world = { chunks: new Map(Object.keys(chunks).map(id => [id, {}])), areas: new Map() };
  const tasks = [
    { id: 'by-alias', label: 'By alias', category: 'Extra', record: { Chunks: [aliasIds[500]] }, sources: [] },
    { id: 'by-object', label: 'By object', category: 'Extra', record: { Objects: ['Fountain'] }, sources: [] },
    { id: 'by-source', label: 'By source', category: 'Extra', record: {}, sources: [{ location: aliasIds[1799], name: 'Warp' }] },
  ];
  const result = { tasks };
  // Cancel mid-build and verify nothing partial is cached.
  let cancelledYields = 0;
  const cancelledSteps = chunkPlanningLookupSteps(definitions, result, world, aliasIds[500], () => cancelledYields < 5, IMMUTABLE);
  assert.throws(() => { while (!cancelledSteps.next().done) cancelledYields++; }, /viewed chunk changed/);
  assert.equal(cancelledYields, 5);
  // Complete build yields across bounded steps (linear in alias count, not quadratic).
  const yields = drain(chunkPlanningLookupSteps(definitions, result, world, aliasIds[500], undefined, IMMUTABLE));
  assert.ok(yields >= 20 && yields < 500, `linear bounded yields for 1800 aliases (got ${yields})`);
  const expected = buildChunkPlanningIndex(definitions, result, world);
  for (const key of ['Shared Hub', aliasIds[0], aliasIds[7], aliasIds[500], aliasIds[1799], 'unknown']) {
    assertSameLookup(definitions, result, world, expected, key, `shared-hub ${key}`, IMMUTABLE);
  }
});

const native = await (async () => {
  if (!selectedDataset.capabilities?.cacheWalking) return null;
  try {
    const loaded = await loadDatasetInputs(selectedDataset, { loadTaskMap: false });
    const definitions = prepareServerDefinitions(JSON.parse(loaded.definitionBytes), selectedDataset, { reviewedOverlays: true });
    return { definitions, world: buildWorld(definitions, { dataset: selectedDataset, reviewedOverlays: true }) };
  } catch { return null; }
})();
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
function duo(size = 30) {
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.members[0].unlocked = region('12850', size); state.members[1].unlocked = region('12854', size);
  return state;
}
const withSolver = (enabled, run) => {
  const before = process.env.RS3_WASM_SOLVER;
  process.env.RS3_WASM_SOLVER = enabled ? '1' : '0';
  try { return run(); } finally { if (before === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = before; }
};
const frontier = (state, memberId) => {
  const owned = new Set(state.members.find(member => member.id === memberId).unlocked);
  return [...new Set([...owned].flatMap(id => [...native.world.neighbors.get(id) ?? []]))].filter(id => !owned.has(id) && native.world.surface.has(id)).sort();
};

test('per-chunk lookups equal the full index over a real full evaluation', { skip }, () => {
  const engine = createTaskEngine(native.definitions, { dataset: selectedDataset });
  const state = duo(30), result = withSolver(false, () => engine.evaluate(state, 'p1', { reuseEligibility: false }));
  const index = buildChunkPlanningIndex(native.definitions, result, native.world);
  const keys = [...index.byLocation.keys()].sort();
  // Every unlocked chunk, its frontier, and an even sample of all other keys.
  const sample = new Set([...state.members[0].unlocked, ...frontier(state, 'p1'), ...keys.filter((_, i) => i % Math.max(1, Math.floor(keys.length / 150)) === 0)]);
  for (const key of sample) assertSameLookup(native.definitions, result, native.world, index, key, 'native', IMMUTABLE);
  // A default caller rebuilds its static maps on every call; spot-check it.
  for (const key of [...sample].slice(0, 3)) assertSameLookup(native.definitions, result, native.world, index, key, 'native mutable');
});

// The partner pre-cache publishes only compact play bytes for the Preview's
// hypothetical state. Those bytes must equal a full evaluation's projection
// (the scheduler serves them as the saved partner's task list).
test('a partner after a hypothetical unlock projects identical play facts on the fast path', { skip }, () => {
  const packs = new Map(), cache = { namespace: '2'.repeat(64), get: key => packs.get(key), put: (key, bytes) => { packs.set(key, bytes); return true; } };
  const full = createTaskEngine(native.definitions, { dataset: selectedDataset });
  const fast = createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: cache });
  withSolver(true, () => fast.prepare({}));
  const state = duo(30), prepared = prepareChunkPredictionState(state);
  const evaluateFull = { evaluate: (input, memberId) => withSolver(false, () => full.evaluate(input, memberId, { reuseEligibility: false })) };
  // Work counters (passes, checks, dependency and access passes) describe how a
  // result was computed; every other metric and play fact must match.
  const play = result => {
    const { metrics, ...rest } = projectPlayResult(result);
    const { passes: _p, checks: _c, dependencyChecks: _d, accessPasses: _a, elapsedMs: _e, ...facts } = metrics;
    return { ...rest, metrics: facts };
  };
  let accepted = 0;
  for (const chunkId of frontier(state, 'p1').slice(0, 2)) {
    const prediction = predictChunkFromPreparedState(prepared, 'p1', chunkId, { world: native.world, engine: evaluateFull });
    const expected = withSolver(false, () => full.evaluate(prediction.state, 'p2', { reuseEligibility: false }));
    const actual = withSolver(true, () => fast.evaluate(prediction.state, 'p2', { reuseEligibility: false, playFastPath: true }));
    if (actual.metrics.playOnly) accepted++;
    assert.deepEqual(play(actual), play(expected), `partner play facts after unlocking ${chunkId}`);
  }
  assert.ok(accepted > 0, 'the fast path accepted at least one partner evaluation');
});
