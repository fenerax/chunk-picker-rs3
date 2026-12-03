// Raw-state binder: (pack names, synthetic group state, member) -> solver
// input blob. Reads only the raw state (member claims, group/member rules); no
// engine evaluation, no access oracle and no base-source oracle. Every access,
// territory, resource, base-source, obligation, Boosting and Multi Step fact is
// a gate inside the pack.
//
// Blob = Int32 header[9] | Int32 fire[0] | Int32 passive[header[8]] (skills: the focused member's
//        initial passive levels) | Uint8 litTrue[lits] | Uint8 baseHas[items] (all 0)
//        | pad to 8 | transport payload (header[7] = byte offset, 0 = none):
//          Int32 [mode, members, baselines, A, NB, 0] | Float64 facts[members * A] (NaN unknown)
//          | Uint8 owned[members * NB] | pad to 8 | per baseline: Int32 byteLength, pad to 8, blob
//        mode bits: 1 access.transport, 2 travel.automatic, 4 f2p, 8 roll.consumableTeleports, 16 access.shared rule,
//          32 shared access (partner connections evaluated: rule on and a partner owns chunks)
// Automatic transport appends one transport-off baseline blob per member (that
// member as focus): deriveAutomaticTransport's engine.evaluate(baselineState).
import { taskRuleEnabled, resolveTaskRules } from '../../tasks/rule-defaults.mjs';
import { compileRateCutoff } from '../../tasks/rates.mjs';
import { SKILL_GUIDE_TASKS_RULE, SKILL_GUIDE_MILESTONES_RULE, SKILL_GUIDE_CORRECTIONS_RULE } from '../../data/skill-guide-rules.mjs';
import { EARLY_TRAVEL_UNLOCKS_RULE, taskRuleCutoffDefaults, taskRuleDiagnostics } from '../../data/settings.mjs';
import { LK, HEADER_INTS } from './pack-format.mjs';
import { progressBelongsToMember, observedSkills } from '../../core/game-progress.mjs';
import { combatLevelFromSkills } from '../../core/combat-level.mjs';
import { personalFacts } from '../../core/transport-access.mjs';
import { personalQuestProgressBlocker } from '../../tasks/personal-quest-progress.mjs';
import { personalAlternativesBlocker } from '../../tasks/reviewed-supplies.mjs';
import { equipmentTaskIdentity } from '../../tasks/presentation.mjs';
import { itemMembershipBlocker } from '../../tasks/membership.mjs';
import { evaluateBossGates, closedBossMonsters, bossGearCatalogue, bestBossGear } from '../../tasks/boss-gates.mjs';
import { bossGates as bossGateData } from '../../data/boss-gates.mjs';

/** Same rule resolution as evaluatePass for non-migrated states. */
export function resolveRules(state, memberId) {
  const member = state.members.find(m => m.id === memberId);
  const rules = resolveTaskRules({}, state.taskRules, member.taskRules);
  for (const { ruleId } of taskRuleDiagnostics(rules, { memberId })) {
    if (Object.hasOwn(taskRuleCutoffDefaults, ruleId)) rules[ruleId] = taskRuleCutoffDefaults[ruleId];
    else delete rules[ruleId];
  }
  const f2p = state.rules?.['content.f2p'] ?? true;
  rules.F2P = f2p;
  return { rules, f2p };
}

// Group rules that select another compiled catalogue variant (engine.mjs
// variantForRules). The pack is compiled from the default variant only.
export const VARIANT_GROUP_RULES = [SKILL_GUIDE_TASKS_RULE, SKILL_GUIDE_CORRECTIONS_RULE, SKILL_GUIDE_MILESTONES_RULE];

const processingEnabled = (rules, name, fallback = false) => rules[name] === undefined ? fallback : ![false, 'false', 0].includes(rules[name]);
const nonEmpty = value => Array.isArray(value) ? value.length > 0 : value && typeof value === 'object' ? Object.keys(value).length > 0 : value != null && value !== false;

// Member fields the pack compiles as their empty/default value: a non-empty
// value is out of scope. transportFacts are bound for the catalogue's atoms;
// other keys cannot change any route.
export const PERSONAL_FIELDS = ['teleports', 'teleportOverrides', 'sectionOverrides', 'sourceBacklogs',
  'areaOverrides', 'primaryOverrides', 'passiveLevels', 'maxLevels', 'slayerLock', 'xpChoices', 'bossUnlocks'];
// Personal progress the pack binds (createPersonalBinder): recorded task
// completions, personal obtain records, observed skill levels and quest
// progress. taskStatus backlogs bind too; challenge completion is closure-neutral
// (evaluatePass challengeSatisfied is false; only the final overlay applies it).
export const BOUND_PERSONAL_FIELDS = ['completedTasks', 'obtainedEquipment', 'skillProgress', 'questProgress'];
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const denseStrings = value => {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i) || typeof value[i] !== 'string') return false;
  return true;
};
const optionalString = value => value === undefined || typeof value === 'string';
const validProvenance = entry => optionalString(entry.source) && optionalString(entry.memberId)
  && optionalString(entry.runescapeName) && optionalString(entry.fetchedAt);
const hasPersonalProgress = member => BOUND_PERSONAL_FIELDS.some(field => nonEmpty(member[field]))
  || Object.values(member.taskStatus ?? {}).some(status => status?.backlogged === true);
// Personal fields the task engine's closure never reads, so any value leaves
// the processing closure unchanged. Achievement and item progress, and the
// RuneMetrics and original-picker sync records, are read only by the browser
// and import code (app/core/state.mjs, app/web, app/integrations). Saved task
// alternatives only choose which presented row of a completion group is shown
// (presentation.mjs); fact-projection.mjs canonicalizes them without touching
// completedTasks or taskStatus, and evaluatePass never reads them.
export const CLOSURE_NEUTRAL_FIELDS = ['achievementProgress', 'itemProgress', 'runeMetricsSync', 'originalPickerSync', 'taskAlternatives'];

// Member fields the pack reads (claims, rules) or checks above. Any other
// non-empty member field is out of scope, so a new member input falls back to
// the JS engine instead of being silently ignored.
const COMPILED_MEMBER_FIELDS = new Set(['id', 'name', 'sourceMapId', 'unlocked', 'selected', 'pendingRoll', 'blacklisted', 'taskRules', 'taskStatus',
  'transportFacts', ...PERSONAL_FIELDS, ...BOUND_PERSONAL_FIELDS, ...CLOSURE_NEUTRAL_FIELDS,
  // Display-only fields the task engine never reads.
  'notes', 'journal', 'preferences', 'stickers', 'chunkColours', 'chunkColourNames', 'runescapeName', 'f2pMap']);

/** Out-of-scope inputs of the raw state; an empty list means the pack can solve it. */
export function stateScopeProblems(state, memberId, { maxMembers }) {
  const problems = [];
  if (!state.members.some(member => member.id === memberId)) problems.push(`unknown member ${memberId}`);
  if (state.members.length > maxMembers) problems.push(`${state.members.length} members > ${maxMembers} compiled slots`);
  if (state.legacy !== undefined && state.legacy !== null) {
    if (typeof state.legacy !== 'object' || Array.isArray(state.legacy)) problems.push('legacy shape');
    else for (const [key, value] of Object.entries(state.legacy)) if (nonEmpty(value)) problems.push(`legacy.${key}`);
  }
  // Catalogue variants (engine.mjs variantForRules / variantForMember): skill
  // guide tasks, corrections and milestones, and the focused member's resolved
  // Early Travel Unlocks rule.
  for (const rule of VARIANT_GROUP_RULES) if (state.rules?.[rule] === true) problems.push(`rules.${rule} (catalogue variant is not compiled)`);
  if (state.members.some(member => member.id === memberId) && !state.legacy?.maps?.[state.members.find(member => member.id === memberId).sourceMapId]) {
    const { rules } = resolveRules(state, memberId);
    if (rules[EARLY_TRAVEL_UNLOCKS_RULE] === true && taskRuleEnabled(rules, EARLY_TRAVEL_UNLOCKS_RULE)) problems.push(`taskRules.${EARLY_TRAVEL_UNLOCKS_RULE} (catalogue variant is not compiled)`);
  }
  if (state.provenance?.ownedCatalogue?.retiredIds?.length) problems.push('retired owned-catalogue ids');
  for (const member of state.members) {
    for (const [field, value] of Object.entries(member)) if (!COMPILED_MEMBER_FIELDS.has(field) && nonEmpty(value)) problems.push(`${member.id}.${field} (not compiled)`);
    for (const field of PERSONAL_FIELDS) if (nonEmpty(member[field])) problems.push(`${member.id}.${field}`);
    for (const field of ['completedTasks', 'obtainedEquipment']) if (member[field] !== undefined && member[field] !== null
      && !denseStrings(member[field])) problems.push(`${member.id}.${field} shape`);
    if (member.skillProgress !== undefined && member.skillProgress !== null) {
      if (!plainObject(member.skillProgress)) problems.push(`${member.id}.skillProgress shape`);
      else for (const [skill, entry] of Object.entries(member.skillProgress)) {
        if (!plainObject(entry) || !Number.isSafeInteger(entry.level) || entry.level < 1 || entry.level > 120
          || typeof entry.xp !== 'number' || !Number.isFinite(entry.xp) || entry.xp < 0
          || !validProvenance(entry)) problems.push(`${member.id}.skillProgress.${skill} shape`);
      }
    }
    if (member.questProgress !== undefined && member.questProgress !== null) {
      if (!plainObject(member.questProgress)) problems.push(`${member.id}.questProgress shape`);
      else for (const [id, entry] of Object.entries(member.questProgress)) {
        if (!plainObject(entry) || typeof entry.title !== 'string' || !entry.title.trim()
          || !validProvenance(entry)) problems.push(`${member.id}.questProgress.${id} shape`);
      }
    }
    if (member.taskStatus !== undefined && member.taskStatus !== null) {
      if (!plainObject(member.taskStatus)) problems.push(`${member.id}.taskStatus shape`);
      else for (const [id, entry] of Object.entries(member.taskStatus)) {
        if (!plainObject(entry)
          || (entry.backlogged !== undefined && typeof entry.backlogged !== 'boolean')
          || (entry.challengeCompleted !== undefined && typeof entry.challengeCompleted !== 'boolean')) {
          problems.push(`${member.id}.taskStatus.${id} shape`);
        }
      }
    }
    // deriveAutomaticTransport reads every member's progress and backlog through
    // its own baselines and renewable facts: not compiled.
    if (state.rules?.['access.transport'] === true && state.rules?.['travel.automatic'] === true && hasPersonalProgress(member)) problems.push(`${member.id} personal progress with automatic transport`);
    if (member.sourceMapId && state.legacy?.maps?.[member.sourceMapId]) problems.push(`${member.id}.sourceMapId`);
    const facts = member.transportFacts;
    if (facts !== undefined && (facts === null || typeof facts !== 'object' || Array.isArray(facts))) problems.push(`${member.id}.transportFacts shape`);
    else for (const [field, values] of Object.entries(facts ?? {})) {
      if (!TRANSPORT_FIELDS.includes(field) || !values || typeof values !== 'object' || Array.isArray(values)) { problems.push(`${member.id}.transportFacts.${field}`); continue; }
      for (const [key, value] of Object.entries(values)) if (typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) problems.push(`${member.id}.transportFacts.${field}.${key}`);
    }
  }
  return problems;
}

const TRANSPORT_FIELDS = ['levels', 'quests', 'items', 'currencies', 'conditions', 'confirmations'];
const MEMBERSHIP_FIELD = 6;

/** Members in compiled slot order: focused member first. */
const slotMembers = (state, memberId) => [state.members.find(m => m.id === memberId), ...state.members.filter(m => m.id !== memberId)];

/**
 * Focused-member personal progress for one engine variant. roots: compiled,
 * byId, unsupportedTasks, definitions, skillCaps, f2pCap, plainLabel (engine
 * coldSolverRoots); names: the pack's skills and recorded tables.
 * bind(state, memberId, f2p) -> completed / personal (Uint8 per task), recorded
 * (Uint8 per names.recorded), passive (Int32 per names.skills), mirroring
 * evaluatePass. scopeProblems lists the progress the pack cannot compile; a
 * proposal's solve reuses the binding its scope check computed.
 */
export function createPersonalBinder(roots, names) {
  const { compiled, byId, unsupportedTasks, definitions, skillCaps, f2pCap, plainLabel } = roots;
  if (!skillCaps || typeof f2pCap !== 'function' || typeof plainLabel !== 'function') throw new Error('personal binder: skill caps and labels are required');
  const T = compiled.length, skills = names.skills;
  if (skills.length !== Object.keys(skillCaps).length || skills.some((skill, s) => Object.keys(skillCaps)[s] !== skill)) throw new Error('personal binder: pack skills differ from the engine');
  const gearCatalogue = bossGearCatalogue(definitions.equipment);
  // recordedEquipment: an equipment row is recorded by its obtain task's
  // completion or by hand. Only the pack's recorded names can bind.
  const equipmentRows = definitions.equipment ?? {};
  const recordedTask = names.recorded.map(name => Object.hasOwn(equipmentRows, name) ? equipmentTaskIdentity(name, equipmentRows[name]).id : undefined);
  // Tasks whose PERSONAL literal can be false besides a backlog.
  const personalTasks = compiled.filter(task => Object.hasOwn(task.record, 'PersonalQuestProgress') || task.personalAlternatives.length || task.completedDependencies.length);
  const tasksById = new Map();
  for (const task of compiled) tasksById.set(task.id, [...tasksById.get(task.id) ?? [], task]);
  let scoped = null;   // { state, memberId, f2p, bound } of the last in-scope check
  const closedKey = gates => [...closedBossMonsters(gates).keys()].sort().join('\u0000');
  const staticClosed = closedKey(evaluateBossGates({}, {}, bossGateData, null));
  const observed = member => {
    const progress = {};
    for (const skill of observedSkills) {
      if (!Object.hasOwn(skillCaps, skill)) continue;
      const observation = member.skillProgress?.[skill];
      if (progressBelongsToMember(observation, member) && Number.isSafeInteger(observation.level) && observation.level >= 1 && observation.level <= 120
        && Number.isFinite(observation.xp) && observation.xp >= 0) progress[skill] = observation;
    }
    return progress;
  };
  function bind(state, memberId, f2p) {
    if (scoped && scoped.state === state && scoped.memberId === memberId && scoped.f2p === f2p) { const { bound } = scoped; scoped = null; return bound; }
    const member = state.members.find(value => value.id === memberId);
    const recordedCompleted = new Set(member.completedTasks ?? []);
    const completed = new Uint8Array(T), completedTasks = [];
    for (const id of recordedCompleted) for (const task of tasksById.get(id) ?? []) if (!unsupportedTasks.has(task)) { completed[task.order] = 1; completedTasks.push(task); }
    completedTasks.sort((left, right) => left.order - right.order);
    const completedTask = task => completed[task.order] === 1;
    const supported = new Set([...recordedCompleted].filter(id => byId.has(id) && completedTask(byId.get(id))));
    const quests = completedTasks.filter(task => task.category === 'Quest'
      && task.record.QuestPoints !== undefined && (!member.questProgress?.[task.id]
        || progressBelongsToMember(member.questProgress[task.id], member)))
      .flatMap(task => [task.record.BaseQuest, plainLabel(task.rawLabel).replace(/ Complete the quest$/, '')].filter(Boolean));
    const personal = new Uint8Array(T).fill(1);
    for (const [id, status] of Object.entries(member.taskStatus ?? {})) if (status?.backlogged === true) for (const task of tasksById.get(id) ?? []) personal[task.order] = 0;
    for (const task of personalTasks) {
      const record = task.record;
      const blocked = Object.hasOwn(record, 'PersonalQuestProgress') && personalQuestProgressBlocker(record.PersonalQuestProgress, quests)
        || personalAlternativesBlocker(task.personalAlternatives, quests, supported, id => byId.get(id)?.label ?? 'the entry confirmation')
        || task.completedDependencies.some(id => { const target = byId.get(id); return target && !completedTask(target); });
      if (blocked) personal[task.order] = 0;
    }
    const recorded = new Uint8Array(names.recorded.length);
    const manual = new Set(member.obtainedEquipment ?? []);
    if (recordedCompleted.size || manual.size) names.recorded.forEach((name, k) => {
      if (recordedTask[k] !== undefined && (recordedCompleted.has(recordedTask[k]) || manual.has(name)) && !itemMembershipBlocker(name, f2p, definitions)) recorded[k] = 1;
    });
    // evaluatePass passive levels (passive/max/Slayer-lock controls are out of scope).
    const caps = Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, Math.min(skillCaps[skill], f2p ? f2pCap(skill) : Infinity)]));
    const progress = observed(member);
    const passive = Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, 1]));
    for (const [skill, observation] of Object.entries(progress)) passive[skill] = Math.max(passive[skill], Math.min(observation.level, caps[skill]));
    for (const task of completedTasks) if (caps[task.category]) passive[task.category] = Math.max(passive[task.category], Math.min(task.level, caps[task.category]));
    passive.Combat = Math.max(passive.Combat, combatLevelFromSkills(passive, { f2p }));
    return { completed, personal, recorded, passive: Int32Array.from(skills, skill => passive[skill]),
      passiveExact: skills.every(skill => Number.isSafeInteger(passive[skill]) && passive[skill] >= 1 && passive[skill] <= 1000), progress };
  }
  function scopeProblems(state, memberId) {
    const problems = [];
    if (!state.members.some(value => value.id === memberId)) return problems;
    const { f2p } = resolveRules(state, memberId);
    scoped = null;
    const bound = bind(state, memberId, f2p);
    if (!bound.passiveExact) problems.push(`${memberId} passive levels are not integers`);
    // Boss gates open with observed levels and the best gettable gear. The pack
    // compiles the static closed set, so a gate the levels could open is out of scope.
    const levels = Object.fromEntries(Object.entries(bound.progress).map(([skill, observation]) => [skill, observation.level]));
    if (Object.keys(levels).length && closedKey(evaluateBossGates(levels, {}, bossGateData, bestBossGear(gearCatalogue, () => true))) !== staticClosed) {
      problems.push(`${memberId}.skillProgress can open a boss gate`);
    }
    // Transport facts merged from personal progress (transport-access personalFacts).
    if (state.rules?.['access.transport'] === true) for (const other of state.members) {
      let facts;
      try { facts = personalFacts(state, other); } catch { problems.push(`${other.id}.transportFacts invalid`); continue; }
      for (const field of ['levels', 'quests']) for (const [key, value] of Object.entries(facts[field] ?? {})) {
        if (typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) problems.push(`${other.id} personal transport fact ${field}.${key}`);
      }
    }
    // The solve that follows an in-scope check binds the same state.
    if (!problems.length) scoped = { state, memberId, f2p, bound };
    return problems;
  }
  return { bind, scopeProblems,
    retentionRoots: () => [gearCatalogue, recordedTask, personalTasks, tasksById, scoped],
    release: () => { scoped = null; } };
}

export function bindState(pack, names, state, memberId, personalBinder) {
  const D = pack.dim, NB = names.bases.length;
  const { rules, f2p } = resolveRules(state, memberId);
  const personal = personalBinder.bind(state, memberId, f2p);
  const members = slotMembers(state, memberId), claims = members.map(member => new Set(member.unlocked ?? []));
  const shared = state.rules?.['access.shared'] !== false && state.members.some(owner => owner.id !== memberId && owner.unlocked?.length);
  const rare = compileRateCutoff(rules, 'rare'), primary = compileRateCutoff(rules, 'primary');
  const ruleValues = names.rules.map(([name, fallback]) => fallback === null ? taskRuleEnabled(rules, name) : taskRuleEnabled(rules, name, fallback));
  const rawValues = names.rawRules.map(([name, value, negate]) => (rules[name] === value) !== negate);
  const transport = state.rules?.['access.transport'] === true, automatic = transport && state.rules?.['travel.automatic'] === true;
  const litTrue = new Uint8Array(D.lits);
  for (let k = 0; k < D.lits; k++) {
    const arg = pack.litArg[k];
    let v;
    switch (pack.litKind[k]) {
      case LK.CLAIM: { const m = Math.floor(arg / NB); v = m < claims.length && claims[m].has(names.bases[arg - m * NB]); break; }
      case LK.SHARED: v = arg === 0 ? shared : !shared; break;
      case LK.RULE: v = ruleValues[arg]; break;
      case LK.NOT_RULE: v = !ruleValues[arg]; break;
      case LK.RAWRULE: v = rawValues[arg]; break;
      case LK.MODE: v = (arg & (f2p ? 1 : 2)) !== 0; break;
      case LK.RARE_CUT: v = rare(names.probs[arg] ?? NaN); break;
      case LK.PRIM_CUT: v = primary(names.probs[arg] ?? NaN); break;
      case LK.ADMITTED: case LK.MULTI_ADMITTED: v = false; break;
      case LK.TRANSPORT: v = arg === 0 ? !transport : transport; break;
      case LK.COMPLETED: v = personal.completed[arg] === 1; break;
      case LK.PERSONAL: v = personal.personal[arg] === 1; break;
      case LK.RECORDED: v = personal.recorded[arg] === 1; break;
      default: throw new Error(`bindState: literal kind ${pack.litKind[k]} is not a raw-state literal`);
    }
    litTrue[k] = v ? 1 : 0;
  }
  // Transport payload.
  const align = n => (n + 7) & ~7;
  const S = personal.passive.length, litAt = (HEADER_INTS + S) * 4;
  const core = litAt + D.lits + D.items;
  let payload = null;
  if (transport) {
    const atoms = names.transportAtoms, A = atoms.length, M = members.length;
    const facts = new Float64Array(M * A).fill(NaN), owned = new Uint8Array(M * NB), baseIndex = new Map(names.bases.map((b, i) => [b, i]));
    members.forEach((member, m) => {
      const merged = personalFacts(state, member);
      atoms.forEach(([field, key], a) => {
        if (field === MEMBERSHIP_FIELD) return;
        const x = merged[TRANSPORT_FIELDS[field]]?.[key];
        if (x !== undefined) facts[m * A + a] = x === true ? 1 : x === false ? 0 : x;
      });
      for (const base of member.unlocked ?? []) { const b = baseIndex.get(base); if (b !== undefined) owned[m * NB + b] = 1; }
    });
    const baselines = automatic ? members.map(member => bindState(pack, names,
      { ...state, rules: { ...state.rules, 'travel.automatic': false, 'access.transport': false } }, member.id, personalBinder)) : [];
    const mode = 1 | (automatic ? 2 : 0) | (state.rules?.['content.f2p'] !== false ? 4 : 0) | (state.rules?.['roll.consumableTeleports'] === true ? 8 : 0)
      | (state.rules?.['access.shared'] !== false ? 16 : 0) | (shared ? 32 : 0);
    const head = 24, factsAt = head, ownedAt = factsAt + facts.byteLength;
    let size = align(ownedAt + owned.byteLength);
    const at = baselines.map(b => { const start = size; size = align(start + 8 + b.length); return start; });
    payload = new Uint8Array(size);
    new Int32Array(payload.buffer, 0, 6).set([mode, M, baselines.length, A, NB, 0]);
    new Float64Array(payload.buffer, factsAt, facts.length).set(facts);
    payload.set(owned, ownedAt);
    baselines.forEach((b, k) => { new Int32Array(payload.buffer, at[k], 1)[0] = b.length; payload.set(b, at[k] + 8); });
  }
  const blob = new ArrayBuffer(payload ? align(core) + payload.length : core + 8);
  new Int32Array(blob, 0, HEADER_INTS).set([f2p ? 1 : 0, processingEnabled(rules, 'Highest Level') ? 1 : 0, processingEnabled(rules, 'Multi Step Processing') ? 1 : 0,
    processingEnabled(rules, 'Farming Primary') ? 1 : 0, 0, D.lits, D.items, payload ? align(core) : 0, S]);
  new Int32Array(blob, HEADER_INTS * 4, S).set(personal.passive);
  const bytes = new Uint8Array(blob);
  bytes.set(litTrue, litAt);
  if (payload) bytes.set(payload, align(core));
  return bytes;
}
