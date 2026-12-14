import { projectMemberTaskFacts, resolveSavedTaskId } from '../tasks/migration.mjs';
import { createTaskFactsIndex as createIndex } from './progress-index.mjs';
export { goalProgress } from './progress-index.mjs';

/** Full authored identity resolution for server and direct calculations. */
export function createTaskFactsIndex(snapshot, activeMemberId, registry, options = {}) {
  return createIndex(snapshot, activeMemberId, registry, options, { projectMemberTaskFacts, resolveSavedTaskId });
}

/** Personal Active Tasks before transient search, sorting and display filters.
 * Use the same completion families and saved backlog for sandbox and unlocks. */
export function activeTaskRows(result, state, memberId, registry) {
  const rows = new Map((result.presentation?.tasks ?? result.tasks ?? []).map(task => [task.id, task]));
  // The sidebar also shows saved custom goals outside the engine catalogue.
  for (const task of state?.tasks ?? []) if (task.id.startsWith('custom:') && !rows.has(task.id)) {
    rows.set(task.id, result.tasks?.find(row => row.id === task.id) ?? { ...task, status: 'available' });
  }
  const facts = state ? createTaskFactsIndex(state, memberId, registry, { tasks: result.tasks,
    completionGroups: result.collectionPlanning?.completionGroups }) : null;
  const status = state?.members.find(row => row.id === memberId)?.taskStatus ?? {};
  return [...rows.values()]
    .filter(task => task.status === 'available' && !task.hidden && task.obligation !== false
      && !status[task.id]?.backlogged
      && !(facts ? facts.get(task.id, task.completionIds).group : task.challengeSatisfied || task.personalCompleted));
}
