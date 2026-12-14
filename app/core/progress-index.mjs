import { projectMemberTaskFacts, resolveSavedTaskId } from '../tasks/fact-projection.mjs';

/**
 * resolveSavedTaskId, remembered per registry object. Only for registries that
 * are never edited in place, such as the browser's display states: adopted
 * states reuse an unchanged registry object across revisions, so each saved
 * or task ID is resolved once rather than on every list render. String IDs and
 * categories are remembered; anything else is resolved directly.
 */
export function createSavedTaskIdResolver(resolve = resolveSavedTaskId) {
  const registries = new WeakMap();
  // Renders resolve thousands of IDs against one registry and category in a row.
  let lastRegistry, lastCategory, lastIds;
  function resolveRemembered(registry, id, category) {
    if (registry === null || typeof registry !== 'object' || typeof id !== 'string'
      || category !== undefined && typeof category !== 'string') return resolve(registry, id, category);
    let ids;
    if (registry === lastRegistry && category === lastCategory) ids = lastIds;
    else {
      let byCategory = registries.get(registry);
      if (!byCategory) { byCategory = new Map(); registries.set(registry, byCategory); }
      ids = byCategory.get(category);
      if (!ids) { ids = new Map(); byCategory.set(category, ids); }
      lastRegistry = registry; lastCategory = category; lastIds = ids;
    }
    let resolved = ids.get(id);
    if (resolved === undefined) { resolved = resolve(registry, id, category); ids.set(id, resolved); }
    return resolved;
  };
  return Object.assign(resolveRemembered, { immutableRegistry: true });
}

/** Index explicit challenge checks and actual personal completion separately.
 * Actual completion can satisfy an obligation without creating a checkmark or
 * copying personal quest/reward progress to another member. */
export function createTaskFactsIndex(snapshot, activeMemberId, registry, { tasks = [], completionGroups = {} } = {}, { projectMemberTaskFacts: projectFacts = projectMemberTaskFacts, resolveSavedTaskId: resolveId = resolveSavedTaskId } = {}) {
  const sourceSnapshot = snapshot;
  snapshot = { ...snapshot, members: snapshot.members.map(owner => projectFacts(snapshot, owner, tasks)) };
  if (!snapshot.members.some(owner => owner.id === activeMemberId)) throw new RangeError(`Unknown member: ${activeMemberId}.`);
  // Derived presentation rows are trusted read-only identities. They need not
  // be persisted before their first check; unrelated queries still fail closed.
  // Plain loops over the (often 20,000-row) lists: no spread or mapped copies.
  const identities = snapshot.identityRegistry, taskIds = new Set(), derivedGroups = new Map();
  for (const task of snapshot.tasks) taskIds.add(resolveId(identities, task.id));
  for (const task of tasks) taskIds.add(resolveId(identities, task.id));
  for (const task of tasks) if (typeof task.completionGroup === 'string') derivedGroups.set(resolveId(identities, task.id), task.completionGroup);
  const mode = registry.resolve(snapshot.rules)['tasks.completion'];
  const roster = snapshot.members.map(owner => owner.id).sort();
  const assignments = new Map();
  const registerAssignment = list => {
    for (let i = 0; i < list.length; i++) {
      const task = list[i];
      if (task.id.startsWith('custom:') || task.id.startsWith('rs3:task:custom:')) {
        assignments.set(resolveId(identities, task.id), (task.memberIds ?? roster).filter(id => roster.includes(id)).slice().sort());
      }
    }
  };
  registerAssignment(tasks);
  registerAssignment(snapshot.tasks);
  // Facts for a plain get(id), by the caller's unresolved ID, only when the
  // caller supplies an immutable-registry resolver: repeated reads of one row
  // (completed, then active filtering) return at once without risking stale
  // aliases if a server caller mutates the registry in place.
  // One-ID unassigned families (most rows) are keyed by that ID in singleFacts
  // instead of a JSON family key; their facts can only belong to that ID.
  const cacheUnresolved = resolveId?.immutableRegistry === true;
  const completedByTask = new Map(), familyFacts = new Map(), normalizedFamilies = new WeakMap(), plainFacts = cacheUnresolved ? new Map() : null, singleFacts = new Map();
  for (const owner of snapshot.members) {
    const satisfied = new Set([...(owner.completedTasks ?? []), ...Object.entries(owner.taskStatus ?? {}).filter(([, status]) => status.challengeCompleted === true).map(([id]) => id)]);
    for (const id of satisfied) {
      if (!taskIds.has(id)) continue;
      if (!completedByTask.has(id)) completedByTask.set(id, []);
      completedByTask.get(id).push(owner.id);
    }
  }
  for (const owners of completedByTask.values()) owners.sort();
  const member = snapshot.members.find(owner => owner.id === activeMemberId);
  const actualCompletions = new Set(member.completedTasks ?? []);
  return {
    state: sourceSnapshot, memberId: activeMemberId, registry,
    has(id) { return taskIds.has(resolveId(identities, id)); },
    get(id, completionIds) {
      const plainId = plainFacts && completionIds === undefined && typeof id === 'string' ? id : undefined;
      if (plainId !== undefined) { const known = plainFacts.get(plainId); if (known) return known; }
      id = resolveId(snapshot.identityRegistry, id);
      if (!taskIds.has(id)) throw new RangeError(`Unknown task: ${id}.`);
      if (completionIds === undefined && derivedGroups.has(id)) {
        const group = derivedGroups.get(id);
        if (!Object.hasOwn(completionGroups, group)) throw new RangeError(`Unknown completion group: ${group}.`);
        completionIds = completionGroups[group];
      }
      let family, key;
      if (completionIds !== undefined) {
        if (!Array.isArray(completionIds)) throw new TypeError('Completion family must contain task IDs.');
        let normalized = normalizedFamilies.get(completionIds);
        if (!normalized) {
          if (completionIds.some(value => typeof value !== 'string' || !value)) throw new TypeError('Completion family must contain task IDs.');
          const ids = [...new Set(completionIds.map(value => resolveId(snapshot.identityRegistry, value)))].sort();
          normalized = { ids, members: new Set(ids), key: JSON.stringify(ids) }; normalizedFamilies.set(completionIds, normalized);
        }
        if (normalized.members.has(id)) { family = normalized.ids; key = normalized.key; }
        else family = [...normalized.ids, id].sort();
      } else family = [id];
      const assignment = assignments.get(id), assigned = assignment ?? roster;
      // A one-ID unassigned family (most rows) can only hold this ID's facts:
      // keep them by ID rather than by a JSON family key.
      const single = family.length === 1 && assignment === undefined;
      let indexed;
      if (single) {
        const known = singleFacts.get(id);
        if (known) { if (plainId !== undefined) plainFacts.set(plainId, known); return known; }
      } else {
        key ??= JSON.stringify(family);
        if (assignment !== undefined) key += JSON.stringify(assigned);
        indexed = familyFacts.get(key);
        if (indexed?.tasks.has(id)) { const facts = indexed.tasks.get(id); if (plainId !== undefined) plainFacts.set(plainId, facts); return facts; }
      }
      const requiredBy = mode === 'personal' ? assigned.includes(activeMemberId) ? [activeMemberId] : [] : assigned;
      if (!indexed) {
        // A one-ID family's owners are already sorted; only duplicates need removing.
        const owners = family.length === 1 ? completedByTask.get(family[0]) : undefined;
        const completedBy = family.length === 1
          ? owners === undefined ? [] : owners.filter((owner, index) => (index === 0 || owners[index - 1] !== owner) && assigned.includes(owner))
          : [...new Set(family.flatMap(alias => completedByTask.get(alias) ?? []))].filter(owner => assigned.includes(owner)).sort();
        const group = mode === 'personal' ? completedBy.includes(activeMemberId) : mode === 'all' ? requiredBy.length > 0 && requiredBy.every(owner => completedBy.includes(owner)) : completedBy.length > 0;
        indexed = { completedBy, group, tasks: undefined };
        if (!single) { indexed.tasks = new Map(); familyFacts.set(key, indexed); }
      }
      const { completedBy, group } = indexed;
      const personal = assigned.includes(activeMemberId) && member.taskStatus?.[id]?.challengeCompleted === true;
      const actual = assigned.includes(activeMemberId) && actualCompletions.has(id);
      const facts = { personal, actual, group, completedBy, requiredBy };
      if (single) singleFacts.set(id, facts); else indexed.tasks.set(id, facts);
      if (plainId !== undefined) plainFacts.set(plainId, facts);
      return facts;
    },
  };
}

export function goalProgress(goals, facts) {
  const rows = new Map(goals.map(task => [task.id, task]));
  const completed = [...rows.values()].filter(task => facts.get(task.id, task.completionIds).group).length;
  return { completed, total: rows.size, percent: rows.size ? Math.round(completed / rows.size * 100) : 0 };
}
