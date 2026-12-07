import { identityValue } from '../tasks/identity-dictionary.mjs';
// These inputs belong to the transport-disabled task proof and the personal
// fact projection in automatic-transport.mjs. Keep this browser-compatible.
const memberFields = ['id', 'name', 'sourceMapId', 'unlocked', 'completedTasks', 'obtainedEquipment',
  'teleports', 'teleportOverrides', 'taskRules', 'sectionOverrides', 'sourceBacklogs',
  'areaOverrides', 'primaryOverrides', 'passiveLevels', 'maxLevels', 'slayerLock',
  'runescapeName', 'skillProgress', 'questProgress', 'transportFacts', 'xpChoices', 'bossUnlocks'];
const irrelevantRules = new Set(['roll.selected', 'roll.adjacent', 'roll.neighborMode',
  'roll.clearSelected', 'roll.walkable', 'roll.teleports', 'roll.teleportScope', 'tasks.completion']);
const pick = (value, fields) => Object.fromEntries(fields.filter(key => value?.[key] !== undefined).map(key => [key, value[key]]));
const targets = value => Array.isArray(value) ? value : typeof value === 'string' ? [value] : [];
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function identityInputs(state, completionSets) {
  const ids = new Set(state.members.flatMap(member => [...member.completedTasks ?? [],
    ...Object.entries(member.taskStatus ?? {}).filter(([, status]) => Object.hasOwn(status, 'backlogged')).map(([id]) => id)]));
  const registry = state.identityRegistry;
  // The proof resolves completion/backlog IDs without a category. Catalogue
  // aliases are fixed by the evaluator; saved aliases can add candidates, and
  // entry existence can admit a saved candidate or an otherwise unknown ID.
  // Entry labels/category/aliases and unrelated registrations are not read by
  // this uncategorized resolution. Task alternatives only select presentation.
  return (completionSets ? [...ids].sort() : [...ids]).map(id => {
    const aliases = identityValue(registry?.aliases, id), savedAliases = registry?.savedAliases?.[id];
    return [id, aliases, savedAliases, [...new Set([id, ...targets(aliases), ...targets(savedAliases)])]
      .map(target => [target, record(identityValue(registry?.entries, target))])];
  });
}

export function automaticTravelInputKey(state, transportFactsByMember) {
  return travelInputKey(state, transportFactsByMember, false);
}

/** The same inputs, with each member's completedTasks read as a set. Only the
 * automatic-transport baseline and fact caches may use it: the transport-
 * disabled proof and deriveAutomaticTransport read completions by membership
 * only (Sets, includes, catalogue-ordered solver binding). Re-completing a
 * completed task, or unticking and reticking one, reorders the saved array
 * without changing either result. Eligibility and How keys keep save order. */
export function automaticTravelCacheKey(state, transportFactsByMember) {
  return travelInputKey(state, transportFactsByMember, true);
}

function travelInputKey(state, transportFactsByMember, completionSets) {
  const completed = new Set(state.members.flatMap(member => member.completedTasks ?? []));
  // Preserve nested save order: legacy encoded keys can decode to the same
  // name, and alias/XP/source dictionaries can have meaningful precedence.
  return JSON.stringify({
    rules: Object.fromEntries(Object.entries(state.rules ?? {}).filter(([key]) => !irrelevantRules.has(key)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    taskRules: state.taskRules,
    members: state.members.map(member => ({ ...pick(member, memberFields),
      ...(completionSets && Array.isArray(member.completedTasks) ? { completedTasks: [...member.completedTasks].sort() } : {}),
      // Challenge ticks do not prove personal completion, supplies or training.
      // Backlogs do remove production methods, including explicit false aliases.
      taskStatus: Object.entries(member.taskStatus ?? {})
        .filter(([, status]) => Object.hasOwn(status, 'backlogged'))
        // Alias statuses merge in save order; canonical entries merge last.
        .map(([id, status]) => [id, status.backlogged]) })),
    legacy: state.legacy, gameplayMigration: state.gameplayMigration,
    identities: identityInputs(state, completionSets),
    quests: (state.tasks ?? []).filter(task => task.category === 'Quest' && completed.has(task.id)).map(task => pick(task, ['id', 'label'])),
    transportFactsByMember,
  });
}
