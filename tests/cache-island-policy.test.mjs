import { selectedDataset } from '../app/dataset-runtime.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { buildWorld } from '../app/data/world.mjs';
import { cacheEntryPolicies, cacheEntryKinds } from '../app/data/cache-entry-policy.mjs';
import { createRuleRegistry, evaluateRollPool, reachableSections, partnerConnections } from '../app/core/rules.mjs';
import { createGroupState, applyCommand } from '../app/core/state.mjs';
import { CHOOSE_START, startChunkCandidates } from '../app/core/setup-guide.mjs';
import { projectDisplayWorld, hydrateDisplayWorld } from '../app/display-world.mjs';
import { surfaceReachability, componentLocations } from '../app/core/cache-surface.mjs';
import { prepareServerDefinitions } from '../app/dataset-pipeline.mjs';
import { evaluatePartnerConnections } from '../app/core/territory.mjs';
import surfaceCorrections from '../app/data/cache-surface-corrections.2026-10-08.v1.json' with { type: 'json' };

const definitions = JSON.parse(await readFile(new URL('../rs3-chunkpicker-chunkinfo-export.json', import.meta.url)));
const world = buildWorld(definitions, { dataset: selectedDataset });
const stateFor = (selected = []) => createGroupState([{ id: 'player1', name: 'Player 1', selected }]);

test('every cache-world walkable surface region has a witnessed external edge or a typed entry', () => {
  for (const base of world.surface) {
    const policy = world.cacheWalking.eligibility.get(base);
    assert.equal(world.walkable.has(base), policy.eligible, base);
    assert.equal(policy.eligible, policy.walking.length > 0 || policy.entries.length > 0, base);
    for (const witness of policy.walking) {
      assert.ok(witness.portals > 0);
      assert.ok(witness.witness.every(Number.isFinite));
      assert.ok(world.cacheWalking.components.has(witness.component));
      assert.ok(world.cacheWalking.components.has(witness.neighbor));
      assert.ok(world.neighbors.get(base).includes(witness.neighbor.split('-')[0]));
    }
    for (const entry of policy.entries) {
      assert.ok(cacheEntryKinds.has(entry.kind));
      assert.ok(entry.evidence);
    }
    if (!policy.eligible) {
      assert.equal(world.f2p.has(base), false, base);
      assert.equal(world.componentMembership.has(base), false, base);
    }
  }
});

test('isolated floors and ship decks do not qualify, and missing coverage stays explicit', () => {
  for (const base of ['10301', '10540', '7727', '8244', '15430']) {
    assert.equal(world.walkable.has(base), false, base);
    assert.ok(world.cacheWalking.blockedRegions.has(base));
  }
  assert.equal(world.cacheWalking.eligibility.get('10301').reason, 'isolated-components-without-entry');
  assert.ok(world.cacheWalking.components.get('10301-1000001').tiles > 0, 'geometry remains available for diagnostics');
  assert.equal(world.cacheWalking.eligibility.get('10540').reason, 'empty-plane-0-without-entry');
  assert.equal(world.cacheWalking.eligibility.get('8244').reason, 'unknown-surface-coverage-without-entry');
  assert.ok(world.cacheWalking.topology.get('8244').get('0').length, 'retained resource compatibility is separate from roll qualification');
  assert.ok(world.walkable.has('12080'), 'two tiles with witnessed edges qualify without an area threshold');
});

test('documented boats, portals, quest routes and lodestones preserve real isolated destinations without inventing walking', () => {
  for (const entry of cacheEntryPolicies) {
    const base = entry.location.split('-')[0], policy = world.cacheWalking.eligibility.get(base);
    assert.equal(world.walkable.has(base), true, `${base}: ${entry.detail}`);
    assert.ok(policy.entries.includes(entry));
    assert.equal(policy.walking.length, 0, base);
    assert.ok([...world.cacheWalking.topology.get(base).values()].every(edges => !edges.length), base);
    assert.match(entry.evidence, /^https:\/\/runescape\.wiki\/w\/.+\?oldid=\d+$/);
  }
  assert.ok(world.cacheWalking.entryEvidence.get('9770').some(entry => entry.kind === 'lodestone'));
});

test('owned no-entry regions cannot seed walking, adjacent rolls or partner routes through retained topology', () => {
  const state = createGroupState([{ id: 'player1', name: 'Player 1', unlocked: ['8244'] }, { id: 'partner', name: 'Partner', unlocked: ['8500'] }]);
  state.rules = { 'content.f2p': false, 'roll.neighborMode': 'accessible', 'roll.teleports': false };
  state.members[0].sectionOverrides = { '8244-0': true };
  const before = structuredClone(state);
  assert.ok(world.cacheWalking.topology.get('8244').get('0').length, 'legacy resource topology remains available');
  assert.deepEqual([...surfaceReachability(world, new Set(['8244']), { '8244-0': true }, { seeds: ['8244-0'] })], []);
  assert.deepEqual(reachableSections(world, state, 'player1'), []);
  assert.deepEqual(evaluateRollPool(world, state, 'player1').eligible, []);
  const connections = partnerConnections(world, state, 'player1');
  assert.equal(connections.byChunk['8500'].connected, false);
  assert.equal(connections.byChunk['8500'].out, null);
  assert.deepEqual(state, before, 'ownership and explicit overrides survive exclusion');
});

test('externally supplied retained sections cannot restore a no-entry walking origin', () => {
  const state = createGroupState([{ id: 'player1', name: 'Player 1', unlocked: ['8244'] }, { id: 'partner', name: 'Partner', unlocked: ['8500'] }]);
  state.rules = { 'content.f2p': false };
  const connections = evaluatePartnerConnections(world, state, 'player1', {
    sectionsByMember: { player1: ['8244-0'], partner: ['8500-0'] },
    walkingRoutes: [['8244-0', '8500-0']],
  });
  assert.equal(connections.byChunk['8500'].connected, false);
  assert.equal(connections.byChunk['8500'].out, null);
  assert.deepEqual(connections.reachable, []);
});

test('selected candidates, arbitrary teleport declarations and custom candidate hooks cannot roll no-entry regions', () => {
  const blocked = [...world.cacheWalking.blockedRegions];
  const registry = createRuleRegistry([{ id: 'test.candidates', label: 'Candidates', type: 'boolean', default: true,
    candidates: () => blocked.map(id => ({ id, detail: 'Custom candidate inclusion.' })) }]);
  for (const mode of ['manual', 'frontier', 'accessible']) {
    const state = stateFor(blocked);
    state.rules = { 'roll.neighborMode': mode, 'roll.walkable': false, 'content.f2p': false };
    state.members[0].teleports = [{ id: 'unverified', label: 'Declared island teleport', destination: '10301', available: true, consumable: false }];
    const before = structuredClone(state), pool = evaluateRollPool(world, state, 'player1', registry);
    assert.equal(pool.eligible.length, 0, mode);
    assert.equal(pool.excluded.length, blocked.length, mode);
    assert.ok(pool.excluded.every(entry => entry.reasons.some(reason => reason.ruleId === 'world.entry')));
    assert.deepEqual(state, before, 'saved selections and teleport declarations are preserved');
  }
});

test('rolling only no-entry selections fails before a random draw and leaves saved pending choices untouched', () => {
  const state = stateFor(['10301', '10540']);
  state.rules = { 'content.f2p': false, 'roll.walkable': false, 'roll.neighborMode': 'manual' };
  const before = structuredClone(state);
  assert.throws(() => applyCommand(state, { type: 'roll', memberId: 'player1', count: 1 }, {
    world, random: () => { assert.fail('No random draw for an empty pool'); },
  }), /Roll count must be an integer from 0 through 0/);
  assert.deepEqual(state, before);
  state.members[0].pendingRoll = ['10301'];
  const withPending = structuredClone(state);
  evaluateRollPool(world, state, 'player1');
  assert.deepEqual(state, withPending);
});

test('automatic manual-neighbor selection excludes no-entry regions even with generated walkability filtering disabled', () => {
  const state = stateFor(['12592']);
  state.rules = { 'roll.neighborMode': 'manual', 'roll.walkable': false, 'content.f2p': false };
  // Exercise the guard directly: both candidates are geometrically supplied,
  // but only the independently witnessed destination can be auto-selected.
  const fixtureWorld = { ...world, neighbors: new Map([['12592', ['10301', '12848']]]) };
  const changed = applyCommand(state, { type: 'roll', memberId: 'player1', count: 1 }, {
    world: fixtureWorld, random: () => 0, now: () => '2026-10-08T00:00:00.000Z',
  });
  assert.deepEqual(changed.members[0].unlocked, ['12592']);
  assert.deepEqual(changed.members[0].selected, ['12848']);
  assert.deepEqual(state.members[0].selected, ['12592']);
});

test('restored invalid pending offers cannot be accepted, randomly chosen or unlocked together', () => {
  const state = stateFor();
  state.members[0].pendingRoll = ['10301', '12848'];
  const before = structuredClone(state);
  for (const command of [
    { type: 'unlock-selection', memberId: 'player1', chunkId: '10301' },
    { type: 'pick-for-me', memberId: 'player1' },
    { type: 'unlock-both', memberId: 'player1' },
  ]) {
    assert.throws(() => applyCommand(state, command, { world,
      random: () => { assert.fail('No random draw for invalid pending offers'); },
      now: () => { assert.fail('No history event for rejected pending offer'); },
    }), /no witnessed walking boundary or known typed entry/);
    assert.deepEqual(state, before);
  }
  const accepted = applyCommand(state, { type: 'unlock-selection', memberId: 'player1', chunkId: '12848' }, {
    world, now: () => '2026-10-08T00:00:00.000Z',
  });
  assert.deepEqual(accepted.members[0].unlocked, ['12848']);
  assert.deepEqual(accepted.members[0].selected, ['10301'], 'invalid alternative remains saved, but cannot roll');
});

test('random-start excludes no-entry regions even when a caller supplies the old broad walkability set', () => {
  const state = stateFor();
  state.rules = { 'content.f2p': false, 'roll.walkable': false };
  const staleWorld = { ...world, walkable: new Set([...world.cacheWalking.blockedRegions, '12848']) };
  assert.throws(() => applyCommand(state, { type: 'random-start', memberId: 'player1', count: 2 }, {
    world: staleWorld, random: () => { assert.fail('Only one entry-qualified destination remains'); },
  }), /Roll count must be an integer from 0 through 1/);
  const changed = applyCommand(state, { type: 'random-start', memberId: 'player1', count: 1 }, {
    world: staleWorld, now: () => '2026-10-08T00:00:00.000Z',
    random: () => 0,
  });
  assert.deepEqual(changed.members[0].unlocked, ['12848']);
  assert.deepEqual(state.members[0].pendingRoll, []);
});

const reviewedOcean = ['10302', '10303', '10815', '12334', '12335', '14617', '14873', '17431'];
test('audited phantom floors and isolated ocean components cannot create cache components or walking edges', () => {
  // Eight excluded regions account for nine components (two in 17431).
  assert.equal(world.cacheWalking.components.size, 6735);
  const retainedBases = new Set([...world.cacheWalking.components.values()].map(component => component.base));
  for (const base of reviewedOcean) assert.ok(!retainedBases.has(base), base);
  assert.ok(retainedBases.has('14902'), 'the ship still has a usable deck');
  for (const base of surfaceCorrections.invalidRegionIds) {
    assert.ok(world.surface.has(base), 'the known region record survives for saved IDs');
    assert.equal(world.walkable.has(base), false);
    assert.equal(world.cacheWalking.fallback.has(base), false, 'positive invalid floor does not recover retained walking');
    assert.equal(world.cacheWalking.eligibility.get(base).reason, 'phantom-floor-without-surface');
    assert.ok([...world.cacheWalking.components.values()].every(component => component.base !== base));
  }
  for (const raw of surfaceCorrections.nonWalkingComponentIds) {
    const [base, label] = raw.split(':'), id = `${base}-${1000000 + Number(label)}`;
    assert.equal(world.cacheWalking.components.has(id), false);
    assert.ok([...world.cacheWalking.topology.values()].every(parts => [...parts.values()].every(edges => !edges.includes(id))));
    assert.ok([...world.cacheWalking.legacyToComponents.values()].every(ids => !ids.includes(id)));
  }
  assert.equal(world.walkable.has('16433'), false);
  assert.equal(world.f2p.has('16689'), true, 'other valid components retain their free terrain');
  assert.equal(world.walkable.has('19254'), true, 'the six-tile connected western fragment remains walking terrain');
  assert.ok(world.cacheWalking.eligibility.get('19254').walking.some(edge => edge.portals === 6));
});

test('exact copied-cache labels and two evidenced blocked-floor records display without inventing resources or walkability', () => {
  for (const label of surfaceCorrections.regionLabels) {
    assert.equal(world.chunks.get(label.region).name, label.name);
    assert.equal(label.name.includes('<br>'), false);
    const computed = String(Math.floor(label.display.x / 64) * 256 + Math.floor(label.display.y / 64));
    assert.equal(computed, label.region, 'use transformed displayed coordinates rather than guessed raw location');
  }
  assert.equal(world.chunks.get('18229').name, 'Exalted Quarry');
  assert.equal(world.chunks.get('18486').name, 'Divine Fall');
  for (const base of ['18488', '18999']) {
    assert.ok(world.surface.has(base));
    assert.equal(world.chunks.get(base).terrainOnly, true);
    assert.equal(world.walkable.has(base), false);
    assert.equal(world.f2p.has(base), false);
    assert.equal(world.componentMembership.has(base), false);
    assert.equal(Object.hasOwn(definitions.chunks, base), false, 'no authored contents are added');
  }
});


// Use the same prepared public definitions as production for the broader random
// corpus, rather than substituting a bank pool or a hand-picked candidate world.
const startWorld = buildWorld(prepareServerDefinitions(definitions, selectedDataset, { reviewedOverlays: true }), { dataset: selectedDataset });
const startState = (f2p = false) => {
  const state = stateFor(); state.rules = { 'content.f2p': f2p }; return state;
};
const originalStartCandidates = f2p => [...startWorld.surface].filter(id => startWorld.chunks.has(id)
  && startWorld.walkable.has(id) && !startWorld.cacheWalking.blockedRegions.has(id)
  && (!f2p || startWorld.f2p.has(id))).sort();
const certifiedStarts = ['9515', '9771'];
const currentStartCandidates = originalStartCandidates(false).filter(id => id !== '13353');
const startOptions = id => ({ world: startWorld, now: () => '2026-11-01T00:00:00.000Z',
  random: () => (currentStartCandidates.indexOf(id) + 0.5) / currentStartCandidates.length });

function randomOffer(id) {
  let calls = 0;
  const options = startOptions(id);
  return applyCommand(startState(), { type: 'random-start', memberId: 'player1', count: 2 },
    { ...options, random: () => calls++ ? 0 : options.random() });
}

test('members random-start enumerates every exposed outcome outside the reviewed bank subset', () => {
  const broad = originalStartCandidates(false), outcomes = new Set();
  assert.equal(broad.length, 638);
  // A grid finer than either pool exercises every real RNG interval. Do not
  // replace production admission with the expected candidate list.
  for (let i = 0; i < broad.length; i++) {
    const changed = applyCommand(startState(), { type: 'random-start', memberId: 'player1', count: 1 },
      { world: startWorld, random: () => (i + 0.5) / broad.length });
    outcomes.add(changed.members[0].unlocked[0]);
  }
  assert.deepEqual([...outcomes].sort(), currentStartCandidates);
  assert.equal(outcomes.size, 637);
  for (const id of reviewedOcean) assert.ok(!outcomes.has(id), id);
  assert.ok(outcomes.has('14902'), 'the ship retains its typed entry');
  const missing = [...outcomes].filter(id => startWorld.sectionTopology.get(id)?.has('0')
    && !startWorld.cacheWalking.legacyToComponents.has(`${id}-0`));
  assert.deepEqual(missing, certifiedStarts);
  for (const id of missing) {
    const started = applyCommand(startState(), { type: 'random-start', memberId: 'player1', count: 1 }, startOptions(id));
    assert.ok(reachableSections(startWorld, started, 'player1').length > 0);
    assert.ok(evaluateRollPool(startWorld, started, 'player1').eligible.length > 0);
  }
});

for (const id of certifiedStarts) test(`reviewed start-only entry ${id} supports direct and choice starts with an ordinary next roll`, () => {
  const original = startState(), before = structuredClone(original), options = startOptions(id);
  const direct = applyCommand(original, { type: 'random-start', memberId: 'player1', count: 1 }, options);
  const offered = randomOffer(id);
  assert.ok(offered.members[0].pendingRoll.includes(id));
  assert.equal(offered.members[0].sectionOverrides, undefined, 'Offering choices grants no entry');
  const chosen = applyCommand(offered, { type: 'unlock-selection', memberId: 'player1', chunkId: id }, options);
  const picked = applyCommand(offered, { type: 'pick-for-me', memberId: 'player1' }, { ...options, random: () => 0 });
  const both = applyCommand(offered, { type: 'unlock-both', memberId: 'player1' }, options);
  for (const started of [direct, chosen, picked, both]) {
    assert.ok(started.members[0].unlocked.includes(id));
    assert.equal(started.members[0].sectionOverrides[`${id}-1000001`], true);
    assert.ok(reachableSections(startWorld, started, 'player1').includes(`${id}-1000001`));
    assert.ok(evaluateRollPool(startWorld, started, 'player1').eligible.length > 0);
    assert.doesNotThrow(() => applyCommand(started, { type: 'roll', memberId: 'player1', count: 1 }, { ...options, random: () => 0 }));
  }
  assert.equal(evaluateRollPool(startWorld, direct, 'player1').eligible.length, 2);
  assert.deepEqual(applyCommand(direct, { type: 'undo' }, options).members, before.members);
  assert.deepEqual(original, before);
});

test('start certificates require exact boundary signatures and independent reciprocal accepted endpoints', () => {
  for (const [id, anchor] of [['9515', '9516'], ['9771', '9772']]) {
    const entry = `${id}-1000001`, outgoing = startWorld.cacheWalking.outgoing.get(entry);
    const signature = startWorld.sectionTopology.get(id).get('0').map(value => value.split('-')[0]).sort();
    assert.deepEqual([...new Set(outgoing.map(value => value.split('-')[0]))].sort(), signature);
    assert.deepEqual(startWorld.cacheWalking.legacyToComponents.get(`${anchor}-0`), [`${anchor}-1000001`]);
    assert.ok(outgoing.includes(`${anchor}-1000001`));
    assert.ok(startWorld.cacheWalking.outgoing.get(`${anchor}-1000001`).includes(entry));
    assert.ok(startWorld.sectionTopology.get(anchor).get('0').includes(id));
  }
  assert.deepEqual(startWorld.sectionTopology.get('13353').get('0'), ['13354-1']);
  assert.deepEqual(componentLocations(startWorld, '13354-1'), ['13354-1000003']);
  assert.deepEqual(startWorld.cacheWalking.outgoing.get('13353-1000001'), ['13354-1000001']);
});

test('unresolved saved random offers fail atomically before draws, while ordinary offers retain their rules', () => {
  // Model an offer saved before the missing-policy admission guard. Generate
  // its complete history/undo record through the real command, then restore it
  // against the current world with the absent policy row.
  const permissive = { ...startWorld, cacheWalking: { ...startWorld.cacheWalking,
    legacyToComponents: new Map([...startWorld.cacheWalking.legacyToComponents, ['13353-0', []]]) } };
  let calls = 0;
  const broad = originalStartCandidates(false);
  const offered = applyCommand(startState(), { type: 'random-start', memberId: 'player1', count: 2 }, {
    world: permissive, random: () => calls++ ? 0 : (broad.indexOf('13353') + 0.5) / broad.length,
  });
  assert.ok(offered.members[0].pendingRoll.includes('13353'));
  const before = structuredClone(offered);
  const quiet = { world: startWorld, random: () => assert.fail('No draw for an uncertified offer'),
    now: () => assert.fail('No event for an uncertified offer') };
  for (const command of [
    { type: 'unlock-selection', memberId: 'player1', chunkId: '13353' },
    { type: 'pick-for-me', memberId: 'player1' },
    { type: 'unlock-both', memberId: 'player1' },
  ]) {
    assert.throws(() => applyCommand(offered, command, quiet), /no certified random-start entry/);
    assert.deepEqual(offered, before);
  }
  const ordinary = startState(); ordinary.members[0].pendingRoll = ['13353', '9515'];
  const chosen = applyCommand(ordinary, { type: 'unlock-selection', memberId: 'player1', chunkId: '13353' }, { world: startWorld });
  assert.deepEqual(chosen.members[0].unlocked, ['13353']);
  assert.equal(chosen.members[0].sectionOverrides, undefined);
});

test('members certificates cannot bypass membership masks, saved blocks or absent components', () => {
  for (const id of certifiedStarts) {
    const limited = { ...startWorld, surface: new Set([id]), f2p: new Set([id]) };
    for (const state of [startState(true), ...[`${id}-0`, `${id}-1000001`].map(block => {
      const state = startState(); state.members[0].sectionOverrides = { [block]: false }; return state;
    })]) {
      const before = structuredClone(state);
      assert.throws(() => applyCommand(state, { type: 'random-start', memberId: 'player1', count: 1 },
        { world: limited, random: () => assert.fail('Blocked entry must be filtered before a draw') }), /Roll count/);
      assert.deepEqual(state, before);
    }
    const missing = { ...limited, cacheWalking: { ...limited.cacheWalking, components: new Map(limited.cacheWalking.components) } };
    missing.cacheWalking.components.delete(`${id}-1000001`);
    assert.throws(() => applyCommand(startState(), { type: 'random-start', memberId: 'player1' },
      { world: missing, random: () => assert.fail('Missing certificate component') }), /Roll count/);
    const offer = randomOffer(id); offer.members[0].sectionOverrides = { [`${id}-0`]: false };
    assert.throws(() => applyCommand(offer, { type: 'unlock-selection', memberId: 'player1', chunkId: id },
      { world: startWorld }), /no certified random-start entry/);
    offer.members[0].sectionOverrides = {}; offer.rules['content.f2p'] = true;
    assert.throws(() => applyCommand(offer, { type: 'unlock-both', memberId: 'player1' },
      { world: startWorld }), /no certified random-start entry/);
  }
});

test('start-only entries do not remap ownership, saved selectors, resources or unknown correspondence', () => {
  for (const id of [...certifiedStarts, '13353']) {
    assert.deepEqual(componentLocations(startWorld, `${id}-0`), []);
    assert.equal(startWorld.cacheWalking.legacyToComponents.has(`${id}-0`), false);
    assert.equal(startWorld.cacheWalking.resourceAliases.has(`${id}-1000001`), false);
    const state = startState(); state.members[0].unlocked = [id];
    assert.deepEqual(reachableSections(startWorld, state, 'player1'), []);
    state.members[0].sectionOverrides = { [`${id}-0`]: true };
    assert.deepEqual(reachableSections(startWorld, state, 'player1'), []);
  }
});

test('F2P random-start outcomes and reviewed bank eligibility remain unchanged', async () => {
  const candidates = originalStartCandidates(true), outcomes = [];
  assert.equal(candidates.length, 170);
  for (let i = 0; i < candidates.length; i++) {
    const started = applyCommand(startState(true), { type: 'random-start', memberId: 'player1' },
      { world: startWorld, random: () => (i + 0.5) / candidates.length });
    outcomes.push(started.members[0].unlocked[0]);
  }
  assert.deepEqual(outcomes, candidates);
  const banks = JSON.parse(await readFile(new URL('../app/data/members-start-banks.2026-10-12.v1.json', import.meta.url)));
  assert.equal(banks.optionAF2PExtension.length, 23);
  for (const bank of banks.optionAF2PExtension) {
    assert.ok(currentStartCandidates.includes(bank.chunkId));
    assert.ok(candidates.includes(bank.chunkId));
    assert.equal([...certifiedStarts, '13353'].includes(bank.chunkId), false);
  }
});

test('exact-start picker candidates match certified-entry and override rules through hydrated display-world', () => {
  const browserWorld = hydrateDisplayWorld(JSON.parse(JSON.stringify(projectDisplayWorld(startWorld))));
  for (const f2p of [false, true]) {
    const state = startState(f2p);
    const serverPool = startChunkCandidates(startWorld, state.members[0], { 'content.f2p': f2p });
    const browserPool = startChunkCandidates(browserWorld, state.members[0], { 'content.f2p': f2p });
    assert.deepEqual(browserPool, serverPool);
    assert.equal(browserPool.includes('13353'), false, 'uncertified start 13353 must never be offered');
    assert.throws(() => applyCommand(state, { type: CHOOSE_START, memberId: 'player1', chunkId: '13353' }, { world: startWorld }), /no certified random-start entry/);
    for (const id of certifiedStarts) {
      assert.equal(browserPool.includes(id), !f2p, `${id} f2p=${f2p}`);
    }
  }
  for (const id of certifiedStarts) {
    for (const block of [`${id}-0`, `${id}-1000001`]) {
      const blockedMember = { ...startState(false).members[0], sectionOverrides: { [block]: false } };
      assert.equal(startChunkCandidates(startWorld, blockedMember, { 'content.f2p': false }).includes(id), false, `server ${block}`);
      assert.equal(startChunkCandidates(browserWorld, blockedMember, { 'content.f2p': false }).includes(id), false, `browser ${block}`);
    }
  }
});
