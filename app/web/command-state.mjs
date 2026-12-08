import { projectBrowserState } from './browser-state.mjs';

const retainedFields = new Set(['tasks', 'identityRegistry', 'legacy', 'provenance']);

/** Pending checks affect presentation only; commands still use acknowledged state. */
export function projectTaskState(state, changes) {
  if (!changes.length) return state;
  return { ...state, members: state.members.map(member => {
    const edits = changes.filter(change => change.memberId === member.id);
    if (!edits.length) return member;
    const taskStatus = { ...member.taskStatus };
    for (const edit of edits) {
      if (edit.type === 'clear-backlog') {
        const ids = edit.taskIds ?? Object.keys(taskStatus).filter(id => taskStatus[id]?.backlogged);
        for (const id of ids) {
          if (!taskStatus[id]?.backlogged) continue;
          const { backlogReason, ...rest } = taskStatus[id]; taskStatus[id] = { ...rest, backlogged: false };
        }
        continue;
      }
      if (edit.type && edit.type !== 'set-task-status') continue;
      const fields = Object.fromEntries(['challengeCompleted', 'backlogged', 'backlogReason', 'favorite', 'note'].filter(key => Object.hasOwn(edit, key)).map(key => [key, edit[key]]));
      taskStatus[edit.taskId] = { ...taskStatus[edit.taskId], ...fields };
    }
    return { ...member, taskStatus };
  }) };
}

/** Preview queued chunk edits without changing the saved revision or history. */
export function projectChunkState(state, changes) {
  if (!changes.length) return state;
  const members = state.members.map(member => {
    const edits = changes.filter(change => change.memberId === member.id);
    if (!edits.length) return member;
    const projected = { ...member };
    for (const field of ['unlocked', 'selected', 'blacklisted', 'pendingRoll']) projected[field] = [...member[field]];
    for (const edit of edits) {
      // Choosing a rolled chunk unlocks it and closes the roll; the server adds any manual neighbours.
      if (edit.type === 'unlock-selection') {
        if (!projected.pendingRoll.includes(edit.chunkId)) continue;
        for (const field of ['selected', 'blacklisted']) projected[field] = projected[field].filter(id => id !== edit.chunkId);
        if (!projected.unlocked.includes(edit.chunkId)) projected.unlocked.push(edit.chunkId);
        projected.pendingRoll = [];
        continue;
      }
      if (edit.type && edit.type !== 'set-chunk') continue;
      if (!['unlocked', 'selected', 'blacklisted', 'locked'].includes(edit.status) || projected.pendingRoll.includes(edit.chunkId)) continue;
      for (const field of ['unlocked', 'selected', 'blacklisted']) projected[field] = projected[field].filter(id => id !== edit.chunkId);
      if (edit.status !== 'locked') projected[edit.status].push(edit.chunkId);
    }
    return projected;
  });
  return { ...state, members };
}

/** A command may reuse large fields from the exact revision it changed. */
export function mergeCommandState(baseline, response) {
  if (!response.unchangedFields?.length) return projectBrowserState(response.state);
  if (!Array.isArray(response.unchangedFields)) throw new TypeError('Invalid unchanged command fields');
  if (!baseline || baseline.revision !== response.baseRevision) return null;
  const state = { ...response.state };
  for (const field of response.unchangedFields) {
    if (!retainedFields.has(field) || !Object.hasOwn(baseline, field) || Object.hasOwn(state, field)) {
      throw new TypeError('Invalid retained command field');
    }
    state[field] = baseline[field];
  }
  return projectBrowserState(state);
}
