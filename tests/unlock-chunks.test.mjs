// @test quick
import test from 'node:test';
import assert from 'node:assert/strict';
import { applyCommand, createGroupState, exportBackup, importBackup, getUndoEligibility } from '../app/core/state.mjs';
import { MAX_UNLOCK_CHUNKS, chunkListTokens, reviewChunkList } from '../app/core/unlock-chunks.mjs';
import { describeHistoryEvent, historyChangeType } from '../app/web/history-text.mjs';
import { calculationLabel } from '../app/web/calculation-feedback.mjs';
import { computeRollStats } from '../app/core/roll-stats.mjs';

const now = () => '2026-10-10T12:00:00.000Z';
const ids = ['100', '101', '102', '103', '104', '105'];
// Synthetic surface: 900 is indexed but interior, so it is not a destination.
const world = { chunks: new Map([...ids, '900'].map(id => [id, { id, name: `Synthetic ${id}` }])), surface: new Set(ids),
  walkable: new Set(ids), f2p: new Set(['100', '101', '102']) };
const options = { now, world };
const unlock = (chunkIds, memberId = 'actor1') => ({ type: 'unlock-chunks', memberId, chunkIds });
function initial() {
  const state = createGroupState([{ id: 'actor1', name: 'Player' }, { id: 'reed', name: 'Reed' }]);
  state.members[0].unlocked = ['100'];
  state.members[0].selected = ['102'];
  state.members[0].blacklisted = ['103'];
  return state;
}
function freeze(value) {
  if (value && typeof value === 'object') { Object.freeze(value); Object.values(value).forEach(freeze); }
  return value;
}

test('unlock-chunks unlocks the list in one revision, one History entry and one Undo step', () => {
  const before = freeze(initial());
  const saved = applyCommand(before, unlock(['101', '102', '103', '100']), { ...options, expectedRevision: 0 });
  assert.equal(saved.revision, before.revision + 1);
  assert.equal(saved.history.length, before.history.length + 1, 'one History entry');
  const event = saved.history.at(-1);
  assert.equal(event.type, 'unlock-chunks');
  assert.deepEqual(event.command.chunkIds, ['101', '102', '103'], 'History records only the chunks this unlocked');
  const member = saved.members[0];
  assert.deepEqual(member.unlocked, ['100', '101', '102', '103'], 'already unlocked chunks keep their place');
  assert.deepEqual(member.selected, [], 'a hand-added roll pool chunk leaves the pool, as with a single unlock');
  assert.deepEqual(member.blacklisted, [], 'a never-roll chunk is cleared, as with a single unlock');
  assert.deepEqual(saved.members[1], before.members[1], 'the other player is untouched');
  assert.deepEqual(importBackup(exportBackup(saved)), saved, 'the saved History validates on reload');

  assert.deepEqual(getUndoEligibility(saved), { canUndo: true, reason: null, undoRevision: 1 });
  const undone = applyCommand(saved, { type: 'undo' }, options);
  assert.deepEqual(undone.members, before.members, 'one Undo restores every chunk, the pool and never-roll');
  assert.equal(undone.history.length, saved.history.length + 1);
});

test('unlock-chunks refuses the whole list when any chunk breaks a single-unlock rule', () => {
  const before = freeze(initial());
  const rolling = structuredClone(initial()); rolling.members[0].pendingRoll = ['104', '105'];
  const cases = [
    [before, unlock([]), /List the chunks/],
    [before, unlock('101'), /List the chunks/],
    [before, unlock(['101', '999']), /outside the known surface/],
    [before, unlock(['101', '900']), /outside the known surface/],
    [before, unlock(['101', '0101']), /positive safe integer base chunk ID/],
    [before, unlock(['101', 101]), /positive safe integer base chunk ID/],
    [before, unlock(['101', '101']), /listed twice/],
    [before, unlock(['100']), /already unlocked/],
    [before, unlock(['101'], 'nobody'), /Unknown member: nobody/],
    [rolling, unlock(['101', '104']), /pending roll/],
    [before, { ...unlock(['101']), status: 'unlocked' }, /Unknown command field: status/],
  ];
  for (const [state, command, pattern] of cases) {
    const copy = structuredClone(state);
    assert.throws(() => applyCommand(state, command, options), pattern, JSON.stringify(command));
    assert.deepEqual(state, copy, 'a refusal changes nothing');
  }
  assert.throws(() => applyCommand(before, unlock(['101']), { ...options, expectedRevision: 3 }), /Revision conflict/, 'a second save arriving first refuses the list');
});

test('unlock-chunks caps the list length', () => {
  const many = Array.from({ length: MAX_UNLOCK_CHUNKS + 1 }, (_, index) => String(1000 + index));
  const big = { chunks: new Map(many.map(id => [id, { id }])), surface: new Set(many) };
  const state = createGroupState([{ id: 'actor1', name: 'Player' }]);
  assert.throws(() => applyCommand(state, unlock(many), { now, world: big }), new RegExp(`at most ${MAX_UNLOCK_CHUNKS}`));
  const saved = applyCommand(state, unlock(many.slice(0, MAX_UNLOCK_CHUNKS)), { now, world: big });
  assert.equal(saved.members[0].unlocked.length, MAX_UNLOCK_CHUNKS);
});

test('chunks unlocked from a list have no roll date and History describes them', () => {
  const saved = applyCommand(initial(), unlock(['101', '102']), options);
  const stats = computeRollStats(saved, { now: '2026-10-11T00:00:00.000Z' });
  assert.equal(stats.members[0].totalUnlocked, 3);
  assert.equal(stats.members[0].datedUnlocked, 0, 'a rebuilt map has unknown unlock dates, not today');
  const event = saved.history.at(-1);
  assert.equal(historyChangeType(event), 'map');
  const lookups = { memberName: id => ({ actor1: 'Player' })[id], chunkName: id => `Synthetic ${id}` };
  assert.equal(describeHistoryEvent(event, lookups), 'Unlocked 2 chunks from a list for Player');
  assert.equal(describeHistoryEvent({ ...event, command: { ...event.command, chunkIds: ['101'] } }, lookups), 'Unlocked Synthetic 101 for Player');
  assert.equal(calculationLabel('/api/command', event.command, saved, 'actor1'), 'Saving Player’s chunks and updating the roll pool…');
});

test('reviewing a pasted list separates new, unknown, unlocked, rolling and repeated chunks', () => {
  assert.deepEqual(chunkListTokens(' 101,102\n103;; 104\t105 '), ['101', '102', '103', '104', '105']);
  const member = { unlocked: ['100'], pendingRoll: ['104'] };
  const review = reviewChunkList('100, 101 #102\n102 104 105 900 999 abc 0101 abc', { world, member });
  assert.deepEqual(review.valid, ['101', '102', '105']);
  assert.deepEqual(review.already, ['100']);
  assert.deepEqual(review.rolling, ['104']);
  assert.deepEqual(review.unknown, ['900', '999', 'abc', '0101']);
  assert.equal(review.duplicates, 1);
  assert.equal(review.overCap, false);
  assert.deepEqual(review.membersOnly, [], 'members-only notes appear only in an F2P game');
  assert.deepEqual(reviewChunkList('101 103 105', { world, member, f2p: true }).membersOnly, ['103', '105']);
  assert.equal(reviewChunkList('101 102 103', { world, member, max: 2 }).overCap, true);
  assert.deepEqual(reviewChunkList('', { world, member }).valid, []);
});
