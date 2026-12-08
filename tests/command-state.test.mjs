import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeCommandState, projectChunkState } from '../app/web/command-state.mjs';

test('chunk previews share untouched state and preserve saved revision, history and ownership', () => {
  const first = { id: 'a', unlocked: ['1'], selected: ['2'], blacklisted: ['3'], pendingRoll: ['4'] };
  const second = { id: 'b', unlocked: ['9'], selected: [], blacklisted: [], pendingRoll: [] };
  const state = { revision: 7, history: [{ type: 'saved' }], tasks: [], members: [first, second] };
  const baseline = structuredClone(state);
  assert.equal(projectChunkState(state, []), state);
  const projected = projectChunkState(state, [
    { memberId: 'a', chunkId: '1', status: 'locked' },
    { memberId: 'a', chunkId: '2', status: 'unlocked' },
    { memberId: 'a', chunkId: '3', status: 'selected' },
    { memberId: 'a', chunkId: '2', status: 'blacklisted' },
    { memberId: 'a', chunkId: '4', status: 'unlocked' },
    { memberId: 'a', chunkId: '5', status: 'invalid' },
    { memberId: 'removed', chunkId: '9', status: 'locked' },
  ]);
  assert.deepEqual(projected.members[0].unlocked, []);
  assert.deepEqual(projected.members[0].selected, ['3']);
  assert.deepEqual(projected.members[0].blacklisted, ['2']);
  assert.equal(projected.revision, state.revision); assert.equal(projected.history, state.history); assert.equal(projected.tasks, state.tasks);
  assert.equal(projected.members[1], second); assert.deepEqual(state, baseline);
});

test('command responses reuse retained fields only from their submitted revision', () => {
  const tasks = Object.freeze([{ id: 'saved-task' }]);
  const baseline = Object.freeze({ revision: 7, tasks, legacy: Object.freeze({ exact: 'archive' }), members: [] });
  const changed = { revision: 8, members: [{ id: 'member', selected: ['12341'] }] };
  const response = { state: changed, baseRevision: 7, unchangedFields: ['tasks', 'legacy'] };
  const merged = mergeCommandState(baseline, response);
  assert.deepEqual(merged, { ...changed, tasks, legacy: baseline.legacy });
  assert.equal(merged.tasks, tasks);
  assert.equal(mergeCommandState({ ...baseline, revision: 8 }, response), null);
  assert.equal(mergeCommandState(undefined, response), null);
  assert.equal(mergeCommandState(baseline, { state: changed }), changed);
  assert.equal(Object.hasOwn(changed, 'tasks'), false);
});

test('retained command fields reject unknown, missing or already supplied values', () => {
  const baseline = { revision: 1, tasks: [] };
  for (const unchangedFields of [['constructor'], ['members'], ['identityRegistry'], 'tasks']) {
    assert.throws(() => mergeCommandState(baseline, { state: { revision: 2 }, baseRevision: 1, unchangedFields }));
  }
  assert.throws(() => mergeCommandState(baseline, { state: { revision: 2, tasks: [] }, baseRevision: 1, unchangedFields: ['tasks'] }));
});


test('full responses and retained baselines cannot reintroduce migration archives', () => {
  const provenance = { dataset: { id: 'example' }, taskIdentityMigration: { archives: [{ large: true }], conversions: [{}], conflicts: [{}] } };
  const baseline = { revision: 1, provenance };
  const merged = mergeCommandState(baseline, { state: { revision: 2 }, baseRevision: 1, unchangedFields: ['provenance'] });
  assert.deepEqual(merged.provenance, { dataset: provenance.dataset });
  assert.equal(merged.revision, 2);
  assert.equal(provenance.taskIdentityMigration.archives.length, 1);
  assert.deepEqual(mergeCommandState(undefined, { state: baseline }).provenance, merged.provenance);
  assert.deepEqual(mergeCommandState(baseline, { state: { revision: 2, provenance: { dataset: { id: 'new' } } } }).provenance, { dataset: { id: 'new' } });
  assert.equal(mergeCommandState({ ...baseline, revision: 0 }, { state: { revision: 2 }, baseRevision: 1, unchangedFields: ['provenance'] }), null);
});

test('a chosen roll previews as an unlock that closes the roll, and only for a pending choice', () => {
  const member = { id: 'a', unlocked: ['1'], selected: ['5'], blacklisted: [], pendingRoll: ['4', '5'] };
  const state = { revision: 3, members: [member] }, baseline = structuredClone(state);
  const chosen = projectChunkState(state, [{ type: 'unlock-selection', memberId: 'a', chunkId: '5' }]).members[0];
  assert.deepEqual(chosen.unlocked, ['1', '5']); assert.deepEqual(chosen.pendingRoll, []); assert.deepEqual(chosen.selected, []);
  const stale = projectChunkState(state, [{ type: 'unlock-selection', memberId: 'a', chunkId: '9' }]).members[0];
  assert.deepEqual(stale.unlocked, ['1']); assert.deepEqual(stale.pendingRoll, ['4', '5']);
  const after = projectChunkState(state, [{ type: 'unlock-selection', memberId: 'a', chunkId: '4' }, { type: 'set-chunk', memberId: 'a', chunkId: '5', status: 'blacklisted' }]).members[0];
  assert.deepEqual(after.unlocked, ['1', '4']); assert.deepEqual(after.blacklisted, ['5'], 'a closed roll no longer shields its other choice');
  assert.deepEqual(projectChunkState(state, [{ type: 'cancel-roll', memberId: 'a', chunkId: '4', status: 'unlocked' }]).members[0].unlocked, ['1'], 'other commands are not chunk edits');
  assert.deepEqual(state, baseline);
});
