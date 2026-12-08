import test from 'node:test';
import assert from 'node:assert/strict';

// Select the independent public dataset before importing application modules.
process.env.RS3_DATASET ??= 'open-f2p';
const { createGroupState, applyCommand, validatePreference } = await import('../app/core/state.mjs');
const { isNewSave, shouldOfferSetupGuide, setupGuideDismissed, setupStartPools, startChunkCandidates, SETUP_START, CHOOSE_START } = await import('../app/core/setup-guide.mjs');
const { createRuleRegistry, builtInRules } = await import('../app/core/rules.mjs');
const f2pRegistry = createRuleRegistry(builtInRules.some(rule => rule.id === 'content.f2p') ? [] : [{ id: 'content.f2p', type: 'boolean', default: false }]);
const { createSetupGuide } = await import('../app/web/setup-guide.mjs');
const { describeHistoryEvent } = await import('../app/web/history-text.mjs');

// Synthetic banks and chunks only: real starting banks come from the dataset's
// members-start-banks file (its optionAF2PExtension list).
const banks = [{ chunkId: '101', place: 'North Town', bank: 'North Town bank' }, { chunkId: '102', place: 'South Town', bank: 'South Town bank' }];
const world = { chunks: new Map(['100', '101', '102', '103', '104', '105'].map(id => [id, { name: `Chunk ${id}` }])), surface: new Set(['100', '101', '102', '103', '104', '105']) };
const settingDefinitions = [{ id: 'roll2', type: 'boolean', default: true, label: 'Roll 2' },
  { id: 'theme', type: 'enum', options: ['dark', 'gray', 'light'], default: 'dark', label: 'Theme' }];

class Node {
  constructor(tag, text, className = '') { Object.assign(this, { tag, textContent: text ?? '', className, children: [], events: {}, attributes: {}, dataset: {}, value: '' }); }
  append(...nodes) { this.children.push(...nodes); }
  replaceChildren(...nodes) { this.children = [...nodes]; }
  setAttribute(key, value) { this.attributes[key] = value; }
  addEventListener(key, callback) { this.events[key] = callback; }
  querySelector(tag) { return walk(this).find(node => node.tag === tag); }
  querySelectorAll(tag) { return walk(this).filter(node => node.tag === tag); }
  focus() { this.ownerDocument.activeElement = this; }
  contains(node) { return this === node || this.children.some(child => child instanceof Node && child.contains(node)); }
}
const walk = node => node ? [node, ...node.children.flatMap(walk)] : [];
const settle = () => new Promise(resolve => setImmediate(resolve));

function harness({ guest = false, writable = true, sandbox = false, admin = false, data = { optionAF2PExtension: banks }, state: initial, world: shown = world, registry = createRuleRegistry() } = {}) {
  let state = initial ?? createGroupState([{ id: 'one', name: 'Ash' }, { id: 'two', name: 'Birch' }]);
  let content, title, generation = 0, open = false;
  const calls = [], errors = [], centred = [], dialog = new Node('dialog'), host = new Node('div');
  const document = { activeElement: undefined };
  const el = (tag, text, className) => Object.assign(new Node(tag, text, className), { ownerDocument: document });
  const ctx = {
    el, input: type => Object.assign(el('input'), { type, checked: false }),
    button: (label, click, className) => { const node = el('button', label, className); node.events.click = click; return node; },
    openDialog: (text, node) => { if (content?.contains(document.activeElement)) document.activeElement = undefined; title = text; content = node; host.children = [node]; open = true; return ++generation; },
    closeDialog: () => { generation++; open = false; calls.push('close'); },
    dialogCurrent: value => value === generation && open, isDialogOpen: () => open, dialog, dialogContent: () => host,
    guest: () => guest, state: () => state, memberId: () => 'one', canWrite: () => writable, sandboxActive: () => sandbox, advanced: () => false,
    preferences: id => ({ theme: 'dark', roll2: true, ...state.members.find(member => member.id === id)?.preferences }),
    settingDefinitions, supportsFeature: () => true, world: () => shown, showError: error => errors.push(error), ruleSettings: () => registry.resolve(state.rules),
    centerOnChunk: id => centred.push(id), isAdmin: () => admin, openInvites: () => calls.push('invites'),
    control: id => ({ hidden: id === 'helper-open' }), random: () => 0,
    api: async path => { calls.push(path); if (!data) throw new Error('Unavailable'); return { data }; },
    command: async command => { calls.push(structuredClone(command)); state = applyCommand(state, command, { world: shown, registry, membersStartBanks: data && { version: 'synthetic-v1', ...data }, random: () => 0 }); return { state }; },
  };
  const guide = createSetupGuide(ctx);
  const nodes = () => walk(content);
  const button = label => nodes().find(node => node.tag === 'button' && node.textContent === label);
  const choice = label => nodes().find(node => node.tag === 'label' && walk(node).some(child => child.tag === 'strong' && child.textContent === label))?.children[0];
  const pick = async label => {
    const control = choice(label);
    for (const node of nodes().filter(node => node.type === 'radio' && node.name === control.name)) node.checked = node === control;
    await control.events.change();
  };
  const commands = () => calls.filter(call => typeof call === 'object');
  const userClose = () => { open = false; dialog.events.close(); };
  return { guide, ctx, calls, errors, centred, dialog, document, userClose, nodes, button, choice, pick, commands, step: () => content?.dataset.step, title: () => title,
    isOpen: () => open, state: () => state, setState: value => { state = value; } };
}

test('the guide is offered only to a member of a new or empty save', () => {
  const fresh = createGroupState([{ id: 'one', name: 'Ash' }, { id: 'two', name: 'Birch' }]);
  assert.equal(isNewSave(fresh), true);
  assert.equal(shouldOfferSetupGuide({ state: fresh, canWrite: true, preferences: {} }), true);
  assert.equal(shouldOfferSetupGuide({ state: fresh, canWrite: false, preferences: {} }), false, 'viewers never see it');
  assert.equal(shouldOfferSetupGuide({ state: fresh, canWrite: true, sandbox: true, preferences: {} }), false);
  const started = applyCommand(fresh, { type: 'set-chunk', memberId: 'two', chunkId: '100', status: 'unlocked' }, { world });
  assert.equal(isNewSave(started), false);
  assert.equal(shouldOfferSetupGuide({ state: started, canWrite: true, preferences: {} }), false, 'an existing save is left alone');
  const rolling = structuredClone(fresh); rolling.members[0].pendingRoll = ['100', '101'];
  assert.equal(isNewSave(rolling), false, 'a roll waiting for a choice counts as started');
  for (const value of ['finished', 'skipped']) assert.equal(shouldOfferSetupGuide({ state: fresh, canWrite: true, preferences: { setupGuide: value } }), false);
  assert.equal(setupGuideDismissed({ setupGuide: 'open' }), false);
});

test('offer opens the first step for a member and stays closed for viewers and existing saves', () => {
  const member = harness();
  assert.equal(member.guide.offer(), true);
  assert.equal(member.title(), 'Setup guide'); assert.equal(member.step(), 'roll');
  assert.ok(member.nodes().some(node => node.textContent === 'Step 1 of 4 · For Ash'));
  const viewer = harness({ writable: false });
  assert.equal(viewer.guide.offer(), false); viewer.guide.open();
  assert.equal(viewer.isOpen(), false, 'viewers cannot open it from anywhere');
  const existing = harness();
  existing.setState(applyCommand(existing.state(), { type: 'set-chunk', memberId: 'one', chunkId: '100', status: 'unlocked' }, { world }));
  assert.equal(existing.guide.offer(), false); assert.equal(existing.isOpen(), false);
});

test('roll style and theme write through set-preference so History and Undo apply', async () => {
  const h = harness(); h.guide.open();
  assert.equal(h.choice('Roll 1 or Roll 2').checked, true);
  await h.pick('Roll 1');
  assert.deepEqual(h.commands().at(-1), { type: 'set-preference', memberId: 'one', preferenceId: 'roll2', value: false });
  assert.equal(h.state().members[0].preferences.roll2, false);
  assert.ok(h.nodes().some(node => node.textContent === 'Saved.'));
  await h.button('Next').events.click();
  assert.equal(h.step(), 'theme');
  assert.deepEqual(h.nodes().filter(node => node.tag === 'strong').map(node => node.textContent), ['Dark', 'Gray', 'Light']);
  await h.pick('Light');
  assert.deepEqual(h.commands().at(-1), { type: 'set-preference', memberId: 'one', preferenceId: 'theme', value: 'light' });
  const event = h.state().history.at(-1);
  assert.equal(event.type, 'set-preference'); assert.ok(event.undo, 'the theme change is undoable');
  const undone = applyCommand(h.state(), { type: 'undo' }, { world });
  assert.equal(undone.members[0].preferences.theme, undefined);
  await h.pick('Light');
  assert.equal(h.commands().filter(command => command.preferenceId === 'theme').length, 1, 'choosing the saved value writes nothing');
});

for (const [preferenceId, saved, attempted, labels] of [
  ['roll2', true, false, ['Roll 1 or Roll 2', 'Roll 1']],
  ['theme', 'gray', 'light', ['Gray', 'Light']],
]) test(`a failed ${preferenceId} save restores the saved choice and allows retry`, async () => {
  const h = harness();
  h.state().members[0].preferences = { [preferenceId]: saved };
  h.guide.open();
  if (preferenceId === 'theme') await h.button('Next').events.click();
  const controls = h.nodes().filter(node => node.type === 'radio');
  const status = h.nodes().find(node => node.attributes.role === 'status');
  const command = h.ctx.command;
  let reject;
  h.ctx.command = () => new Promise((resolve, fail) => { reject = fail; });
  await h.pick(labels[1]);
  assert.equal(h.choice(labels[0]).checked, false, 'native selection deselects the saved radio');
  assert.equal(h.choice(labels[1]).checked, true);
  assert.ok(controls.every(node => node.disabled), 'choices are disabled while saving');
  reject(new Error('Could not save choice')); await settle();
  assert.equal(h.state().members[0].preferences[preferenceId], saved);
  assert.equal(h.choice(labels[0]).checked, true, 'the saved choice is selected after failure');
  assert.equal(controls.filter(node => node.checked).length, 1);
  assert.equal(status.textContent, 'Could not save choice', 'the group retains its error');
  assert.ok(controls.every(node => !node.disabled), 'choices are enabled for retry');
  h.ctx.command = command;
  await h.pick(labels[1]); await settle();
  assert.equal(h.state().members[0].preferences[preferenceId], attempted);
  assert.equal(h.choice(labels[1]).checked, true);
  assert.equal(controls.filter(node => node.checked).length, 1);
  assert.equal(status.textContent, 'Saved.');
});

test('the starting step rolls a reviewed bank for each empty map in one setup-start command', async () => {
  const h = harness(); h.guide.open();
  await h.button('Next').events.click(); await h.button('Next').events.click();
  assert.equal(h.step(), 'start'); await settle();
  assert.deepEqual(h.calls.filter(call => call === '/api/members-start'), ['/api/members-start']);
  assert.ok(h.nodes().some(node => node.textContent === 'Rolls for: Ash and Birch.'));
  await h.button('Roll starting banks').events.click();
  assert.deepEqual(h.commands(), [{ type: 'setup-start' }], 'the server rolls; the browser only asks');
  assert.deepEqual(h.state().members.map(member => [member.unlocked, member.preferences.startingChunk]), [[['101'], '101'], [['102'], '102']],
    'different banks where possible, as in the existing members start');
  assert.deepEqual(h.centred, ['101']);
  assert.ok(h.nodes().some(node => node.textContent === 'Ash: North Town bank'));
  const event = h.state().history.at(-1);
  assert.equal(event.type, 'setup-start'); assert.ok(event.undo, 'one Undo reverts every start');
  assert.deepEqual(event.command.starts.map(start => [start.memberId, start.chunkId]), [['one', '101'], ['two', '102']]);
  assert.equal(event.command.bankVersion, 'synthetic-v1');
  const undone = applyCommand(h.state(), { type: 'undo' }, { world });
  assert.deepEqual(undone.members.map(member => [member.unlocked, member.preferences?.startingChunk]), [[[], undefined], [[], undefined]]);
  assert.equal(h.guide.offer(), false, 'a started save no longer offers the guide');
});

test('the starting step rolls only for players still without a start and explains a missing bank list', async () => {
  const h = harness();
  h.setState(applyCommand(h.state(), { type: 'set-chunk', memberId: 'two', chunkId: '103', status: 'unlocked' }, { world }));
  h.guide.open(); await h.button('Next').events.click(); await h.button('Next').events.click(); await settle();
  assert.ok(h.nodes().some(node => node.textContent === 'Rolls for: Ash.'));
  await h.button('Roll a starting bank').events.click();
  assert.deepEqual(h.commands(), [{ type: 'setup-start' }]);
  assert.deepEqual(h.state().members.map(member => member.unlocked), [['101'], ['103']], 'a player with a start keeps it');
  assert.deepEqual(setupStartPools({ optionAF2PExtension: banks }, h.state()), []);
  const none = harness({ data: { optionA: banks } }); none.guide.open();
  await none.button('Next').events.click(); await none.button('Next').events.click(); await settle();
  assert.ok(none.nodes().some(node => /no starting-bank list yet/.test(node.textContent)));
  assert.equal(none.button('Roll starting banks'), undefined);
  assert.ok(!none.button('Retry') || none.button('Retry').hidden);
});

for (const length of [1, 2, 3, 4, 5]) test(`the setup guide rolls valid distinct starts for ${length} players`, async () => {
  const state = createGroupState(Array.from({ length }, (_, index) => ({ id: index ? `synthetic${index}` : 'one', name: `Explorer ${index + 1}` })));
  const syntheticBanks = ['101', '102', '103', '104', '105'].map(chunkId => ({ chunkId, place: `Bank ${chunkId}` }));
  const h = harness({ state, data: { optionAF2PExtension: syntheticBanks } });
  h.guide.open(); await h.button('Next').events.click(); await h.button('Next').events.click(); await settle();
  await h.button(length === 1 ? 'Roll a starting bank' : 'Roll starting banks').events.click();
  assert.deepEqual(h.commands(), [{ type: 'setup-start' }]);
  assert.equal(new Set(h.state().members.map(member => member.unlocked[0])).size, length);
  const event = h.state().history.at(-1);
  assert.equal(event.command.starts.length, length);
  for (const [index, member] of h.state().members.entries()) {
    assert.equal(event.command.starts[index].memberId, member.id);
    assert.ok(syntheticBanks.some(bank => bank.chunkId === member.unlocked[0]));
    assert.equal(member.preferences.startingChunk, member.unlocked[0]);
  }
  assert.deepEqual(applyCommand(h.state(), { type: 'undo' }, { world }).members, state.members);
});

test('a failed starting-bank load can retry on the same step and show banks', async () => {
  const h = harness();
  let attempts = 0, resolve;
  h.ctx.api = async path => {
    assert.equal(path, '/api/members-start'); attempts++;
    if (attempts === 1) throw new Error('Temporarily unavailable');
    return new Promise(done => { resolve = done; });
  };
  h.guide.open(); await h.button('Next').events.click(); await h.button('Next').events.click();
  const heading = h.nodes().find(node => node.tag === 'h3');
  assert.ok(h.nodes().some(node => /Could not load starting banks.*Temporarily unavailable/.test(node.textContent)));
  assert.equal(h.nodes().some(node => /no starting-bank list yet/.test(node.textContent)), false);
  assert.equal(h.button('Roll starting banks'), undefined);
  const retry = h.button('Retry');
  assert.ok(retry && !retry.hidden && !retry.disabled);
  const loading = retry.events.click();
  assert.ok(retry.disabled, 'retry is disabled while the request is pending');
  await retry.events.click();
  assert.equal(attempts, 2, 'repeated activation cannot start another pending request');
  assert.ok(h.nodes().some(node => node.textContent === 'Loading starting banks…'));
  resolve({ data: { optionAF2PExtension: banks } }); await loading;
  assert.equal(h.step(), 'start');
  assert.equal(h.nodes().find(node => node.tag === 'h3'), heading, 'retry keeps the current step');
  assert.ok(h.nodes().some(node => node.textContent === '2 banks in the pool'));
  assert.ok(h.nodes().some(node => node.textContent === 'North Town bank'));
  assert.ok(h.button('Roll starting banks'));
  assert.ok(!h.button('Retry') || h.button('Retry').hidden);
  assert.equal(h.commands().length, 0, 'loading banks never writes gameplay state');
});

test('a late starting-bank load failure or retry cannot change a later step', async () => {
  for (const retrying of [false, true]) for (const fail of [false, true]) {
    const h = harness(); let resolve, reject;
    h.ctx.api = async () => {
      if (retrying) throw new Error('Temporarily unavailable');
      return new Promise((done, failed) => { resolve = done; reject = failed; });
    };
    h.guide.open(); await h.button('Next').events.click();
    let loading = h.button('Next').events.click();
    if (retrying) {
      await loading;
      h.ctx.api = () => new Promise((done, failed) => { resolve = done; reject = failed; });
      loading = h.button('Retry').events.click();
    }
    await h.button('Next').events.click();
    const nodes = h.nodes();
    if (fail) reject(new Error('Temporarily unavailable'));
    else resolve({ data: { optionAF2PExtension: banks } });
    await loading;
    assert.equal(h.step(), 'tour');
    assert.deepEqual(h.nodes(), nodes);
    assert.equal(h.button('Retry'), undefined);
    assert.equal(h.commands().length, 0);
  }
});

test('setup-start seeds sections, keeps other maps, and refuses when it has nothing to do', () => {
  const sectioned = { ...world, sectionTopology: new Map([['101', new Set(['1', '2'])], ['102', new Set(['1'])]]) };
  const data = { version: 'synthetic-v1', optionAF2PExtension: banks };
  let state = createGroupState([{ id: 'one', name: 'Ash' }, { id: 'two', name: 'Birch' }]);
  state.members[0].selected = ['101']; state.members[0].blacklisted = ['101', '100'];
  state = applyCommand(state, { type: SETUP_START }, { world: sectioned, membersStartBanks: data, random: () => 0 });
  const [one, two] = state.members;
  assert.deepEqual([one.unlocked, two.unlocked], [['101'], ['102']]);
  assert.deepEqual([one.selected, one.blacklisted], [[], ['100']], 'the start chunk leaves the selected and blacklist lists');
  assert.deepEqual([one.sectionOverrides, two.sectionOverrides], [{ '101-1': true }, { '102-1': true }], 'section 1 opens as in a random start');
  assert.throws(() => applyCommand(state, { type: SETUP_START }, { world: sectioned, membersStartBanks: data, random: () => 0 }), /already has a starting chunk/);
  const fresh = createGroupState([{ id: 'one', name: 'Ash' }]);
  assert.throws(() => applyCommand(fresh, { type: SETUP_START }, { world }), /Starting banks are unavailable/);
  assert.throws(() => applyCommand(fresh, { type: SETUP_START }, { world, membersStartBanks: { version: 'v' }, random: () => 0 }), /no starting-bank list/);
  const outside = { version: 'v', optionAF2PExtension: [{ chunkId: '999', place: 'Nowhere' }] };
  assert.throws(() => applyCommand(fresh, { type: SETUP_START }, { world, membersStartBanks: outside, random: () => 0 }), /outside the known surface world/);
  assert.throws(() => applyCommand(fresh, { type: SETUP_START, memberId: 'one' }, { world, membersStartBanks: data, random: () => 0 }));
  assert.equal(describeHistoryEvent({ type: SETUP_START, command: { type: SETUP_START, starts: [{ memberId: 'one', chunkId: '101', place: 'North Town' }] } },
    { memberName: () => 'Ash' }), 'Rolled starting banks: Ash at North Town');
});

// Synthetic places: 104 is members-only and 105 is not walkable.
const pickNames = { 100: 'Riverside', 101: 'North Town', 102: 'South Town', 103: 'Hilltop', 104: 'Members Isle', 105: 'Deep Lake' };
const pickWorld = { chunks: new Map(Object.entries(pickNames).map(([id, name]) => [id, { id, name }])), surface: new Set(Object.keys(pickNames)),
  walkable: new Set(['100', '101', '102', '103', '104']), f2p: new Set(['100', '101', '102', '103', '105']) };
const f2pState = () => applyCommand(createGroupState([{ id: 'one', name: 'Ash' }, { id: 'two', name: 'Birch' }]), { type: 'set-rule', ruleId: 'content.f2p', value: true }, { world: pickWorld, registry: f2pRegistry });
const searchFor = async (h, text) => {
  const field = h.nodes().find(node => node.tag === 'input' && node.type === 'search');
  field.value = text; await field.events.input();
  return h.nodes().filter(node => node.tag === 'li' && node.className === 'start-chunk-result').map(node => node.children[0].textContent);
};

test('the starting step picks an exact chunk for the guide player in one choose-start command', async () => {
  const state = f2pState(); state.members[0].blacklisted = ['102'];
  const h = harness({ world: pickWorld, state, registry: f2pRegistry }); h.guide.open();
  await h.button('Next').events.click(); await h.button('Next').events.click(); await settle();
  assert.ok(h.button('Roll starting banks'), 'rolling a bank stays available alongside');
  assert.ok(h.nodes().some(node => node.tag === 'summary' && node.textContent === 'Pick a specific chunk for Ash'));
  assert.deepEqual(await searchFor(h, 'town'), ['North Town'], 'a blacklisted chunk is never offered');
  assert.deepEqual(await searchFor(h, 'members'), [], 'members-only land stays out of an F2P game');
  assert.ok(h.nodes().some(node => node.textContent === 'No starting chunk matches that search.'));
  assert.deepEqual(await searchFor(h, 'lake'), [], 'unwalkable chunks are not starts');
  assert.deepEqual(await searchFor(h, '103'), ['Hilltop'], 'a chunk number finds the chunk without showing IDs');
  await searchFor(h, 'north');
  const start = h.nodes().find(node => node.tag === 'button' && node.textContent === 'Start here');
  assert.equal(start.attributes['aria-label'], 'Start at North Town');
  await start.events.click(); await settle();
  assert.deepEqual(h.commands(), [{ type: CHOOSE_START, memberId: 'one', chunkId: '101' }]);
  assert.deepEqual(h.centred, ['101']);
  const [one, two] = h.state().members;
  assert.deepEqual([one.unlocked, one.preferences.startingChunk, two.unlocked], [['101'], '101', []]);
  const event = h.state().history.at(-1);
  assert.equal(event.type, CHOOSE_START); assert.ok(event.undo, 'one Undo reverts the unlock and the starting chunk');
  assert.equal(describeHistoryEvent(event, { memberName: () => 'Ash', chunkName: id => pickNames[id] }).startsWith('Started at'), true);
  assert.equal(h.step(), 'start');
  assert.ok(h.nodes().some(node => node.textContent === 'Saved: Ash starts at North Town. Use Undo or History to change it.'));
  assert.ok(h.nodes().some(node => node.textContent === 'Rolls for: Birch.'), 'other waiting players can still roll a bank');
  assert.equal(h.nodes().some(node => node.tag === 'summary' && /Pick a specific chunk/.test(node.textContent)), false);
  const undone = applyCommand(h.state(), { type: 'undo' }, { world: pickWorld, registry: f2pRegistry });
  assert.deepEqual([undone.members[0].unlocked, undone.members[0].preferences?.startingChunk], [[], undefined]);
});

test('a solo starting step offers the pick as the plain option and hides it after a bank roll', async () => {
  const state = createGroupState([{ id: 'one', name: 'Ash' }]);
  const h = harness({ world: pickWorld, state }); h.guide.open();
  await h.button('Next').events.click(); await h.button('Next').events.click(); await settle();
  const pick = h.nodes().find(node => node.tag === 'details' && node.className === 'setup-guide-pick');
  assert.equal(pick.children[0].textContent, 'Pick a specific chunk');
  assert.deepEqual(await searchFor(h, 'members'), ['Members Isle'], 'a members game can start on members land');
  await h.button('Roll a starting bank').events.click();
  assert.deepEqual(h.commands(), [{ type: 'setup-start' }]);
  assert.equal(pick.hidden, true, 'once a bank is rolled the exact pick is gone');
});

test('choose-start unlocks one valid start and records it, refusing anything a random start could not be', () => {
  let state = f2pState();
  state.members[0].selected = ['101', '103'];
  const started = applyCommand(state, { type: CHOOSE_START, memberId: 'one', chunkId: '101' }, { world: pickWorld, registry: f2pRegistry });
  const one = started.members[0];
  assert.deepEqual([one.unlocked, one.preferences.startingChunk, one.selected.includes('101')], [['101'], '101', false]);
  assert.deepEqual(started.members[1].unlocked, [], 'other maps are untouched');
  assert.throws(() => applyCommand(started, { type: CHOOSE_START, memberId: 'one', chunkId: '103' }, { world: pickWorld, registry: f2pRegistry }), /only for an empty map/);
  assert.throws(() => applyCommand(state, { type: CHOOSE_START, memberId: 'one', chunkId: '104' }, { world: pickWorld, registry: f2pRegistry }), /members-only/);
  assert.throws(() => applyCommand(state, { type: CHOOSE_START, memberId: 'one', chunkId: '105' }, { world: pickWorld, registry: f2pRegistry }), /not walkable/);
  assert.throws(() => applyCommand(state, { type: CHOOSE_START, memberId: 'one', chunkId: '999' }, { world: pickWorld, registry: f2pRegistry }), /outside the known surface world/);
  assert.throws(() => applyCommand(state, { type: CHOOSE_START, memberId: 'one', chunkId: '101' }, { registry: f2pRegistry }), /world is required/);
  const blocked = structuredClone(state); blocked.members[0].blacklisted = ['103'];
  assert.throws(() => applyCommand(blocked, { type: CHOOSE_START, memberId: 'one', chunkId: '103' }, { world: pickWorld, registry: f2pRegistry }), /blacklisted/);
  const rolling = structuredClone(state); rolling.members[0].pendingRoll = ['100', '102'];
  assert.throws(() => applyCommand(rolling, { type: CHOOSE_START, memberId: 'one', chunkId: '101' }, { world: pickWorld, registry: f2pRegistry }), /only for an empty map/);
  assert.throws(() => applyCommand(state, { type: CHOOSE_START, memberId: 'one', chunkId: '101', extra: true }, { world: pickWorld, registry: f2pRegistry }));
  assert.deepEqual(startChunkCandidates(pickWorld, state.members[0], { 'content.f2p': true }).sort(), ['100', '101', '102', '103']);
  assert.deepEqual(startChunkCandidates(pickWorld, blocked.members[0], {}).sort(), ['100', '101', '102', '104']);
});

test('chunks that share a place name are numbered so each start is distinct', async () => {
  const twins = { ...pickWorld, chunks: new Map([...pickWorld.chunks].map(([id, chunk]) => [id, id === '103' ? { id, name: 'North Town' } : chunk])) };
  const h = harness({ world: twins, state: createGroupState([{ id: 'one', name: 'Ash' }]) }); h.guide.open();
  await h.button('Next').events.click(); await h.button('Next').events.click(); await settle();
  assert.deepEqual(await searchFor(h, 'north'), ['North Town (area 1 of 2)', 'North Town (area 2 of 2)']);
});

test('skip and finish persist through the saved setupGuide preference', async () => {
  for (const step of [0, 1, 2]) {
    const h = harness({ data: {} }); h.guide.open();
    for (let index = 0; index < step; index++) await h.button('Next').events.click();
    await h.button('Skip setup').events.click();
    assert.deepEqual(h.commands().at(-1), { type: 'set-preference', memberId: 'one', preferenceId: 'setupGuide', value: 'skipped' }, `skip on step ${step + 1}`);
    assert.equal(h.isOpen(), false);
    assert.equal(h.guide.offer(), false, 'a skipped guide stays dismissed');
    h.userClose();
    assert.equal(h.commands().length, 1, 'closing afterwards writes nothing more');
  }
  const done = harness({ data: {} }); done.guide.open();
  for (let index = 0; index < 3; index++) await done.button('Next').events.click();
  assert.equal(done.step(), 'tour'); assert.equal(done.button('Next'), undefined); assert.equal(done.button('Skip setup'), undefined);
  await done.button('Finish').events.click();
  assert.deepEqual(done.commands(), [{ type: 'set-preference', memberId: 'one', preferenceId: 'setupGuide', value: 'finished' }]);
  assert.equal(done.state().members[0].preferences.setupGuide, 'finished');
  assert.equal(done.guide.dismissed(), true); assert.equal(done.guide.offer(), false);
  assert.equal(describeHistoryEvent(done.state().history.at(-1), { memberName: () => 'Ash' }), 'Changed setting First-time setup guide for Ash');
  const closed = harness(); closed.guide.open();
  closed.userClose(); await settle();
  assert.deepEqual(closed.commands(), [{ type: 'set-preference', memberId: 'one', preferenceId: 'setupGuide', value: 'skipped' }], 'closing the dialog skips');
});

test('reopening shows every step again without resetting the dismissal', async () => {
  const h = harness({ data: {} }); h.guide.open();
  await h.button('Skip setup').events.click();
  h.guide.open();
  assert.equal(h.isOpen(), true); assert.equal(h.step(), 'roll');
  await h.button('Next').events.click(); assert.equal(h.step(), 'theme');
  await h.button('Back').events.click(); assert.equal(h.step(), 'roll');
  for (let index = 0; index < 3; index++) await h.button('Next').events.click();
  await h.button('Finish').events.click();
  assert.deepEqual(h.commands().map(command => command.value), ['skipped', 'finished']);
  assert.equal(h.guide.offer(), false);
  h.guide.open(); await h.button('Skip setup').events.click();
  h.guide.open(); h.userClose(); await settle();
  assert.equal(h.commands().length, 2, 'skipping or closing a reopened guide keeps the finished state');
  assert.equal(h.state().members[0].preferences.setupGuide, 'finished');
});

test('a close queued by the Settings dialog the guide replaced does not skip it', async () => {
  const h = harness({ data: {} });
  h.ctx.openDialog('Settings', h.ctx.el('div'));
  h.ctx.closeDialog(); h.guide.open();
  h.dialog.events.close(); await settle();
  assert.equal(h.isOpen(), true); assert.equal(h.step(), 'roll');
  assert.equal(h.commands().length, 0);
});

test('the last step lists visible main buttons and uses the existing invite flow without links', async () => {
  const admin = harness({ admin: true, data: {} }); admin.guide.open();
  for (let index = 0; index < 3; index++) await admin.button('Next').events.click();
  const terms = admin.nodes().filter(node => node.tag === 'dt').map(node => node.textContent);
  assert.ok(terms.includes('Roll') && terms.includes('Undo') && terms.includes('More → Settings'));
  assert.equal(terms.includes('Helper'), false, 'hidden buttons are not described');
  assert.equal(admin.nodes().some(node => node.tag === 'a' || node.attributes.href), false, 'no invite links appear');
  await admin.button('Finish and open invite links').events.click();
  assert.deepEqual(admin.calls.slice(-1), ['invites']);
  assert.equal(admin.state().members[0].preferences.setupGuide, 'finished');
  assert.equal(admin.calls.includes('/api/invites'), false, 'the guide never loads invite links itself');
  const player = harness({ data: {} }); player.guide.open();
  for (let index = 0; index < 3; index++) await player.button('Next').events.click();
  assert.equal(player.button('Finish and open invite links'), undefined);
  assert.ok(player.nodes().some(node => /Ask whoever runs the picker/.test(node.textContent)));
});

test('the saved setupGuide preference accepts only its states', () => {
  for (const value of ['open', 'finished', 'skipped']) assert.equal(validatePreference('setupGuide', value), value);
  for (const value of ['done', true, '', null]) assert.throws(() => validatePreference('setupGuide', value), /First-time setup guide/);
});


test('explicit Next and Back focus the new step heading only when focus belonged to the old step', async () => {
  const h = harness(); h.guide.open();
  for (const label of ['Next', 'Back']) {
    h.button(label).focus(); await h.button(label).events.click();
    const heading = h.nodes().find(node => node.tag === 'h3');
    assert.equal(h.document.activeElement, heading);
    assert.equal(heading.tabIndex, -1, 'heading is focusable without adding a Tab stop');
  }
  const elsewhere = {}; h.document.activeElement = elsewhere;
  await h.button('Next').events.click();
  assert.equal(h.document.activeElement, elsewhere, 'a programmatic transition cannot steal focus from elsewhere');
});

test('loading starting banks does not defer focus or steal it back from a later choice', async () => {
  const h = harness(); h.guide.open();
  await h.button('Next').events.click();
  let resolve;
  h.ctx.api = () => new Promise(done => { resolve = done; });
  h.button('Next').focus(); const loading = h.button('Next').events.click();
  assert.equal(h.step(), 'start');
  assert.equal(h.document.activeElement, h.nodes().find(node => node.tag === 'h3'));
  const next = h.button('Next'); next.focus();
  resolve({ data: { optionAF2PExtension: banks } }); await loading;
  assert.equal(h.document.activeElement, next, 'passive bank-list completion leaves focus alone');
});

test('a stale starting-bank response cannot pull focus back after navigation or close', async () => {
  for (const close of [false, true]) {
    const h = harness(); h.guide.open(); await h.button('Next').events.click();
    let resolve; h.ctx.api = () => new Promise(done => { resolve = done; });
    h.button('Next').focus(); const loading = h.button('Next').events.click();
    h.button('Next').focus(); await h.button('Next').events.click();
    if (close) { h.userClose(); h.document.activeElement = {}; }
    const focused = h.document.activeElement;
    resolve({ data: { optionAF2PExtension: banks } }); await loading;
    assert.equal(h.document.activeElement, focused);
  }
});

test('the guest tour explains browser exports instead of partner invitations', async () => {
  const h = harness({ guest: true, data: {} }); h.guide.open();
  for (let index = 0; index < 3; index++) await h.button('Next').events.click();
  assert.ok(h.nodes().some(node => node.textContent === 'Keep your browser save'));
  assert.ok(h.nodes().some(node => /Export \/ Import downloads your save/.test(node.textContent)));
  assert.equal(h.nodes().some(node => node.textContent === 'Invite your partner'), false);
  assert.equal(h.button('Finish and open invite links'), undefined);
  assert.equal(h.button('Skip setup'), undefined, 'final step omits redundant Skip setup beside Finish');
});

test('owned picker tour directs group owners to Invite players instead of Admin -> Invite links', async () => {
  let opened = 0;
  const h = harness({ data: {} });
  h.ctx.isAdmin = () => false;
  h.ctx.isGroupOwner = () => true;
  h.ctx.isMultiPicker = () => true;
  h.ctx.openGroupInvites = () => { opened++; };
  h.guide.open();
  for (let index = 0; index < 3; index++) await h.button('Next').events.click();
  assert.ok(h.nodes().some(node => /Invite players/.test(node.textContent)));
  assert.equal(h.nodes().some(node => /Admin → Invite links/.test(node.textContent)), false);
  assert.equal(h.button('Skip setup'), undefined);
  const openBtn = h.button('Finish and open player invitations');
  assert.ok(openBtn);
  await openBtn.events.click();
  assert.equal(opened, 1);
});

test('multi-picker Setup Guide opens with optional Step 1 naming, saves via set-runescape-name, and handles duplicates', async () => {
  const initial = createGroupState([{ id: 'one', name: 'Unnamed character' }]);
  const h = harness({ state: initial, data: {} });
  let duplicateOnce = true;
  const named = [];
  h.ctx.canNameCharacter = () => true;
  h.ctx.onCharacterNamed = (id, name) => named.push([id, name]);
  const baseCommand = h.ctx.command, seenCommands = [];
  h.ctx.command = async payload => {
    seenCommands.push(payload);
    if (payload.type === 'set-runescape-name' && duplicateOnce && !payload.acknowledgeDuplicate) {
      duplicateOnce = false;
      throw Object.assign(new Error('Already used on another character'), { code: 'DUPLICATE_CHARACTER_NAME' });
    }
    const { acknowledgeDuplicate, ...clean } = payload;
    return baseCommand(clean);
  };
  h.guide.open();
  assert.equal(h.step(), 'name');
  assert.ok(h.nodes().some(node => node.textContent === 'Step 1 of 5'), 'omits redundant "For Unnamed character"');
  assert.ok(h.button('Leave unnamed'), 'blank input shows Leave unnamed');
  // Leaving blank advances directly to Roll without sending a command.
  await h.button('Leave unnamed').events.click();
  assert.equal(h.step(), 'roll');
  assert.equal(h.calls.filter(c => c?.type === 'set-runescape-name').length, 0);
  // Go Back to Step 1 and enter a name.
  await h.button('Back').events.click();
  assert.equal(h.step(), 'name');
  const nameField = h.nodes().find(node => node.tag === 'input' && node.type === 'text');
  const dupBox = h.nodes().find(node => node.tag === 'input' && node.type === 'checkbox');
  const dupLabel = h.nodes().find(node => node.tag === 'label' && node.className === 'invite-check');
  nameField.value = 'Ash';
  nameField.events.input?.();
  assert.ok(h.button('Save & next'), 'typed name switches primary button to Save & next');
  // Duplicate-name error keeps user on Step 1 and reveals confirmation checkbox.
  await h.button('Save & next').events.click();
  assert.equal(h.step(), 'name');
  assert.equal(dupLabel.hidden, false);
  // Confirming duplicate saves and advances to Step 2.
  dupBox.checked = true;
  await h.button('Save & next').events.click();
  assert.equal(h.step(), 'roll');
  assert.equal(seenCommands.at(-1).acknowledgeDuplicate, true);
  assert.deepEqual(named, [['one', 'Ash']]);
  assert.equal(h.state().members[0].runescapeName, 'Ash');
});