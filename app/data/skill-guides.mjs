import { datasetJSON, selectedDataset } from "../dataset-runtime.mjs";
const evidence = await datasetJSON("app/data/skill-guides.2026-10-08.v1.json");

export { SKILL_GUIDE_TASKS_RULE, SKILL_GUIDE_MILESTONES_RULE, SKILL_GUIDE_CORRECTIONS_RULE } from './skill-guide-rules.mjs';
// Preserve the original evidence for reproducible October comparisons.
export const archivedSkillGuideCatalogue = evidence;
// Compact companions can share the legacy dataset ID while supplying only
// entries and generated tasks. Only the reviewed guide has these struct IDs.
export const skillGuideCatalogue = selectedDataset.id === 'duo-legacy'
  && evidence.schemaVersion === 1 && evidence.version === '2026-10-08.v1'
  ? decemberGuide(evidence) : evidence;

function decemberGuide(base) {
  const levels = new Map();
  for (const [level, ...ids] of [
    [1, 5818, 15468, 7310, 7312, 7317], [10, 5825, 38659, 38660, 15469, 29983, 44547],
    [12, 26448, 28877, 28878], [20, 5828, 5829, 5831, 15470, 18799, 18800],
    [30, 5832, 5834, 5835, 5836, 5837], [40, 14525, 15445, 15446, 15447, 15448, 38667],
    [50, 38681, 38682, 38683, 38685, 38686], [60, 6522, 15492], [62, 6689], [68, 6693],
    [70, 24282], [75, 6697, 30488], [92, 29445], [95, 37602], [99, 42871],
  ]) for (const id of ids) levels.set(id, level);
  const entries = base.entries.filter(row => ![15408, 38958].includes(row.structId)).map(row => {
    const id = row.structId;
    if (id === 6547) return { ...row, levelUpText: '' };
    if (!levels.has(id)) return row;
    return { ...row, level: levels.get(id), ...(id === 6522 ? { members: true } : {}),
      ...(id === 30488 ? { levelUpText: 'Also requires 110 Combat and completion of Unwelcome Guests.' } : {}) };
  });
  const hides = ['Leather', 'Hard leather', 'Green dragon leather', 'Blue dragon leather',
    'Red dragon leather', 'Black dragon leather', 'Royal dragon leather', 'Undead dragon leather'];
  for (const [index, name] of hides.entries()) {
    const structId = 53758 + index;
    entries.push({ id: 'cache:struct:' + structId + ':skill:11', structId, skillId: 11, skill: 'Crafting',
      name, activity: name, order: index + 2, level: 1, members: index >= 4, category: { id: 9, name: 'Other' },
      requirementText: '', levelUpText: '', milestone: false, linkedIds: [], unknowns: [], item: null,
      source: { major: 22, minor: Math.floor(structId / 32), subid: structId % 32 } });
  }
  const skills = base.skills.map(skill => {
    const rows = entries.filter(row => row.skill === skill.name).sort((a, b) => a.level - b.level || a.order - b.order);
    return { ...skill, entryIds: rows.map(row => row.id) };
  });
  // The special attack *guide* row disappeared. The combat action remains.
  const actions = base.combat.actions.filter(row => row.id !== 14690).map(row => row.id === 52791
    ? { ...row, level: 18, levelOrigin: 'December 2nd Mega-Patch Notes, revision 37325537' } : row);
  const prior = base.combat.summary;
  const summary = { ...prior, actions: actions.length, perSkill: { ...prior.perSkill, Constitution: prior.perSkill.Constitution - 1 },
    families: { ...prior.families, 'ability-or-action': prior.families['ability-or-action'] - 1 },
    fieldCounts: { ...prior.fieldCounts, knownMembership: prior.fieldCounts.knownMembership - 1 } };
  return { ...base, entries, skills, combat: { ...base.combat, summary, actions }, reviewDate: '2026-12-03',
    limitations: [...base.limitations, 'Coverage and comparison counts refer to the archived October snapshot.'] };
}
const safeFields = new Set(['PickerId', 'Level', 'Primary', 'Category', 'Items', 'Objects', 'NPCs', 'Monsters', 'Chunks',
  'Skills', 'Tasks', 'Output', 'Description', 'NoBoost', 'Not F2P']);
const unsafe = new Set(['__proto__', 'prototype', 'constructor']);

/** Explicit reviewed selectors only. Guide item icons do not generate tasks.
 * The engine calls this overlay only after the OFF-by-default task switch is on.
 * Existing/custom labels survive, and generated identities remain stable. */
export function applySkillGuideTasks(definitions, { catalogue = skillGuideCatalogue, includeInformationalMilestones = true } = {}) {
  let result = definitions;
  const identities = new Set();
  const entries = new Map((catalogue.entries ?? []).map(entry => [entry.id, entry]));
  const existingIds = new Set(Object.values(definitions.challenges ?? {}).flatMap(tasks =>
    Object.values(tasks).map(record => record.PickerId).filter(Boolean)));
  for (const task of catalogue.generatedTasks ?? []) {
    if (!task || typeof task.category !== 'string' || typeof task.label !== 'string'
      || unsafe.has(task.category) || unsafe.has(task.label) || !task.record || !task.entryIds?.length
      || !task.selectorEvidence || !Object.keys(task.selectorEvidence).length) throw new TypeError('Generated guide task needs identity, entry IDs and reviewed selector evidence.');
    const record = task.record;
    if (!/^rs3:task:skill-guide:[a-z0-9:-]+$/.test(record.PickerId ?? '') || !Number.isSafeInteger(record.Level)
      || record.Level < 1 || record.Level > 120 || Object.keys(record).some(field => !safeFields.has(field))
      || record['Not F2P'] === true) throw new TypeError(`Invalid free guide task: ${task.label}`);
    if (identities.has(record.PickerId)) throw new TypeError(`Duplicate generated guide identity: ${record.PickerId}`);
    identities.add(record.PickerId);
    if (task.entryIds.some(id => !entries.has(id) || entries.get(id).skill !== task.category
      || entries.get(id).members !== false || entries.get(id).level !== record.Level)) throw new TypeError(`Unverified guide entry: ${task.label}`);
    if (!['Items', 'Objects', 'NPCs', 'Monsters', 'Chunks'].some(field => Array.isArray(record[field]) && record[field].length
      && record[field].every(value => typeof value === 'string' && value))) throw new TypeError(`Guide task needs an exact selector: ${task.label}`);
    for (const field of ['Items', 'Objects', 'NPCs', 'Monsters', 'Chunks']) if (record[field] !== undefined
      && (!Array.isArray(record[field]) || !record[field].every(value => typeof value === 'string' && value))) throw new TypeError(`Invalid guide selector: ${task.label}`);
    if (!includeInformationalMilestones && isInformationalSkillGuideMilestone(task)) continue;
    if (definitions.challenges?.[task.category]?.[task.label] || existingIds.has(record.PickerId)) continue;
    if (result === definitions) result = { ...definitions, challenges: { ...definitions.challenges } };
    result.challenges[task.category] = { ...result.challenges[task.category], [task.label]: structuredClone(record) };
  }
  return result;
}

/** A guide level threshold without an action output is information. Explicit
 * opt-in can make it a personal goal; ordinary guide additions cannot. */
export function isInformationalSkillGuideMilestone(task) {
  const record = task?.record ?? {};
  return (record.Category ?? []).includes('Skill guide unlock')
    && !['Output', 'Reward', 'Output Object', 'XpReward'].some(field => record[field] !== undefined);
}

/** Independently reviewed guide/method agreements. Metadata only; callers must
 * not treat these as new methods, rates, access grants or observed player XP. */
export function skillGuideBreakpoints(skill, { catalogue = skillGuideCatalogue, members = false } = {}) {
  return (catalogue.trainingBreakpoints ?? []).filter(row => row.skill === skill && (members || row.members === false))
    .map(row => structuredClone(row)).sort((left, right) => left.level - right.level);
}
