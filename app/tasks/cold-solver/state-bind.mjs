// Raw-state binder: (pack names, synthetic group state, member) -> solver
// input blob. Reads only the raw state (member claims, group/member rules); no
// engine evaluation, no access oracle and no base-source oracle. Every access,
// territory, resource, base-source, obligation, Boosting and Multi Step fact is
// a gate inside the pack.
//
// Blob = Int32 header[12] | Int32 fire[0] | Int32 passive[header[8]] (skills: the focused member's
//        initial passive levels) | Uint8 litTrue[lits] | Uint8 baseHas[items] (all 0)
//        header[9..11]: the focused member's Slayer lock (level, Slayer skill index,
//        refreshSlayerLevel's uncapped level), all 0 without a lock
//        | pad to 8 | transport payload (header[7] = byte offset, 0 = none):
//          Int32 [mode, members, baselines, A, NB, R] | Float64 facts[members * A] (NaN unknown)
//          | Uint8 owned[members * NB] | Uint8 reward[members * R] (R = 0, or the task count when automatic)
//          | pad to 8 | per baseline: Int32 byteLength, pad to 8, blob
//        mode bits: 1 access.transport, 2 travel.automatic, 4 f2p, 8 roll.consumableTeleports, 16 access.shared rule,
//          32 shared access (partner connections evaluated: rule on and a partner owns chunks)
// Automatic transport appends one transport-off baseline blob per member (that
// member as focus): deriveAutomaticTransport's engine.evaluate(baselineState).
// Its facts start from automaticSeedFacts (explicit facts overridden by the
// member's own observed levels and quest completions, as deriveAutomaticTransport
// does) and reward[m * T + t] marks a task whose one-time reward counts as an
// item source for member m (a recorded completion with its own quest progress).
import { taskRuleEnabled, resolveTaskRules } from '../../tasks/rule-defaults.mjs';
import { compileRateCutoff } from '../../tasks/rates.mjs';
import { EARLY_TRAVEL_UNLOCKS_RULE, taskRuleCutoffDefaults, taskRuleDiagnostics } from '../../data/settings.mjs';
import { LK, HEADER_INTS } from './pack-format.mjs';
import { progressBelongsToMember, observedSkills } from '../../core/game-progress.mjs';
import { combatLevelFromSkills } from '../../core/combat-level.mjs';
import { personalFacts, personalFactLevels, validateTransportFacts } from '../../core/transport-access.mjs';
import { componentLocations } from '../../core/cache-surface.mjs';
import { hasGameplayMigration } from '../gameplay-compat.mjs';
import { personalQuestProgressBlocker } from '../../tasks/personal-quest-progress.mjs';
import { personalAlternativesBlocker } from '../../tasks/reviewed-supplies.mjs';
import { equipmentTaskIdentity } from '../../tasks/presentation.mjs';
import { itemMembershipBlocker } from '../../tasks/membership.mjs';
import { evaluateBossGate } from '../../tasks/boss-gates.mjs';
import { bossGates as bossGateData } from '../../data/boss-gates.mjs';
import { TRANSPORT_ROUTES } from '../../data/transport-routes.mjs';

/** Same rule resolution as evaluatePass (engine.mjs), including an unmigrated member's legacy map rules. */
export function resolveRules(state, memberId) {
  const member = state.members.find(m => m.id === memberId);
  const legacyMap = state.legacy?.maps?.[member.sourceMapId] ?? {};
  const rules = resolveTaskRules(!hasGameplayMigration(state, member) ? legacyMap.rules : {}, state.taskRules, member.taskRules);
  for (const { ruleId } of taskRuleDiagnostics(rules, { memberId })) {
    if (Object.hasOwn(taskRuleCutoffDefaults, ruleId)) rules[ruleId] = taskRuleCutoffDefaults[ruleId];
    else delete rules[ruleId];
  }
  const f2p = state.rules?.['content.f2p'] ?? true;
  rules.F2P = f2p;
  return { rules, f2p };
}

// The group skill guide rules (engine.mjs variantForRules) select a compiled
// catalogue variant with its own pack; they apply to every member alike.
/** engine.mjs variantForMember's Early Travel Unlocks choice for one member. */
export const earlyTravelVariant = (state, memberId) => {
  const { rules } = resolveRules(state, memberId);
  return rules[EARLY_TRAVEL_UNLOCKS_RULE] === true && taskRuleEnabled(rules, EARLY_TRAVEL_UNLOCKS_RULE);
};

const processingEnabled = (rules, name, fallback = false) => rules[name] === undefined ? fallback : ![false, 'false', 0].includes(rules[name]);
const nonEmpty = value => Array.isArray(value) ? value.length > 0 : value && typeof value === 'object' ? Object.keys(value).length > 0 : value != null && value !== false;

// Member fields the pack compiles as their empty/default value: a non-empty
// value is out of scope. transportFacts are bound for the catalogue's atoms;
// other keys cannot change any route.
export const PERSONAL_FIELDS = ['teleports', 'primaryOverrides', 'passiveLevels', 'maxLevels', 'xpChoices'];
// Personal controls the pack binds (controlValues), each with a strict shape
// check: a malformed or unknown entry is out of scope.
export const CONTROL_FIELDS = ['bossUnlocks', 'sourceBacklogs', 'sectionOverrides', 'areaOverrides', 'teleportOverrides', 'slayerLock'];
// Personal progress the pack binds (createPersonalBinder): recorded task
// completions, personal obtain records, observed skill levels and quest
// progress. taskStatus backlogs bind too; challenge completion is closure-neutral
// (evaluatePass challengeSatisfied is false; only the final overlay applies it).
export const BOUND_PERSONAL_FIELDS = ['completedTasks', 'obtainedEquipment', 'skillProgress', 'questProgress'];
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// Legacy (original-picker) map fields the closure reads. ALWAYS: read whether
// or not the member's gameplay migration ran (player-controls, xp-choices,
// access manualMonsters, engine manualItems), so any non-empty value is out of
// scope. UNMIGRATED: read only until hasGameplayMigration(state, member, field)
// holds (rules and manualSections; manualAreas and backloggedSources need
// schema 2). PRESENTATION: the task-check, backlog, pin, alternative and forced
// task records, read only by presentation, collection rows and migration, the
// same on both paths. Every other key of a map or its chunkinfo is unknown and
// out of scope, so a new reader cannot be bypassed silently.
const ALWAYS_CHUNKINFO = ['manualMonsters', 'manualEquipment', 'manualPrimary', 'passiveSkill', 'maxSkill', 'slayerLocked', 'assignedXpRewards'];
const UNMIGRATED_CHUNKINFO = [['manualSections'], ['manualAreas', 'areaOverrides'], ['backloggedSources', 'sourceBacklogs']];
const PRESENTATION_CHUNKINFO = ['checkedAllTasks', 'checkedChallenges', 'completedChallenges', 'backlog', 'favoriteTasks', 'altChallenges', 'manualTasks',
  // Original-picker UI caches/inputs never read by the task engine or closure.
  'activeTasks', 'possibleAreas', 'prevValueLevelInput'];
const CHUNKINFO_KEYS = new Set([...ALWAYS_CHUNKINFO, ...UNMIGRATED_CHUNKINFO.map(([field]) => field), ...PRESENTATION_CHUNKINFO]);
// The map branches the original-picker import keeps (core/state.mjs
// GAMEPLAY_KEYS). rules, chunkinfo and manualPrimary are checked below; the
// others are read by presentation, roll statistics, markers or import code.
const MAP_KEYS = new Set(['rules', 'chunkOrder', 'settings', 'chunkinfo', 'chunks', 'activeSubTabs', 'topbarSelection', 'manualPrimary',
  'recentFancyRollTime', 'recent', 'recentTime', 'randomLoot', 'chunkNotes', 'userTasks', 'friends', 'friendsAlt']);
// Top-level legacy branches the pack understands; any other non-empty one is out of scope.
const LEGACY_KEYS = new Set(['maps', 'gameplayMigration']);
// The marker tasks/migration.mjs writes (schema 2; schema 1 predates the
// per-owner lists). hasGameplayMigration reads schemaVersion and
// migratedMembers; any other shape or key is out of scope.
const MIGRATION_KEYS = new Set(['schemaVersion', 'progressAliasesVersion', 'migratedMembers', 'journalMigratedMembers', 'randomLootSources',
  'imported', 'unresolved', 'taskStatusProvenance', 'warnings', 'report']);
const ownerMarkers = value => Array.isArray(value) && value.every(entry => plainObject(entry)
  && typeof entry.memberId === 'string' && typeof entry.sourceMapId === 'string');
const migrationMarker = migration => plainObject(migration) && (migration.schemaVersion === 1 || migration.schemaVersion === 2)
  && Object.keys(migration).every(key => MIGRATION_KEYS.has(key))
  && (migration.schemaVersion === 1 && migration.migratedMembers === undefined || ownerMarkers(migration.migratedMembers))
  && (migration.journalMigratedMembers === undefined || ownerMarkers(migration.journalMigratedMembers))
  && (migration.progressAliasesVersion === undefined || Number.isSafeInteger(migration.progressAliasesVersion) && migration.progressAliasesVersion >= 0);
function legacyScopeProblems(state, problems) {
  const legacy = state.legacy;
  if (legacy === undefined || legacy === null) return;
  if (!plainObject(legacy)) { problems.push('legacy shape'); return; }
  for (const [key, value] of Object.entries(legacy)) if (!LEGACY_KEYS.has(key) && nonEmpty(value)) problems.push(`legacy.${key}`);
  const migration = legacy.gameplayMigration;
  if (migration !== undefined && migration !== null) {
    if (!migrationMarker(migration)) problems.push('legacy.gameplayMigration shape');
    // engine.mjs manualItems imports these as primary/manual item sources.
    else if (migration.randomLootSources !== undefined && migration.randomLootSources !== null
      && (!plainObject(migration.randomLootSources) || Object.values(migration.randomLootSources).some(nonEmpty))) problems.push('legacy.gameplayMigration.randomLootSources');
  }
  const maps = legacy.maps;
  if (maps === undefined || maps === null) return;
  if (!plainObject(maps)) { problems.push('legacy.maps shape'); return; }
  for (const member of state.members) {
    // Every reader indexes maps[member.sourceMapId], which coerces the key: a
    // null or absent sourceMapId reads maps.null or maps.undefined.
    const key = String(member.sourceMapId), map = maps[key], at = `${member.id} legacy.maps.${key}`;
    if (map === undefined || map === null) continue;
    if (!Object.hasOwn(maps, key) || !plainObject(map) || (map.chunkinfo !== undefined && map.chunkinfo !== null && !plainObject(map.chunkinfo))
      || (map.rules !== undefined && map.rules !== null && !plainObject(map.rules))) { problems.push(`${at} shape`); continue; }
    const chunkinfo = map.chunkinfo ?? {};
    for (const [field, value] of Object.entries(map)) if (!MAP_KEYS.has(field) && value !== undefined && value !== null) problems.push(`${at}.${field} (unknown)`);
    for (const [field, value] of Object.entries(chunkinfo)) if (!CHUNKINFO_KEYS.has(field) && value !== undefined && value !== null) problems.push(`${at}.chunkinfo.${field} (unknown)`);
    if (nonEmpty(map.manualPrimary)) problems.push(`${at}.manualPrimary`);
    for (const field of ALWAYS_CHUNKINFO) if (nonEmpty(chunkinfo[field])) problems.push(`${at}.chunkinfo.${field}`);
    const migrated = hasGameplayMigration(state, member);
    if (!migrated && nonEmpty(map.rules)) problems.push(`${at}.rules (unmigrated)`);
    for (const [field, migratedField] of UNMIGRATED_CHUNKINFO) if (nonEmpty(chunkinfo[field])
      && !(migratedField ? hasGameplayMigration(state, member, migratedField) : migrated)) problems.push(`${at}.chunkinfo.${field} (unmigrated)`);
  }
}
const denseStrings = value => {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i) || typeof value[i] !== 'string') return false;
  return true;
};
const optionalString = value => value === undefined || typeof value === 'string';
const validProvenance = entry => optionalString(entry.source) && optionalString(entry.memberId)
  && optionalString(entry.runescapeName) && optionalString(entry.fetchedAt);
const automaticTransport = state => state.rules?.['access.transport'] === true && state.rules?.['travel.automatic'] === true;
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
  'transportFacts', ...PERSONAL_FIELDS, ...CONTROL_FIELDS, ...BOUND_PERSONAL_FIELDS, ...CLOSURE_NEUTRAL_FIELDS,
  // Display-only fields the task engine never reads.
  'notes', 'journal', 'preferences', 'stickers', 'chunkColours', 'chunkColourNames', 'runescapeName', 'f2pMap']);

// Shapes the engine reads for each control field. A key the engine would
// ignore is still out of scope: an unknown boss gate id is not an unlock.
const BACKLOG_KINDS = new Set(['objects', 'npcs', 'monsters', 'shops', 'spawns', 'items']);
// Saved-state key rules (app/core/state.mjs propertyKey / section / teleport
// overrides): a key the saved state would refuse is out of scope even when
// the engine would ignore it, so malformed input never reaches the pack.
const UNSAFE_KEYS = new Set(['__proto__', 'prototype', 'constructor']);
const SECTION_KEY = /^[1-9]\d*-(?:0|[1-9]\d*)$/;
const savedKey = key => typeof key === 'string' && key.trim().length > 0 && !UNSAFE_KEYS.has(key);
const savedSectionKey = key => SECTION_KEY.test(key) && key.split('-').every(part => Number.isSafeInteger(Number(part)));
const OVERRIDE_KEY = { sectionOverrides: savedSectionKey, areaOverrides: savedKey, teleportOverrides: key => savedKey(key) && key.length <= 200 };
function controlScopeProblems(member, f2p, problems) {
  const at = field => `${member.id}.${field}`;
  const unlocks = member.bossUnlocks;
  if (unlocks !== undefined && unlocks !== null) {
    if (!plainObject(unlocks)) problems.push(`${at('bossUnlocks')} shape`);
    else for (const [id, value] of Object.entries(unlocks)) if (!bossGateById.has(id) || typeof value !== 'boolean') problems.push(`${at('bossUnlocks')}.${id} shape`);
  }
  // access.mjs reads sourceBacklogs[kind][name] for these lower-case kinds only.
  const backlogs = member.sourceBacklogs;
  if (backlogs !== undefined && backlogs !== null) {
    if (!plainObject(backlogs)) problems.push(`${at('sourceBacklogs')} shape`);
    else for (const [kind, names] of Object.entries(backlogs)) {
      if (!BACKLOG_KINDS.has(kind) || !plainObject(names) || Object.entries(names).some(([name, value]) => !savedKey(name) || typeof value !== 'boolean')) problems.push(`${at('sourceBacklogs')}.${kind} shape`);
    }
  }
  // Boolean dictionaries with saved-state keys; well-formed keys are then
  // checked against the pack (createPersonalBinder).
  for (const field of ['sectionOverrides', 'areaOverrides', 'teleportOverrides']) {
    const value = member[field];
    if (value === undefined || value === null) continue;
    if (!plainObject(value)) { problems.push(`${at(field)} shape`); continue; }
    if (field === 'teleportOverrides' && Object.keys(value).length > 512) problems.push(`${at(field)} size`);
    for (const [key, enabled] of Object.entries(value)) {
      if (!OVERRIDE_KEY[field](key)) problems.push(`${at(field)}.${key} key`);
      else if (typeof enabled !== 'boolean') problems.push(`${at(field)}.${key} shape`);
    }
  }
  // validateSlayerLock; resolvePlayerControls copies any own value but null
  // (the legacy slayerLocked record is out of scope, ALWAYS_CHUNKINFO).
  if (Object.hasOwn(member, 'slayerLock') && member.slayerLock !== null) {
    const lock = member.slayerLock;
    if (!plainObject(lock) || Object.keys(lock).some(key => !['level', 'monster', 'boss'].includes(key))
      || !Number.isSafeInteger(lock.level) || lock.level < 1 || lock.level > 120
      || ['monster', 'boss'].some(field => Object.hasOwn(lock, field) && (typeof lock[field] !== 'string' || !lock[field].trim()))) problems.push(`${at('slayerLock')} shape`);
  }
  // A false section override blocks walking, transport endpoints, territory and
  // unresolved candidates; a true one under F2P skips free-section checks.
  // Neither is compiled.
  for (const [key, enabled] of Object.entries(plainObject(member.sectionOverrides) ? member.sectionOverrides : {})) {
    if (!savedSectionKey(key)) continue;
    if (enabled === false) problems.push(`${at('sectionOverrides')}.${key} false (not compiled)`);
    else if (enabled === true && f2p) problems.push(`${at('sectionOverrides')}.${key} under F2P (not compiled)`);
  }
}

/** Out-of-scope inputs of the raw state; an empty list means the pack can solve it. */
export function stateScopeProblems(state, memberId, { maxMembers }) {
  const problems = [];
  if (!state.members.some(member => member.id === memberId)) problems.push(`unknown member ${memberId}`);
  if (state.members.length > maxMembers) problems.push(`${state.members.length} members > ${maxMembers} compiled slots`);
  legacyScopeProblems(state, problems);
  // Catalogue variants (engine.mjs variantForRules / variantForMember) each
  // carry their own pack, selected by the group skill guide rules and the
  // focused member's Early Travel Unlocks rule. An automatic-transport baseline
  // evaluates each partner with that partner's own variant, which this pack
  // models only when it is the same one.
  if (automaticTransport(state) && state.members.some(member => member.id === memberId)) {
    const focused = earlyTravelVariant(state, memberId);
    for (const member of state.members) if (member.id !== memberId && earlyTravelVariant(state, member.id) !== focused) {
      problems.push(`${member.id} taskRules.${EARLY_TRAVEL_UNLOCKS_RULE} differs from ${memberId} under automatic transport (another catalogue variant)`);
    }
  }
  if (state.provenance?.ownedCatalogue?.retiredIds?.length) problems.push('retired owned-catalogue ids');
  for (const member of state.members) {
    for (const [field, value] of Object.entries(member)) if (!COMPILED_MEMBER_FIELDS.has(field) && nonEmpty(value)) problems.push(`${member.id}.${field} (not compiled)`);
    for (const field of PERSONAL_FIELDS) if (nonEmpty(member[field])) problems.push(`${member.id}.${field}`);
    controlScopeProblems(member, state.rules?.['content.f2p'] ?? true, problems);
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

/** Membership test equal to `member.completedTasks?.includes(id)` for loops
 * over every task: Set.has and Array#includes both use SameValueZero. */
function completedTaskLookup(member) {
  const done = member?.completedTasks;
  if (!Array.isArray(done)) return id => done?.includes(id);
  const ids = new Set(done);
  return id => ids.has(id);
}

/**
 * deriveAutomaticTransport (core/automatic-transport.mjs) facts before its
 * baseline fills: the explicit facts, then the member's own observed levels
 * and quest completions, which override explicit values (personalFacts does
 * the reverse). The solver then fills unknown levels from the baseline's
 * training and items, coins and conditions from the baseline closure.
 * passiveLevels are out of scope (PERSONAL_FIELDS). Physical travel ignores
 * levels and quests, so the same facts serve both transport passes.
 */
export function automaticSeedFacts(state, member) {
  const explicit = member.transportFacts ?? {};
  const facts = Object.fromEntries(TRANSPORT_FIELDS.map(field => [field, { ...explicit[field] }]));
  const completed = completedTaskLookup(member);
  for (const [skill, observation] of Object.entries(member.skillProgress ?? {})) if (progressBelongsToMember(observation, member)
    && Number.isSafeInteger(observation.level) && observation.level >= 1) facts.levels[skill] = observation.level;
  for (const [id, observation] of Object.entries(member.questProgress ?? {})) if (progressBelongsToMember(observation, member)
    && completed(id)) facts.quests[observation.title] = true;
  for (const task of state.tasks ?? []) if (task.category === 'Quest' && completed(task.id)) {
    const observation = member.questProgress?.[task.id];
    if (!observation || progressBelongsToMember(observation, member)) facts.quests[task.label] = true;
  }
  return facts;
}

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
  // recordedEquipment: an equipment row is recorded by its obtain task's
  // completion or by hand. Only the pack's recorded names can bind.
  const equipmentRows = definitions.equipment ?? {};
  const recordedTask = names.recorded.map(name => Object.hasOwn(equipmentRows, name) ? equipmentTaskIdentity(name, equipmentRows[name]).id : undefined);
  // Tasks whose PERSONAL literal can be false besides a backlog.
  const personalTasks = compiled.filter(task => Object.hasOwn(task.record, 'PersonalQuestProgress') || task.personalAlternatives.length || task.completedDependencies.length);
  const tasksById = new Map();
  for (const task of compiled) tasksById.set(task.id, [...tasksById.get(task.id) ?? [], task]);
  // check(): an UnlocksArea task whose label a false area override names (via
  // the access index aliases, calculateAccess blockedAreas) is blocked.
  const { accessIndex } = roots;
  const areaTasks = compiled.filter(task => task.record.UnlocksArea);
  // Override keys the pack compiles or that cannot change the closure.
  const sectionKeys = new Set(names.controls.filter(([kind]) => kind === 'section-on').map(([, , id]) => id));
  const nodeIndexes = [accessIndex.nodes, accessIndex.retained?.nodes ?? new Map()];
  const routeIds = new Set([...TRANSPORT_ROUTES.routes ?? [], ...accessIndex.world.transportRoutes?.routes ?? []].map(route => route.id));
  // A true key naming no node, landing component or topology section only adds
  // a missing-location diagnostic (calculateAccess, surfaceReachability, reachableSections).
  const world = accessIndex.world;
  const inertSection = id => !nodeIndexes.some(nodes => nodes.has(id)) && !world.sectionTopology?.get(id.split('-')[0])?.has(id.split('-')[1])
    && !(world.cacheWalking ? componentLocations(world, id, { landing: true }) : []).length;
  const overrideProblems = (member, problems) => {
    const at = field => `${member.id}.${field}`;
    for (const [id, enabled] of Object.entries(member.sectionOverrides ?? {})) if (enabled === true && !sectionKeys.has(id) && !inertSection(id)) problems.push(`${at('sectionOverrides')}.${id} not compiled`);
    // calculateAccess adds any node a true area override names, not only areas.
    for (const [id, enabled] of Object.entries(member.areaOverrides ?? {})) if (enabled === true
      && nodeIndexes.some(nodes => nodes.has(id) && nodes.get(id).kind !== 'area')) problems.push(`${at('areaOverrides')}.${id} not an area`);
    // evaluateTransportRoutes applies an override only to a catalogue route.
    for (const id of Object.keys(member.teleportOverrides ?? {})) if (routeIds.has(id)) problems.push(`${at('teleportOverrides')}.${id} catalogue route (not compiled)`);
  };
  // Slayer lock (engine effectiveSlayerLock): releaseForTargets reads these maps.
  const code = definitions.codeItems ?? {}, slayerIndex = skills.indexOf('Slayer');
  const slayerLockOf = member => Object.hasOwn(member, 'slayerLock') && plainObject(member.slayerLock) ? member.slayerLock : null;
  let scoped = null;   // { state, memberId, f2p, bound } of the last in-scope check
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
    const blockedAreas = new Set(Object.entries(member.areaOverrides ?? {}).filter(([, enabled]) => enabled === false).map(([id]) => accessIndex.resolve(id)));
    if (blockedAreas.size) for (const task of areaTasks) if (blockedAreas.has(task.rawLabel)) personal[task.order] = 0;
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
    // evaluatePass passive levels (passive/max-level controls are out of scope)
    // under the locked Slayer cap; the solver lifts it on the lock's release.
    const caps = Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, Math.min(skillCaps[skill], f2p ? f2pCap(skill) : Infinity)]));
    const lock = slayerLockOf(member), unlockedSlayerCap = caps.Slayer;
    if (lock) caps.Slayer = Math.min(caps.Slayer, lock.level);
    const progress = observed(member);
    const passive = Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, 1]));
    for (const [skill, observation] of Object.entries(progress)) passive[skill] = Math.max(passive[skill], Math.min(observation.level, caps[skill]));
    if (lock) passive.Slayer = Math.max(passive.Slayer, Math.min(lock.level, caps.Slayer));
    for (const task of completedTasks) if (caps[task.category]) passive[task.category] = Math.max(passive[task.category], Math.min(task.level, caps[task.category]));
    passive.Combat = Math.max(passive.Combat, combatLevelFromSkills(passive, { f2p }));
    // refreshSlayerLevel's level under the unlocked cap, and releaseForTargets'
    // targets at or below the lock level (the pack checks their access). The
    // solver rejects any other combination: the locked passive Slayer level is
    // min(lock, cap) and the release level lies between it and the cap.
    const release = lock ? Math.min(unlockedSlayerCap, Math.max(1, progress.Slayer?.level ?? 1, lock.level, ...completedTasks.filter(task => task.category === 'Slayer').map(task => task.level))) : 0;
    const slayerTargets = new Set();
    if (lock) for (const [field, mapping] of [['monster', code.slayerTasks], ['boss', code.reaperTasks]]) for (const name of Object.keys(mapping?.[lock[field]] ?? {})) {
      if (definitions.slayerMonsters?.[name] === undefined || Number(definitions.slayerMonsters[name]) <= lock.level) slayerTargets.add(name);
    }
    return { completed, personal, recorded, passive: Int32Array.from(skills, skill => passive[skill]),
      passiveExact: skills.every(skill => Number.isSafeInteger(passive[skill]) && passive[skill] >= 1 && passive[skill] <= 1000)
        && (!lock || slayerIndex >= 0 && Number.isSafeInteger(release) && release <= 1000),
      lock: lock ? [lock.level, slayerIndex, release] : [0, 0, 0], slayerLock: lock, slayerTargets, progress, blockedAreas };
  }
  function scopeProblems(state, memberId) {
    const problems = [];
    if (!state.members.some(value => value.id === memberId)) return problems;
    const { f2p } = resolveRules(state, memberId);
    scoped = null;
    const bound = bind(state, memberId, f2p);
    const memberProblems = (id, binding) => {
      if (!binding.passiveExact) problems.push(`${id} passive levels are not integers`);
    };
    memberProblems(memberId, bound);
    for (const member of state.members) overrideProblems(member, problems);
    // Automatic transport solves every partner's transport-off baseline with
    // that partner as the focus (bindState), binding its own progress.
    if (automaticTransport(state)) for (const other of state.members) if (other.id !== memberId) {
      memberProblems(other.id, bind(state, other.id, resolveRules(state, other.id).f2p));
    }
    // Transport facts merged from personal progress (transport-access personalFacts).
    if (state.rules?.['access.transport'] === true) {
      let malformedTasks = state.tasks != null && !Array.isArray(state.tasks);
      if (!malformedTasks && Array.isArray(state.tasks)) {
        for (let i = 0; i < state.tasks.length; i++) {
          const task = state.tasks[i];
          if (!Object.hasOwn(state.tasks, i) || !task || typeof task !== 'object') { malformedTasks = true; break; }
        }
      }
      if (malformedTasks) problems.push('state.tasks shape');
      else for (const other of state.members) {
        let facts;
        // personalFacts quests are true or validated booleans, so only its levels
        // can fail here; project them without the saved-quest scan.
        try {
          const explicit = validateTransportFacts(other.transportFacts ?? {});
          facts = { levels: personalFactLevels(other, explicit), quests: explicit.quests };
        } catch { problems.push(`${other.id}.transportFacts invalid`); continue; }
        for (const field of ['levels', 'quests']) for (const [key, value] of Object.entries(facts[field] ?? {})) {
          if (typeof value !== 'boolean' && !(typeof value === 'number' && Number.isFinite(value))) problems.push(`${other.id} personal transport fact ${field}.${key}`);
        }
      }
    }
    // The solve that follows an in-scope check binds the same state.
    if (!problems.length) scoped = { state, memberId, f2p, bound };
    return problems;
  }
  // deriveAutomaticTransport counts a reward item source only for a task the
  // member recorded as completed, with no quest progress or its own.
  function rewardMask(member) {
    const mask = new Uint8Array(T);
    for (const id of new Set(member.completedTasks ?? [])) {
      const observation = member.questProgress?.[id];
      if (observation && !progressBelongsToMember(observation, member)) continue;
      for (const task of tasksById.get(id) ?? []) mask[task.order] = 1;
    }
    return mask;
  }
  return { bind, scopeProblems, rewardMask,
    retentionRoots: () => [recordedTask, personalTasks, tasksById, scoped],
    release: () => { scoped = null; } };
}

const bossGateById = new Map(bossGateData.map(gate => [gate.id, gate]));
const isMemberSlot = (value, maxMembers) => Number.isSafeInteger(value) && value >= 0 && value < maxMembers;
const isLevelText = value => typeof value === 'string' && value.length > 0 && Number.isFinite(Number(value)) && String(Number(value)) === value;
/**
 * Whether a names.controls descriptor is one controlValues can bind, with the
 * exact argument count, types and bounds pack-compiler.mjs control() emits. A
 * cached pack whose descriptors fail is a cache miss (solver.mjs decodePackEntry).
 */
export function validControlDescriptor(descriptor, maxMembers) {
  if (!Array.isArray(descriptor) || !descriptor.length) return false;
  for (let i = 0; i < descriptor.length; i++) if (!Object.hasOwn(descriptor, i)) return false;
  const [kind, ...args] = descriptor;
  switch (kind) {
    case 'boss-manual': return args.length === 1 && typeof args[0] === 'string' && bossGateById.has(args[0]);
    // The pack compiles a level gate only for a gate that is not locked.
    case 'boss-levels': return args.length === 1 && typeof args[0] === 'string' && bossGateById.has(args[0]) && bossGateById.get(args[0]).locked === undefined;
    case 'source-open': return args.length === 2 && BACKLOG_KINDS.has(args[0]) && typeof args[1] === 'string';
    case 'area-ok': case 'area-on': return args.length === 2 && isMemberSlot(args[0], maxMembers) && typeof args[1] === 'string';
    case 'area-unblocked': return args.length === 1 && typeof args[0] === 'string';
    case 'section-on': return args.length === 2 && isMemberSlot(args[0], maxMembers) && typeof args[1] === 'string' && /^\d+-\d+$/.test(args[1]);
    case 'slayer-free': return args.length === 0;
    case 'slayer-within': return args.length === 1 && isLevelText(args[0]);
    case 'slayer-target': return args.length === 1 && typeof args[0] === 'string';
    default: return false;
  }
}
/**
 * Personal control literals (pack-compiler.mjs control()): descriptor -> value
 * for the solve's member slots (slot 0 = focus).
 */
function controlValues(state, members, personal) {
  const focus = members[0];
  // evaluatePass gateLevels: the focus's own observed levels.
  const gateLevels = Object.fromEntries(Object.entries(personal.progress).map(([skill, observation]) => [skill, observation.level]));
  // Descriptors are validated plain arrays [kind, ...args] (validControls);
  // indexed reads avoid a rest-array allocation per control literal.
  return descriptor => {
    const kind = descriptor[0], arg0 = descriptor[1], arg1 = descriptor[2];
    switch (kind) {
      // evaluateBossGate: manual = unlocks[gate.id] === true; byLevels needs every level check.
      case 'boss-manual': return focus.bossUnlocks?.[arg0] === true;
      case 'boss-levels': return evaluateBossGate(bossGateById.get(arg0), gateLevels, {}, null).checks.every(check => check.met);
      // access.mjs merges member.sourceBacklogs over the (migrated, so empty) legacy backlogs.
      case 'source-open': return focus.sourceBacklogs?.[arg0]?.[arg1] !== true;
      // calculateAccess overridesFor of the slot member (an empty slot claims nothing).
      case 'area-ok': return members[arg0]?.areaOverrides?.[arg1] !== false;
      case 'area-on': return members[arg0]?.areaOverrides?.[arg1] === true;
      case 'area-unblocked': return !personal.blockedAreas.has(arg0);
      case 'section-on': return members[arg0]?.sectionOverrides?.[arg1] === true;
      // The focus's Slayer lock (createPersonalBinder bind).
      case 'slayer-free': return !personal.slayerLock;
      case 'slayer-within': return !personal.slayerLock || Number(arg0) <= personal.slayerLock.level;
      case 'slayer-target': return personal.slayerTargets.has(arg0);
      default: throw new Error(`bindState: unknown control ${kind}`);
    }
  };
}

const baseIndexCache = new WeakMap();
function baseIndexFor(bases) {
  let index = baseIndexCache.get(bases);
  if (!index) {
    index = new Map();
    for (let i = 0; i < bases.length; i++) index.set(bases[i], i);
    baseIndexCache.set(bases, index);
  }
  return index;
}

export function bindState(pack, names, state, memberId, personalBinder) {
  const D = pack.dim, NB = names.bases.length;
  const { rules, f2p } = resolveRules(state, memberId);
  const personal = personalBinder.bind(state, memberId, f2p);
  const members = slotMembers(state, memberId);
  const baseIndex = baseIndexFor(names.bases);
  const claimMask = new Uint8Array(members.length * NB);
  for (let m = 0; m < members.length; m++) {
    const unlocked = members[m].unlocked;
    if (!unlocked) continue;
    const baseOffset = m * NB;
    for (let i = 0; i < unlocked.length; i++) {
      const b = baseIndex.get(unlocked[i]);
      if (b !== undefined) claimMask[baseOffset + b] = 1;
    }
  }
  const shared = state.rules?.['access.shared'] !== false && state.members.some(owner => owner.id !== memberId && owner.unlocked?.length);
  const rare = compileRateCutoff(rules, 'rare'), primary = compileRateCutoff(rules, 'primary');
  const ruleValues = names.rules.map(([name, fallback]) => fallback === null ? taskRuleEnabled(rules, name) : taskRuleEnabled(rules, name, fallback));
  const rawValues = names.rawRules.map(([name, value, negate]) => (rules[name] === value) !== negate);
  const transport = state.rules?.['access.transport'] === true, automatic = transport && state.rules?.['travel.automatic'] === true;
  const controlOf = controlValues(state, members, personal);
  const controlCache = new Int8Array(names.controls.length).fill(-1);
  const rareCache = new Int8Array(names.probs.length).fill(-1);
  const primCache = new Int8Array(names.probs.length).fill(-1);
  const litTrue = new Uint8Array(D.lits);
  const litKind = pack.litKind, litArg = pack.litArg;
  const modeMask = f2p ? 1 : 2;
  const transportLits = automatic ? [] : null;
  for (let k = 0; k < D.lits; k++) {
    const arg = litArg[k];
    let v;
    switch (litKind[k]) {
      case LK.CLAIM: v = arg < claimMask.length && claimMask[arg] === 1; break;
      case LK.SHARED: v = arg === 0 ? shared : !shared; break;
      case LK.RULE: v = ruleValues[arg]; break;
      case LK.NOT_RULE: v = !ruleValues[arg]; break;
      case LK.RAWRULE: v = rawValues[arg]; break;
      case LK.MODE: v = (arg & modeMask) !== 0; break;
      case LK.RARE_CUT: {
        let c = rareCache[arg];
        if (c === -1) c = rareCache[arg] = rare(names.probs[arg] ?? NaN) ? 1 : 0;
        v = c === 1; break;
      }
      case LK.PRIM_CUT: {
        let c = primCache[arg];
        if (c === -1) c = primCache[arg] = primary(names.probs[arg] ?? NaN) ? 1 : 0;
        v = c === 1; break;
      }
      case LK.ADMITTED: case LK.MULTI_ADMITTED: v = false; break;
      case LK.TRANSPORT:
        if (transportLits) transportLits.push(k);
        v = arg === 0 ? !transport : transport; break;
      case LK.COMPLETED: v = personal.completed[arg] === 1; break;
      case LK.PERSONAL: v = personal.personal[arg] === 1; break;
      case LK.RECORDED: v = personal.recorded[arg] === 1; break;
      case LK.CONTROL: {
        let c = controlCache[arg];
        if (c === -1) c = controlCache[arg] = controlOf(names.controls[arg]) ? 1 : 0;
        v = c === 1; break;
      }
      default: throw new Error(`bindState: literal kind ${litKind[k]} is not a raw-state literal`);
    }
    litTrue[k] = v ? 1 : 0;
  }
  // Transport payload.
  const align = n => (n + 7) & ~7;
  const S = personal.passive.length, litAt = (HEADER_INTS + S) * 4;
  const core = litAt + D.lits + D.items;
  const highestLevel = processingEnabled(rules, 'Highest Level') ? 1 : 0;
  const multiStep = processingEnabled(rules, 'Multi Step Processing') ? 1 : 0;
  const farmingPrimary = processingEnabled(rules, 'Farming Primary') ? 1 : 0;
  let payload = null;
  if (transport) {
    const atoms = names.transportAtoms, A = atoms.length, M = members.length;
    const R = automatic ? personal.completed.length : 0;
    const facts = new Float64Array(M * A).fill(NaN), owned = claimMask, reward = new Uint8Array(M * R);
    members.forEach((member, m) => {
      const merged = automatic ? automaticSeedFacts(state, member) : personalFacts(state, member);
      if (automatic) reward.set(personalBinder.rewardMask(member), m * R);
      atoms.forEach(([field, key], a) => {
        if (field === MEMBERSHIP_FIELD) return;
        const x = merged[TRANSPORT_FIELDS[field]]?.[key];
        if (x !== undefined) facts[m * A + a] = x === true ? 1 : x === false ? 0 : x;
      });
    });
    const baselineState = automatic ? { ...state, rules: { ...state.rules, 'travel.automatic': false, 'access.transport': false } } : null;
    const baselines = automatic ? members.map(member => {
      if (member.id === memberId) {
        // The focused member's transport-off baseline differs only on LK.TRANSPORT literals.
        const baseBlob = new ArrayBuffer(core + 8);
        new Int32Array(baseBlob, 0, HEADER_INTS).set([f2p ? 1 : 0, highestLevel, multiStep, farmingPrimary, 0, D.lits, D.items, 0, S, ...personal.lock]);
        new Int32Array(baseBlob, HEADER_INTS * 4, S).set(personal.passive);
        const baseBytes = new Uint8Array(baseBlob);
        baseBytes.set(litTrue, litAt);
        for (let i = 0; i < transportLits.length; i++) {
          const k = transportLits[i];
          baseBytes[litAt + k] = litArg[k] === 0 ? 1 : 0;
        }
        return baseBytes;
      }
      return bindState(pack, names, baselineState, member.id, personalBinder);
    }) : [];
    const mode = 1 | (automatic ? 2 : 0) | (state.rules?.['content.f2p'] !== false ? 4 : 0) | (state.rules?.['roll.consumableTeleports'] === true ? 8 : 0)
      | (state.rules?.['access.shared'] !== false ? 16 : 0) | (shared ? 32 : 0);
    const head = 24, factsAt = head, ownedAt = factsAt + facts.byteLength, rewardAt = ownedAt + owned.byteLength;
    let size = align(rewardAt + reward.byteLength);
    const at = baselines.map(b => { const start = size; size = align(start + 8 + b.length); return start; });
    payload = new Uint8Array(size);
    new Int32Array(payload.buffer, 0, 6).set([mode, M, baselines.length, A, NB, R]);
    new Float64Array(payload.buffer, factsAt, facts.length).set(facts);
    payload.set(owned, ownedAt);
    payload.set(reward, rewardAt);
    baselines.forEach((b, k) => { new Int32Array(payload.buffer, at[k], 1)[0] = b.length; payload.set(b, at[k] + 8); });
  }
  const blob = new ArrayBuffer(payload ? align(core) + payload.length : core + 8);
  new Int32Array(blob, 0, HEADER_INTS).set([f2p ? 1 : 0, highestLevel, multiStep,
    farmingPrimary, 0, D.lits, D.items, payload ? align(core) : 0, S, ...personal.lock]);
  new Int32Array(blob, HEADER_INTS * 4, S).set(personal.passive);
  const bytes = new Uint8Array(blob);
  bytes.set(litTrue, litAt);
  if (payload) bytes.set(payload, align(core));
  return bytes;
}
