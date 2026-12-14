// @test full solo
// Closure-solver scope, phase 2B: personal controls (boss unlocks and level
// gates, source backlogs, area, section and teleport overrides, the Slayer
// lock). Every in-scope input is a differential test (RS3_WASM_SOLVER=1
// against 0) over the full result, the play fast path and the solver counters,
// and each control is checked to change the JS answer; every malformed or
// uncompiled control keeps the exact JS answer. All states are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions } from '../app/dataset-pipeline.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { projectPlayTask } from '../app/play-view.mjs';
import { TRANSPORT_ROUTES } from '../app/data/transport-routes.mjs';
import { stateScopeProblems, PERSONAL_FIELDS, CONTROL_FIELDS } from '../app/tasks/cold-solver/state-bind.mjs';
import { COLD_SOLVER_DEFAULT_VARIANT } from '../app/tasks/cold-solver/pack-publication.mjs';
import { packCacheKey, decodePackEntry, encodePackEntry, validatePackBinary } from '../app/tasks/cold-solver/solver.mjs';

const DEFAULT = COLD_SOLVER_DEFAULT_VARIANT;
const MEMBERS = { 'content.f2p': false };
const AUTOMATIC = { 'access.transport': true, 'travel.automatic': true };
const COMBAT = ['Attack', 'Strength', 'Defence', 'Constitution', 'Ranged', 'Magic', 'Prayer', 'Necromancy'];

// enabled: false (off), true (force mode) or null (cached mode).
const withSolver = (enabled, run) => {
  const before = process.env.RS3_WASM_SOLVER;
  if (enabled === null) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = enabled ? '1' : '0';
  try { return run(); } finally { if (before === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = before; }
};
// Enumerable result fields; elapsed time is the only expected difference.
const comparable = result => JSON.parse(JSON.stringify({ ...result, metrics: { ...result.metrics, elapsedMs: 0 } }));
const counts = (engine, key = DEFAULT) => ({ accepted: 0, proposed: 0, outOfScope: 0, playAccepted: 0, ...engine.coldSolverState().variants[key] });
const observed = (memberId, level, xp = level * 1000) => ({ level, xp, source: 'game-plugin', memberId, fetchedAt: '2026-01-01T00:00:00.000Z' });

// ---- scope checks (no dataset) --------------------------------------------

test('personal controls are bound with strict shapes; malformed or unknown entries fail closed', () => {
  assert.deepEqual(CONTROL_FIELDS.toSorted(), ['areaOverrides', 'bossUnlocks', 'sectionOverrides', 'slayerLock', 'sourceBacklogs', 'teleportOverrides']);
  assert.deepEqual(PERSONAL_FIELDS.toSorted(), ['maxLevels', 'passiveLevels', 'primaryOverrides', 'teleports', 'xpChoices']);
  const base = () => {
    const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
    state.rules = { ...state.rules, ...MEMBERS };
    return state;
  };
  const inScope = {
    'boss unlocks': { bossUnlocks: { 'giant-mole': true, barrows: false } },
    'source backlogs': { sourceBacklogs: { monsters: { Cow: true, Goblin: false }, objects: { Tree: true }, shops: { 'Synthetic Store': true }, npcs: { Hans: true }, spawns: { Egg: true }, items: { Feather: true } } },
    'area overrides': { areaOverrides: { 'Synthetic area': true, 'Kalphite Hive': false } },
    'teleport overrides': { teleportOverrides: { 'synthetic-route': true } },
    'a Slayer lock': { slayerLock: { level: 30 } },
    'a Slayer lock with targets': { slayerLock: { level: 50, monster: 'Bats', boss: 'Kalphite Queen' } },
    'a null Slayer lock': { slayerLock: null },
    'empty controls': { bossUnlocks: {}, sourceBacklogs: {}, sectionOverrides: {}, areaOverrides: {}, teleportOverrides: {} },
  };
  for (const [label, fields] of Object.entries(inScope)) {
    const state = base(); Object.assign(state.members[1], fields);
    assert.deepEqual(stateScopeProblems(state, 'p1', { maxMembers: 5 }), [], label);
  }
  const outOfScope = [
    ['bossUnlocks', [], 'p2.bossUnlocks shape'],
    ['bossUnlocks', { 'synthetic-boss': true }, 'p2.bossUnlocks.synthetic-boss shape'],
    ['bossUnlocks', { 'giant-mole': 'yes' }, 'p2.bossUnlocks.giant-mole shape'],
    ['sourceBacklogs', 'x', 'p2.sourceBacklogs shape'],
    ['sourceBacklogs', { Monsters: { Cow: true } }, 'p2.sourceBacklogs.Monsters shape'],
    ['sourceBacklogs', { monsters: ['Cow'] }, 'p2.sourceBacklogs.monsters shape'],
    ['sourceBacklogs', { monsters: { Cow: 1 } }, 'p2.sourceBacklogs.monsters shape'],
    ['areaOverrides', ['x'], 'p2.areaOverrides shape'],
    ['areaOverrides', { 'Synthetic area': 'true' }, 'p2.areaOverrides.Synthetic area shape'],
    ['teleportOverrides', { 'synthetic-route': null }, 'p2.teleportOverrides.synthetic-route shape'],
    ['sectionOverrides', { '12850-1': false }, 'p2.sectionOverrides.12850-1 false (not compiled)'],
    ['slayerLock', { level: 0 }, 'p2.slayerLock shape'],
    ['slayerLock', { level: 121 }, 'p2.slayerLock shape'],
    ['slayerLock', { level: 30.5 }, 'p2.slayerLock shape'],
    ['slayerLock', { level: '30' }, 'p2.slayerLock shape'],
    ['slayerLock', { level: 30, monster: ' ' }, 'p2.slayerLock shape'],
    ['slayerLock', { level: 30, boss: 7 }, 'p2.slayerLock shape'],
    ['slayerLock', { level: 30, task: 'Bats' }, 'p2.slayerLock shape'],
    ['slayerLock', 30, 'p2.slayerLock shape'],
    // Override and backlog keys follow app/core/state.mjs: non-blank, safe property names, canonical sections.
    ['sectionOverrides', { junk: true }, 'p2.sectionOverrides.junk key'],
    ['sectionOverrides', { '012850-1': true }, 'p2.sectionOverrides.012850-1 key'],
    ['sectionOverrides', { '12850-01': true }, 'p2.sectionOverrides.12850-01 key'],
    ['sectionOverrides', { '99999999999999999-1': true }, 'p2.sectionOverrides.99999999999999999-1 key'],
    ['sectionOverrides', { junk: false }, 'p2.sectionOverrides.junk key'],
    ['areaOverrides', { '': true }, 'p2.areaOverrides. key'],
    ['areaOverrides', { ' ': false }, 'p2.areaOverrides.  key'],
    ['areaOverrides', JSON.parse('{"__proto__": true}'), 'p2.areaOverrides.__proto__ key'],
    ['areaOverrides', { constructor: true }, 'p2.areaOverrides.constructor key'],
    ['teleportOverrides', { '': true }, 'p2.teleportOverrides. key'],
    ['teleportOverrides', { prototype: true }, 'p2.teleportOverrides.prototype key'],
    ['teleportOverrides', { ['r'.repeat(201)]: true }, `p2.teleportOverrides.${'r'.repeat(201)} key`],
    ['teleportOverrides', Object.fromEntries(Array.from({ length: 513 }, (_, k) => [`route-${k}`, true])), 'p2.teleportOverrides size'],
    ['sourceBacklogs', { monsters: { '': true } }, 'p2.sourceBacklogs.monsters shape'],
    ['sourceBacklogs', { items: { ' ': true } }, 'p2.sourceBacklogs.items shape'],
    ['sourceBacklogs', { npcs: { constructor: true } }, 'p2.sourceBacklogs.npcs shape'],
  ];
  for (const [field, value, problem] of outOfScope) {
    const state = base(); state.members[1][field] = value;
    assert(stateScopeProblems(state, 'p1', { maxMembers: 5 }).includes(problem), `${field} ${JSON.stringify(value)}: ${problem}`);
  }
  // A true section override under F2P skips the free-section checks: not compiled.
  const f2p = createGroupState([{ id: 'p1', name: 'P1' }]);
  f2p.members[0].sectionOverrides = { '12850-1': true };
  assert.deepEqual(stateScopeProblems(f2p, 'p1', { maxMembers: 5 }), ['p1.sectionOverrides.12850-1 under F2P (not compiled)']);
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
// Members content, two 20-chunk regions. ERSKINE (the region's only Slayer
// contract, a primary method that releases a Slayer lock) is left out unless asked.
const ERSKINE = '12343';
function duo({ erskine = false, rules = {} } = {}) {
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.rules = { ...state.rules, ...MEMBERS, ...rules };
  state.members[0].unlocked = region('12850', 20);
  state.members[1].unlocked = region('12854', 20).filter(base => erskine || base !== ERSKINE);
  return state;
}
const withMember = (state, index, fields) => { Object.assign(state.members[index], structuredClone(fields)); return state; };

// Everything the play view reads from an engine result (tests/play-fast-path.test.mjs).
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
    bossGates: result.bossGates, partnerConnections: result.partnerConnections,
    ownItems: result.ownItems, ownItemOrigins: result.ownItemOrigins, training: result.training, points: result.points,
    houseStorage: result.houseStorage, effectiveSlayerLock: result.effectiveSlayerLock,
    processing: { ...result.processing, diagnostics: undefined },
    metrics: { availableCount: result.metrics.availableCount, unsupportedCount: result.metrics.unsupportedCount, catalogueCount: result.metrics.catalogueCount },
  };
}

// One in-memory pack cache for the force-mode engine of this file.
const packEntries = new Map();
const packCache = { namespace: '4'.repeat(64), get: key => packEntries.get(key), put: (key, bytes) => { packEntries.set(key, bytes); return true; } };
let engines;
const nativeEngines = () => engines ??= {
  js: createTaskEngine(native.definitions, { dataset: selectedDataset }),
  wasm: createTaskEngine(native.definitions, { dataset: selectedDataset, coldSolverCache: packCache }),
};
const jsResult = (state, memberId = 'p1') => withSolver(false, () => nativeEngines().js.evaluate(state, memberId, { reuseEligibility: false }));

// In scope: the solver's proposal is accepted, and the full result and the
// play fast path equal JS discovery. Returns the JS result.
function differential(label, state, { memberId = 'p1' } = {}) {
  const { js, wasm } = nativeEngines();
  const options = { reuseEligibility: false };
  assert.deepEqual(stateScopeProblems(state, memberId, { maxMembers: 5 }), [], label);
  const before = counts(wasm);
  const expected = withSolver(false, () => js.evaluate(state, memberId, options));
  const actual = withSolver(true, () => wasm.evaluate(state, memberId, options));
  const after = counts(wasm);
  assert.equal(after.status, 'ready', `${label}: ${after.status}`);
  assert.equal(after.accepted, before.accepted + 1, `${label}: proposal accepted`);
  assert.equal(after.outOfScope, before.outOfScope, `${label}: in scope`);
  assert.deepEqual(comparable(actual), comparable(expected), label);
  assert.deepEqual([actual.metrics.coldSolver.noxpDup, actual.metrics.coldSolver.obligationMismatches], [0, 0], label);
  const fast = withSolver(true, () => wasm.evaluate(state, memberId, { ...options, playFastPath: true }));
  assert.equal(counts(wasm).playAccepted, after.playAccepted + 1, `${label}: play fast path (${counts(wasm).playDeclineReason})`);
  assert.equal(fast.metrics.playOnly, true, label);
  const actualFacts = playFacts(fast), expectedFacts = playFacts(expected);
  assert.equal(actualFacts.rows.length, expectedFacts.rows.length, label);
  for (let i = 0; i < expectedFacts.rows.length; i++) assert.deepEqual(actualFacts.rows[i], expectedFacts.rows[i], `${label} play row ${i} (${expectedFacts.rows[i].id})`);
  for (const key of Object.keys(expectedFacts)) if (key !== 'rows') assert.deepEqual(actualFacts[key], expectedFacts[key], `${label} play ${key}`);
  return expected;
}
// Out of scope: no proposal, and both paths return the exact JS answer.
// problem: the raw-state scope problem, or null for one only the pack's binder sees.
function fallback(label, state, problem, { memberId = 'p1' } = {}) {
  const { js, wasm } = nativeEngines();
  const problems = stateScopeProblems(state, memberId, { maxMembers: 5 });
  if (problem === null) assert.deepEqual(problems, [], label);
  else assert(problems.includes(problem), `${label}: ${JSON.stringify(problems)}`);
  const options = { reuseEligibility: false };
  const before = counts(wasm);
  const expected = withSolver(false, () => js.evaluate(state, memberId, options));
  const actual = withSolver(true, () => wasm.evaluate(state, memberId, options));
  const after = counts(wasm);
  assert.deepEqual([after.proposed, after.outOfScope], [before.proposed, before.outOfScope + 1], `${label}: no proposal`);
  assert.equal(actual.metrics.coldSolver, undefined, label);
  assert.deepEqual(comparable(actual), comparable(expected), label);
  const fast = withSolver(true, () => wasm.evaluate(state, memberId, { ...options, playFastPath: true }));
  assert.equal(fast.metrics.playOnly, undefined, `${label}: no play fast path`);
  assert.deepEqual(comparable(fast), comparable(expected), `${label}: play request`);
}
const available = result => result.tasks.filter(row => row.status === 'available').map(row => row.id).sort();
const changes = (label, result, baseline) => assert.notDeepEqual(available(result), available(baseline), `${label} changes the available tasks`);

// The plain members duo, evaluated once by JS for the tests below.
let plain;
const plainBaseline = () => plain ??= jsResult(duo());

test('boss unlocks and level gates bind for the focus and each automatic baseline with exact parity', { skip }, () => {
  const baseline = plainBaseline();
  // Manual unlocks: the Kalphite Hive is reachable, so its queen joins the monsters.
  const manual = differential('manual boss unlocks', withMember(duo(), 0, { bossUnlocks: { 'kalphite-queen': true, 'giant-mole': true, barrows: false } }));
  assert.equal(manual.bossGates.find(gate => gate.id === 'kalphite-queen').openedBy, 'manual');
  assert(manual.access.monsters.includes('Kalphite Queen') && !baseline.access.monsters.includes('Kalphite Queen'), 'a manual unlock opens the queen');
  changes('a manual boss unlock', manual, baseline);
  // Level gates: the focus's observed levels open them.
  const strong = { skillProgress: Object.fromEntries([...COMBAT, 'Slayer', 'Agility'].map(skill => [skill, observed('p1', 99, 13034431)])) };
  const levels = differential('boss level gates', withMember(duo(), 0, strong));
  const qbd = gate => gate.id === 'queen-black-dragon';
  assert.equal(levels.bossGates.find(qbd).openedBy, 'levels', 'observed levels open a gate');
  // The December Splitbark wand meets the tier-60 magic requirement.
  // Corporeal Beast still needs melee, so it isolates membership filtering.
  const f2p = differential('F2P boss level gates', withMember(duo({ rules: { 'content.f2p': true } }), 0, strong));
  const f2pQbd = f2p.bossGates.find(qbd);
  assert.equal(f2pQbd.openedBy, 'levels');
  assert.equal(f2pQbd.gear.style, 'magic');
  assert(f2pQbd.gear.items.includes('Splitbark wand'));
  const corp = gate => gate.id === 'corporeal-beast';
  assert.equal(levels.bossGates.find(corp).openedBy, 'levels');
  const f2pCorp = f2p.bossGates.find(corp);
  assert(!f2pCorp.open && f2pCorp.checks.every(check => check.met) && f2pCorp.gear.met === false, 'F2P gear keeps the melee gate closed');
  // The partner's levels open the partner's own gates in its automatic baseline.
  const partner = withMember(duo({ rules: AUTOMATIC }), 1, { ...strong, skillProgress: Object.fromEntries(Object.entries(strong.skillProgress).map(([skill, o]) => [skill, { ...o, memberId: 'p2' }])) });
  differential('partner boss levels with automatic transport', partner);
  // A partner's manual unlock feeds the automatic-transport route facts of its
  // baseline (that baseline's item sources): with the partner holding the
  // Kalphite Hive, the queen's drops join those facts. (No native route item
  // is a boss-only drop, so no route flips; the facts' inputs do.)
  const hive = unlock => withMember(withMember(duo({ rules: AUTOMATIC }), 0, { unlocked: region('12854', 20).filter(base => base !== ERSKINE) }), 1,
    { unlocked: region('12850', 20), ...unlock && { bossUnlocks: { 'kalphite-queen': true } } });
  const baselineItems = state => jsResult({ ...state, rules: { ...state.rules, 'travel.automatic': false, 'access.transport': false } }, 'p2').items.map(item => item.name).sort();
  assert.notDeepEqual(baselineItems(hive(true)), baselineItems(hive(false)), 'the partner gate changes its baseline item facts');
  differential('a partner boss unlock in the automatic baseline', hive(true));
});

test('source backlogs and area, section and teleport overrides bind with exact parity', { skip }, () => {
  const baseline = plainBaseline();
  const backlogs = { monsters: { Cow: true, Chicken: true, Goblin: false }, objects: { Tree: true, 'Dairy cow': true }, shops: { 'Al Kharid General Store': true },
    npcs: { Hans: true }, spawns: { Egg: true }, items: { Feather: true, Bones: true, 'Raw beef': true } };
  const backlogged = differential('source backlogs', withMember(duo(), 0, { sourceBacklogs: backlogs }));
  assert.equal(backlogged.access.backloggedSources.monsters?.Cow, true, 'the backlogs are reported');
  assert(!backlogged.access.monsters.includes('Cow') && baseline.access.monsters.includes('Cow'), 'a backlogged monster is not a source');
  changes('source backlogs', backlogged, baseline);
  // Area overrides: a false one blocks a reachable area (and its UnlocksArea
  // task), a true one claims an area outside the regions, for either member.
  // The partner's backlogs never reach the focus.
  const areas = differential('area overrides and partner backlogs', withMember(withMember(duo(), 0, { areaOverrides: { 'Kalphite Hive': false, 'Lumbridge Swamp Caves': false, Zanaris: true } }), 1,
    { areaOverrides: { 'Puro-Puro': false, 'Water Rune Temple': true }, sourceBacklogs: backlogs }));
  assert(areas.access.blockedAreas.includes('Kalphite Hive'), 'a false override blocks the area');
  changes('area overrides', areas, baseline);
  // Section overrides of either member: true keys of sections the pack
  // compiles, and an inert key naming no section (JS only adds a
  // missing-location diagnostic). A teleport override applies to catalogue
  // routes only: any other key is inert.
  const { world } = native;
  const sections = base => [...(world.sectionTopology.get(base)?.keys() ?? [])].filter(section => section !== '0').map(section => `${base}-${section}`);
  const outside = ['12342', '12598', '12594', '13106'].flatMap(sections);
  assert(outside.length > 0, 'the fixture has extra sections');
  const claimed = Object.fromEntries(outside.slice(0, 4).map(id => [id, true]));
  const sectioned = differential('section overrides and a non-catalogue teleport override', withMember(withMember(duo({ rules: { 'access.transport': true } }), 0,
    { sectionOverrides: { ...claimed, '12850-97': true }, teleportOverrides: { 'synthetic-route': true } }), 1, { sectionOverrides: claimed }));
  assert(sectioned.access.diagnostics.some(diagnostic => JSON.stringify(diagnostic).includes('12850-97')), 'the inert key only adds a diagnostic');
});

test('a Slayer lock caps Slayer until a reachable target or primary method releases it, with exact parity', { skip }, () => {
  // Held: no target and no Slayer primary method in reach. With Multi Step
  // Processing and Secondary Primary on, the assignments (ordinary and Multi
  // Step producers) stop paying Slayer points, so every Slayer-points consumer
  // waits on the lock. (In the native data every other points producer is a
  // Slayer primary method, which releases the lock instead.)
  const rules = { 'Multi Step Processing': true, 'Secondary Primary': true };
  const open = jsResult(duo({ rules }));
  assert(open.items.find(item => item.name === 'Slayer points')?.sources.some(source => source.kind === 'task'), 'unlocked, the assignments pay Slayer points');
  const held = differential('a held Slayer lock with Multi Step Slayer points', withMember(duo({ rules }), 0, { slayerLock: { level: 10 } }));
  assert.deepEqual([held.effectiveSlayerLock, held.slayerLockRelease, held.training.Slayer.cap, held.training.Slayer.level], [{ level: 10 }, null, 10, 10]);
  assert.equal(held.items.some(item => item.name === 'Slayer points'), false, 'a held lock pays no Slayer points');
  assert(held.tasks.some(row => row.blockers?.some(blocker => blocker.kind === 'slayer-lock')), 'Slayer-points consumers wait on the lock');
  changes('a held Slayer lock', held, open);
  // Observed Slayer above the lock stays capped; completed Slayer tasks raise
  // the release level. A partner's lock never reaches the focus.
  differential('a held lock below the observed level, and a partner lock', withMember(withMember(duo(), 0, { slayerLock: { level: 5 }, skillProgress: { Slayer: observed('p1', 40, 40000) } }), 1,
    { slayerLock: { level: 10 } }));
  // Target release: a reachable monster of the assignment at or below the lock level.
  const target = differential('a target release', withMember(duo(), 0, { slayerLock: { level: 10, monster: 'Bats' } }));
  assert.equal(target.slayerLockRelease?.kind, 'target');
  assert.deepEqual([target.effectiveSlayerLock, target.training.Slayer.cap], [null, 120]);
  // A monster target above the lock level and a boss target behind a closed gate keep the lock.
  const kept = differential('targets that keep the lock', withMember(duo(), 0, { slayerLock: { level: 5, monster: 'Cave crawlers', boss: 'Kalphite Queen' } }));
  assert.equal(kept.slayerLockRelease, null);
  const boss = differential('an open boss target', withMember(duo(), 0, { slayerLock: { level: 10, boss: 'Kalphite Queen' }, bossUnlocks: { 'kalphite-queen': true } }));
  assert.equal(boss.slayerLockRelease?.kind, 'target');
  // Primary-method release: Erskine's contracts are a Slayer primary method.
  const primary = differential('a primary-method release', withMember(duo({ erskine: true }), 0, { slayerLock: { level: 5 } }));
  assert.equal(primary.slayerLockRelease?.kind, 'primary-method');
  // p2's lock binds for p2; p1's lock binds in p1's automatic baseline.
  const p2 = differential('a locked p2 with automatic transport', withMember(withMember(duo({ rules: AUTOMATIC }), 1, { slayerLock: { level: 10, monster: 'Birds' }, bossUnlocks: { 'kalphite-queen': true } }), 0,
    { slayerLock: { level: 20 } }), { memberId: 'p2' });
  assert.equal(p2.slayerLockRelease?.kind, 'target');
});

test('uncompiled controls keep the exact JS answer', { skip }, () => {
  fallback('a false section override', withMember(duo(), 0, { sectionOverrides: { [`${region('12850', 1)[0]}-1`]: false } }), `p1.sectionOverrides.${region('12850', 1)[0]}-1 false (not compiled)`);
  const route = TRANSPORT_ROUTES.routes[0].id;
  // The pack's binder checks override keys against the catalogue and the compiled sections.
  fallback('a catalogue teleport override', withMember(duo({ rules: { 'access.transport': true } }), 0, { teleportOverrides: { [route]: true } }), null);
  // Raw-state shape problems (the first test lists them) never reach the solver.
  fallback('an unknown boss gate', withMember(duo(), 0, { bossUnlocks: { 'synthetic-boss': true } }), 'p1.bossUnlocks.synthetic-boss shape');
});

test('a cached pack whose control bindings differ from its binary is a cache miss', { skip }, () => {
  const { wasm } = nativeEngines();
  const key = packCacheKey(packCache.namespace, DEFAULT);
  if (!packEntries.has(key)) withSolver(true, () => wasm.publishColdSolverPack());
  const entry = decodePackEntry(key, packEntries.get(key));
  assert(entry && validatePackBinary(entry, entry.taskIds.length), 'the published entry validates');
  const at = entry.bindNames.controls.findIndex(([kind, sourceKind]) => kind === 'source-open' && sourceKind === 'items');
  assert(at >= 0, 'the pack binds an item backlog');
  // A different (well-formed) control at the same literal: decodes, but no longer matches the binary.
  const withControl = descriptor => { const controls = structuredClone(entry.bindNames.controls); controls[at] = descriptor; return encodePackEntry(key, { ...entry, bindNames: { ...entry.bindNames, controls } }); };
  const tampered = withControl(['source-open', 'items', 'Synthetic flour']);
  const decoded = decodePackEntry(key, tampered);
  assert(decoded, 'the tampered entry decodes');
  assert.equal(validatePackBinary(decoded, decoded.taskIds.length), false, 'a mutated control binding is rejected');
  // Malformed descriptors fail to decode.
  for (const descriptor of [['source-open', 'Items', 'Pot of flour'], ['source-open', 'items'], ['area-ok', 9, 'Kalphite Hive'], ['boss-levels', 'synthetic-boss'], ['slayer-within', '010'], ['synthetic']]) {
    assert.equal(decodePackEntry(key, withControl(descriptor)), undefined, JSON.stringify(descriptor));
  }
  // Cached mode: a fresh engine reading the tampered entry reports the pack missing.
  const reader = bytes => createTaskEngine(native.definitions, { dataset: selectedDataset,
    coldSolverCache: { namespace: packCache.namespace, get: k => k === key ? bytes : undefined, put: () => true } });
  assert.equal(withSolver(null, () => reader(packEntries.get(key)).coldSolverPackMissing(DEFAULT)), false, 'the published entry is a cache hit');
  assert.equal(withSolver(null, () => reader(tampered).coldSolverPackMissing(DEFAULT)), true, 'the tampered entry is a cache miss');
});
