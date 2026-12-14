const PROFILE_ENABLED = process.env.RS3_PROFILE === '1';
const TRANSPORT_BASELINE = Symbol.for('rs3.transportBaseline');
// Every catalogue variant carries its own closure-solver pack (cache key per
// variant). The default variant is the one a worker's ready message reports.
const COLD_SOLVER_VARIANT = 'false:false:false:false', COLD_SOLVER_RECHECK_MS = 2000;
const COLD_SOLVER_VARIANT_KEY = /^(true|false):(true|false):(true|false):(true|false)$/;
const profile = PROFILE_ENABLED ? await import('../profile-spans.mjs') : undefined;
import { unknownDropContext, addUnknownDropWarnings } from './unknown-drop-warnings.mjs';
import { EARLY_TRAVEL_UNLOCKS_RULE, travelRewardKind, usefulTravelRecord, furnitureWorkbenches, nexusDestinationClauses, unlockLabel } from '../data/travel-reward-gates.mjs';
import { createHowCapture } from './how-proof.mjs';
import { eligibilityInputKey } from './eligibility-cache.mjs';
import { serialize, deserialize } from 'node:v8';
import { createDependencyMemo } from './dependency-memo.mjs';
import { retainedDataBytes } from './retained-data.mjs';
import { compileColdSolverPack, openColdSolver, encodePackEntry, decodePackEntry, validatePackBinary, solverModule, packCacheKey, precompileScopeProblems, ST, wasmSolverMode } from './cold-solver/solver.mjs';
import { boundedMemoryOption, serviceMemoryBudget } from '../service-memory-budget.mjs';
import { accessRetentionRoots, accessRetentionState, accessRetentionVersion, releaseAccessRetention } from './access.mjs';
import { hasResidentIdentities } from '../core/resident-copy.mjs';
import { datasetValue } from '../dataset-runtime.mjs';
import { prepareTaskDefinitions } from '../dataset-pipeline.mjs';
import { requireSelectedDataset } from '../dataset-runtime.mjs';
import { importedXpAllocations, xpChoiceAllocation } from '../core/xp-choices.mjs';
import { splitEffigyGate, buildAccessIndex, calculateAccess, collectBaseItemSources, baseItemSourceView, walkingConnections, copyAccess, copyMutableAccess } from './access.mjs';
import { decodeLegacyText, hasGameplayMigration, projectMemberTaskFacts } from './migration.mjs';
import { playerControlSkills, resolvePlayerControls } from '../core/player-controls.mjs';
import { progressBelongsToMember, observedSkills } from '../core/game-progress.mjs';
import { configureAutomaticTransport, registerAutomaticTransportEngineFactory, automaticTransportEnabled, hasUnledgeredAutomaticTransportCaches } from '../core/automatic-transport.mjs';
import { taskRuleCutoffDefaults, taskRuleDiagnostics } from '../data/settings.mjs';
import { parseDropRate, composeDropRates, compileRateCutoff, passesRateCutoff as evaluateRateCutoff, rateEvidence } from './rates.mjs';
import { evaluatePartnerConnections } from '../core/territory.mjs';
import { effectiveSectionOverrides } from '../core/rules.mjs';
import { createSurfaceEligibility } from '../core/cache-surface.mjs';
import { permanentTaskId, legacyTaskId, isPermanentId } from './identity.mjs';
import { relaxesAchievementDependency } from './achievements.mjs';
import { applyMetadataCorrections } from '../data/metadata-corrections.mjs';
import { applyRetainedTaskCorrections } from '../data/retained-task-corrections.mjs';
import { applyRetainedUnsupportedCorrections } from '../data/retained-unsupported-corrections.mjs';
import { applyCacheShops } from '../data/cache-shops.mjs';
import { applyEquipmentCorrections } from '../data/equipment-corrections.mjs';
import { applyArchaeologyTaskCorrections } from '../data/archaeology-task-corrections.mjs';
import { buildHouseStorageCatalogue, evaluateHouseStorage } from './house-storage.mjs';
import { SKILL_GUIDE_TASKS_RULE, SKILL_GUIDE_MILESTONES_RULE, SKILL_GUIDE_CORRECTIONS_RULE, applySkillGuideTasks, skillGuideCatalogue } from '../data/skill-guides.mjs';
import { applySkillguideCombatCorrections } from '../data/skillguide-combat-corrections.mjs';
import { sourceMembershipBlocker as evaluateSourceMembership, sourceMembershipRequiredItems } from '../data/source-membership.mjs';
import { membershipSourceBlocker, membershipSourcePolicies } from '../data/access-policy.mjs';
import { itemMembershipBlocker as evaluateItemMembership, taskItemMembershipBlockers } from './membership.mjs';
import { isProcessingSourceTask, processingSkills, selectProcessingSources } from './processing.mjs';
import { combatLevelFromSkills } from '../core/combat-level.mjs';
import { createEligibilityCache, createEligibilityBudget } from './eligibility-cache.mjs';
import { createObligationCache } from './obligation-cache.mjs';
import { recordedEquipment } from './recorded-equipment.mjs';
import { evaluateBossGates, closedBossMonsters, bossGearCatalogue, bestBossGear } from './boss-gates.mjs';
import { bossGates as bossGateData } from '../data/boss-gates.mjs';
import { applyDivinationTraining } from '../data/divination-training.mjs';
import { personalQuestProgressBlocker } from './personal-quest-progress.mjs';
import { resolveTaskRules, taskRuleEnabled } from './rule-defaults.mjs';
import { slayerUnlockGate, slayerUnlockTaskName } from '../data/slayer-unlock-gates.mjs';
import { evaluateSlayerUnlockGate } from './slayer-unlock-gates.mjs';
import { canTrainAllPortSkills } from '../data/port-skills.mjs';
import { withActivityTimingTags } from '../data/activity-timing.mjs';
import { withPortsScrollRule } from '../data/ports-scroll-rules.mjs';
import { compileDialogueSupply, dialogueSupplyBlocker, dialogueSupplyNote, dialoguePaymentText, compileFiniteRewards, finiteRewardPreview,
  compilePersonalAlternatives, personalAlternativesBlocker, compileSourceLocations, sourceLocationBlocker } from './reviewed-supplies.mjs';

// Authored implementation. Reference JSON is declarative input, never executable code.
export const taskId = permanentTaskId;
registerAutomaticTransportEngineFactory(createTaskEngine);
const locationSensitiveMembership = new Set(membershipSourcePolicies.filter(policy => Array.isArray(policy.locations))
  .map(policy => `${policy.kind}\u0000${policy.source}`));
const keyOf = (category, label) => `${category}\u0000${label}`;
export function plainLabel(value) {
  return String(value).replace(/~\|([^|]+)\|~/g, (_, text) => text.split('#')[0]).replace(/\*+$/g, '');
}
// Display context only: raw keys and plainLabel remain the identity inputs.
function displayTaskLabel(rawLabel, record) {
  if (!record.ClueTier || !record.ClueType) return plainLabel(rawLabel);
  const tier = String(record.ClueTier).trim().toLowerCase();
  const type = String(record.ClueType).trim().toLowerCase();
  const prefix = `${tier.charAt(0).toUpperCase()}${tier.slice(1)} ${type} clue ${type === 'scan' || type === 'compass' ? 'spot' : 'step'}`;
  // Map keys are image references; show the place named in the file, not the URL.
  const text = type === 'map' ? mapClueLocation(rawLabel) : plainLabel(rawLabel);
  return text ? `${prefix}: ${text}` : prefix;
}
// "…/Clue_scroll_(hard)_-_Observatory_map.png" names its place before "_map".
function mapClueLocation(rawLabel) {
  let file = String(rawLabel).split(/[?#]/)[0].split('/').pop();
  try { file = decodeURIComponent(file); } catch { return ''; }
  return /_-_(.+?)_map\.[a-z]+$/i.exec(file)?.[1].replace(/_/g, ' ').trim() ?? '';
}
const array = value => value == null ? [] : Array.isArray(value) ? value : [value];
// Share the iterator factory; each query supplies its own pure predicate.
function* ownProducerSources(candidates, qualifies) {
  for (const producer of candidates) if (qualifies(producer))
    yield { kind: producer.kind, name: producer.task.rawLabel, category: producer.task.category };
}
const on = taskRuleEnabled;
const F2P = datasetValue("app/tasks/engine.mjs#F2P");
const TWENTY = datasetValue("app/tasks/engine.mjs#TWENTY");
export const skillCaps = datasetValue("app/tasks/engine.mjs#skillCaps");
export const f2pCap = skill => TWENTY.has(skill) ? 20 : F2P.has(skill) ? skillCaps[skill] ?? 99 : 5;
const FIELD_ALIASES = { Priamry: 'Primary', primary: 'Primary', priority: 'Priority', level: 'Level', skills: 'Skills', Sklls: 'Skills', CHunks: 'Chunks', Itmems: 'Items', NotF2P: 'Not F2P', 'No Equip': 'Not Equip' };
const KNOWN = new Set(`Chunks Level Primary Priority Category Objects NoPet Skills Output Tasks Mix NPCs Monsters SkillsNeeded NoBoost Not F2P|Allow Virtual|Partial|Not Equip|Output Object|Shops|TotalVirtualLevelNeeded|Requirements|Categories|AllowMulti|Source|Hide drops|BaseQuest|Description|QuestPoints|Reward|XpReward|RuneScore|QuestPointsNeeded|KudosNeeded|ManualShow|CombatScore|CombatScoreNeeded|TotalLevelNeeded|Not Skiller|Label|AllowedSources|NonShop|Monster|Set|UnlocksArea|Sections|ConnectsSections|Kudos|ClueTier|ClueType|OutputVar`.split('|').flatMap((v, i) => i === 0 ? v.replace('Not F2P', 'Not_F2P').split(' ').map(x => x.replace('_', ' ')) : [v]));
KNOWN.add('Items');
KNOWN.add('PickerId');
KNOWN.add('RequirementAlternatives');
KNOWN.add('RequirementAlternativesDescription');
KNOWN.add('PersonalQuestProgress');
KNOWN.add('ManualChecks');
KNOWN.add('CompletedTasks');
KNOWN.add('DialogueSupply');
KNOWN.add('FiniteRewards');
KNOWN.add('PersonalRequirementAlternatives');
KNOWN.add('SourceLocations');
function compileManualChecks(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.some(reason => typeof reason !== 'string' || !reason.trim())) return null;
  return value.map(reason => reason.trim());
}
const pointRequirements = ['QuestPointsNeeded', 'KudosNeeded', 'CombatScoreNeeded', 'TotalLevelNeeded', 'TotalVirtualLevelNeeded'];
function compileRequirementAlternatives(value) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.length) return null;
  const clauses = [];
  for (const clause of value) {
    if (!clause || typeof clause !== 'object' || Array.isArray(clause) || !Object.keys(clause).length
      || Object.keys(clause).some(key => key !== 'Skills' && !pointRequirements.includes(key))) return null;
    const needs = Object.entries(clause.Skills ?? {});
    if (clause.Skills !== undefined && (!clause.Skills || typeof clause.Skills !== 'object' || Array.isArray(clause.Skills) || !needs.length)) return null;
    if (needs.some(([skill, level]) => !skillCaps[skill] || !Number.isSafeInteger(level) || level < 1)
      || pointRequirements.some(key => clause[key] !== undefined && (!Number.isSafeInteger(clause[key]) || clause[key] < 1))) return null;
    clauses.push({ needs, points: pointRequirements.filter(key => clause[key] !== undefined).map(key => [key, clause[key]]) });
  }
  return clauses;
}
for (const field of ['ManualNonProcessing', 'NeverShow', 'NoXp', 'AlwaysValid', 'Not Processing']) KNOWN.add(field);
const PROCESSING = datasetValue("app/tasks/engine.mjs#PROCESSING");
const MONSTER_TRAINING = datasetValue("app/tasks/engine.mjs#MONSTER_TRAINING");
const MAYBE_PRIMARY = datasetValue("app/tasks/engine.mjs#MAYBE_PRIMARY");
const PRESENTATION_RULES = datasetValue("app/tasks/engine.mjs#PRESENTATION_RULES");
const UNSUPPORTED_RULES = datasetValue("app/tasks/engine.mjs#UNSUPPORTED_RULES");
const canonicalSkills = new Map(Object.keys(skillCaps).map(name => [name.toLowerCase(), name]));
const unavailableCheck = Object.freeze([null]);
const availableCheck = Object.freeze([]);

function compileAlias(token, aliases, stripStars = true) {
  const clean = stripStars ? String(token).replace(/\*/g, '') : String(token);
  const match = /^(.*\[\+\])(?:x(\d+))?$/.exec(clean);
  let alternatives = match ? aliases?.[match[1]] : null;
  if (match && !alternatives) {
    const same = Object.keys(aliases ?? {}).filter(key => key.toLowerCase() === match[1].toLowerCase());
    if (same.length === 1) alternatives = aliases[same[0]];
  }
  return { token: String(token), displayLabel: plainLabel(token), clean, alternatives, alias: !!match, count: match?.[2] ? Number(match[2]) : 1 };
}
function normalize(record) {
  const result = { ...record };
  for (const [old, current] of Object.entries(FIELD_ALIASES)) if (record[old] !== undefined) {
    if (result[current] === undefined) result[current] = record[old];
    delete result[old];
  }
  return result;
}
function experienceLevel(xp, ceiling = 120) {
  let points = 0;
  for (let level = 1; level < ceiling; level++) {
    points += Math.floor(level + 300 * 2 ** (level / 7));
    if (Math.floor(points / 4) > xp) return level;
  }
  return ceiling;
}

/** Cache additions and combat corrections are independent, persisted opt-ins.
 * Explicit booleans force a preview scenario; omitted options read state.rules.
 * Separate compiled variants keep disabled outputs out of capability closure. */
export function createTaskEngine(definitions, options = {}) {
  const { dataset, reviewedOverlays = Boolean(dataset), skillGuideTasks, skillGuideMilestones, skillGuideCorrections, retainedTaskCorrections, retainedUnsupportedCorrections, divinationTraining, skillGuideCatalogue: catalogue = skillGuideCatalogue,
    skillGuideCorrectionOverlay = applySkillguideCombatCorrections,
    variantByteLimit = boundedMemoryOption(process.env.RS3_ENGINE_VARIANT_BYTES, serviceMemoryBudget().engineBytes), coldSolverCache, ...baseOptions } = options;
  if (variantByteLimit !== null && (!Number.isSafeInteger(variantByteLimit) || variantByteLimit < 0)) throw new TypeError('Invalid engine variant byte cap.');
  for (const [name, value] of Object.entries({ skillGuideTasks, skillGuideMilestones, skillGuideCorrections })) {
    if (value !== undefined && typeof value !== 'boolean') throw new TypeError(`${name} must be a boolean.`);
  }
  if (!definitions || typeof definitions.challenges !== 'object') throw new TypeError('Task definitions need challenges.');
  if (dataset) requireSelectedDataset(dataset);
  definitions = prepareTaskDefinitions(definitions, dataset, { ...baseOptions, reviewedOverlays, divinationTraining, retainedTaskCorrections, retainedUnsupportedCorrections });
  if (dataset) {
    for (const key of ['cacheWalking', 'cacheResources', 'cacheArchaeology', 'cacheShops']) baseOptions[key] ??= dataset.capabilities[key];
    baseOptions.dataset = dataset;
  }
  // Three guide switches and early travel give sixteen finite variants.
  // Eligibility backing stores and parsed graphs have separate byte owners.
  const eligibilityBudget = baseOptions.eligibilityBudget ?? createEligibilityBudget();
  const variants = new Map();
  const accessIndexes = [];
  const versions = new Map();
  let fixedRoots, fixedBytes = 0, retainedBytes = 0, evictions = 0, automaticTravelObserved = false;
  const sweepIndexes = () => {
    const live = new Set([...variants.values()].map(value => value.accessIndex()));
    for (let i = accessIndexes.length - 1; i >= 0; i--) if (!live.has(accessIndexes[i].index)) accessIndexes.splice(i, 1);
  };
  const forgetVariant = key => {
    const value = variants.get(key);
    value?.release(); variants.delete(key); versions.delete(value); evictions++; sweepIndexes();
  };
  const measureVariants = (extraRoots = []) => retainedDataBytes([...(fixedRoots ?? []), ...[...variants.values()].flatMap(value => value.retentionRoots()), ...extraRoots]) - fixedBytes;
  const trimVariants = () => {
    if (!fixedRoots) return;
    retainedBytes = measureVariants();
    // Optional closure solvers go first: dropping one only returns that
    // variant to JS discovery, while evicting a variant discards its graphs.
    if (variantByteLimit !== null && retainedBytes > variantByteLimit) {
      coldSolverAdmission.open = false;
      for (const value of variants.values()) if (value.releaseColdSolver('memory-cap')) retainedBytes = measureVariants();
    }
    while (variantByteLimit !== null && variants.size && retainedBytes > variantByteLimit) { forgetVariant(variants.keys().next().value); retainedBytes = measureVariants(); }
  };
  // A solver is admitted only if the variants still fit their cap with it.
  // The first time the cap binds, admission closes for this engine: variants
  // recreated after an eviction keep JS discovery instead of compiling the
  // pack again only to be refused or released.
  const coldSolverAdmission = {
    open: true, compiles: 0,
    admit(extraRoots = []) {
      if (this.open && (variantByteLimit === null || !fixedRoots || measureVariants(extraRoots) <= variantByteLimit)) return true;
      this.open = false;
      return false;
    },
  };
  // The closure pack is compiled from the default catalogue with a cache-surface
  // retained index and the built-in transport tables only.
  const coldSolverCapable = !!dataset && baseOptions.cacheWalking === true && !baseOptions.transportRoutes && !baseOptions.lodestones && !baseOptions.transportFactsByMember;
  let engine, baselineProvider, activeCancelled;
  const configureProviders = () => {
    if (!baselineProvider) return;
    for (const { index } of accessIndexes) {
      configureAutomaticTransport(index.world, baselineProvider);
      if (index.retained?.world) configureAutomaticTransport(index.retained.world, baselineProvider);
      if (index.retainedResourceWorld) configureAutomaticTransport(index.retainedResourceWorld, baselineProvider);
    }
  };
  const variant = (tasks, corrections, milestones, early = false) => {
    const key = `${tasks}:${corrections}:${milestones}:${early}`;
    if (!variants.has(key)) {
      let data = definitions;
      if (corrections) {
        data = skillGuideCorrectionOverlay(data);
        data = applyMetadataCorrections(data, { corrections: catalogue.metadataCorrections ?? [] });
      }
      if (tasks) data = applySkillGuideTasks(data, { catalogue, includeInformationalMilestones: milestones });
      const coldSolver = coldSolverCapable ? coldSolverAdmission : null;
      const coldSolverPack = coldSolver && coldSolverCache ? { cache: coldSolverCache, variant: key } : null;
      variants.set(key, createCompiledTaskEngine(data, { ...baseOptions, metadataCorrections: false, equipmentCorrections: false, eligibilityBudget, earlyTravelUnlocks: early, coldSolver, coldSolverPack }, accessIndexes, configureProviders));
      configureProviders();
    }
    const value = variants.get(key);
    variants.delete(key); variants.set(key, value);
    return value;
  };
  const variantForRules = (rules, early = false) => variant(skillGuideTasks ?? rules?.[SKILL_GUIDE_TASKS_RULE] === true,
    skillGuideCorrections ?? rules?.[SKILL_GUIDE_CORRECTIONS_RULE] === true,
    skillGuideMilestones ?? rules?.[SKILL_GUIDE_MILESTONES_RULE] === true, early);
  const variantForMember = (state, memberId) => {
    automaticTravelObserved ||= automaticTransportEnabled(state);
    const member = state.members.find(member => member.id === memberId);
    if (!member) throw new TypeError(`Unknown member: ${memberId}`);
    const legacy = state.legacy?.maps?.[member?.sourceMapId]?.rules;
    const rules = resolveTaskRules(!hasGameplayMigration(state, member) ? legacy : {}, state.taskRules, member.taskRules);
    for (const { ruleId } of taskRuleDiagnostics(rules)) delete rules[ruleId];
    return variantForRules(state.rules, rules[EARLY_TRAVEL_UNLOCKS_RULE] === true && taskRuleEnabled(rules, EARLY_TRAVEL_UNLOCKS_RULE));
  };
  const initial = variant(skillGuideTasks === true, skillGuideCorrections === true, skillGuideMilestones === true);
  // Source definitions and the public identity catalogue are permanent engine
  // inputs. Record their fixed charge separately from evictable parsed graphs.
  fixedRoots = [definitions, catalogue, initial.catalogue, baseOptions];
  fixedBytes = retainedDataBytes(fixedRoots);
  trimVariants();
  // Without a cap the walk only feeds retentionLedger(), which measures again
  // itself; with one, the cap is enforced after every operation that grew.
  const trimIfCapped = () => { if (variantByteLimit !== null) trimVariants(); };
  function use(compiled, operation) {
    let completed = false;
    try { const result = operation(compiled); completed = true; return result; }
    finally {
      const next = compiled.retentionState();
      const prev = versions.get(compiled);
      if (!completed || !prev || prev.structural !== next.structural) {
        versions.set(compiled, next); trimIfCapped();
        // Versions never keep an evicted engine alive.
        for (const key of versions.keys()) if (![...variants.values()].includes(key)) versions.delete(key);
      } else if (next.parsedRatesBytes !== prev.parsedRatesBytes || next.coldSolverBytes !== prev.coldSolverBytes) {
        // Parsed drop rates and the solver's linear memory only grow while the
        // structure is unchanged. Linear memory is one ArrayBuffer, charged at
        // 64 bytes plus its length, so its growth is an exact additive delta.
        const rates = next.parsedRatesBytes - prev.parsedRatesBytes, memory = next.coldSolverBytes - prev.coldSolverBytes;
        versions.set(compiled, next);
        if (rates >= 0 && memory >= 0) {
          retainedBytes += Math.ceil(rates / 8) * 8 + memory;
          if (variantByteLimit !== null && retainedBytes > variantByteLimit) trimVariants();
        } else trimIfCapped();
      }
    }
  }
  engine = Object.freeze({ datasetDigest: dataset?.digest, catalogue: initial.catalogue,
    prepare(rules) { automaticTravelObserved ||= rules?.['travel.automatic'] === true; return use(variantForRules(rules), compiled => compiled.prepare()); },
    retentionLedger() {
      if (variants.size > 16) throw new Error('Engine variant entry cap exceeded.');
      trimVariants();
      if (variantByteLimit !== null && retainedBytes > variantByteLimit) throw new Error('Engine variant byte cap exceeded.');
      const automaticGap = automaticTravelObserved || hasUnledgeredAutomaticTransportCaches(engine);
      return { owner: 'engine-variants', complete: variantByteLimit !== null && !automaticGap,
        blockers: automaticGap ? ['automatic-transport-baseline-derived-bytes-unledgered'] : [],
        dimensions: [{ unit: 'entries', used: variants.size, cap: 16, enforced: true },
          { unit: 'chargeBytes', used: fixedBytes + retainedBytes, cap: variantByteLimit === null ? null : fixedBytes + variantByteLimit, enforced: variantByteLimit !== null }],
        fixedInputBytes: fixedBytes, parsedBytes: retainedBytes, parsedByteLimit: variantByteLimit, evictions,
        keys: [...variants.keys()].sort(),
        accounting: 'Conservative explicit graph roots, deduplicated across variants and shared access indexes. Immutable source/catalogue charge is fixed at construction; parsed graphs and lazy indexes share an evictable cap. Eligibility backing is charged only by the worker cache.' };
    },
    /** Closure-solver status per resident variant (diagnostics and tests). */
    coldSolverState() {
      return { open: coldSolverAdmission.open, compiles: coldSolverAdmission.compiles,
        variants: Object.fromEntries([...variants].map(([key, value]) => [key, value.coldSolverState()])) };
    },
    /** True when cached mode would use a pack for this variant (default: the
     * default catalogue) that the configured cache lacks or cannot validate. */
    coldSolverPackMissing(variantKey = COLD_SOLVER_VARIANT) {
      if (wasmSolverMode() !== 'cached' || !coldSolverCache || !coldSolverCapable || !coldSolverAdmission.open) return false;
      if (!COLD_SOLVER_VARIANT_KEY.test(variantKey)) return false;
      const compiled = variants.get(variantKey);
      if (compiled) return compiled.coldSolverPackMissing();
      const key = packCacheKey(coldSolverCache.namespace, variantKey);
      if (!key) return false;
      let module;
      try { module = solverModule(); } catch { return false; }
      try {
        const bytes = coldSolverCache.get(key);
        const entry = bytes ? decodePackEntry(key, bytes) : undefined;
        return !entry || !validatePackBinary(entry, entry.taskIds.length, { module });
      } catch { return true; }
    },
    /** Resident variants whose cached-mode pack lookup missed (cheap: no cache read).
     * Workers report them so the scheduler publishes those packs. */
    coldSolverMissingVariants() {
      if (wasmSolverMode() !== 'cached' || !coldSolverCache || !coldSolverCapable || !coldSolverAdmission.open) return [];
      return [...variants].filter(([, compiled]) => compiled.coldSolverStatus() === 'missing').map(([key]) => key).sort();
    },
    /** Compiles one variant's pack (default: the default catalogue) into the
     * configured cache (scheduler pack publication). */
    publishColdSolverPack(variantKey = COLD_SOLVER_VARIANT) {
      if (!coldSolverCapable || !coldSolverCache || wasmSolverMode() === 'off') return { published: false, reason: 'unavailable' };
      const parsed = COLD_SOLVER_VARIANT_KEY.exec(String(variantKey));
      if (!parsed) return { published: false, reason: 'unknown-variant' };
      const [tasks, corrections, milestones, early] = parsed.slice(1).map(value => value === 'true');
      return use(variant(tasks, corrections, milestones, early), compiled => ({ ...compiled.publishColdSolverPack(), variant: variantKey }));
    },
    how(state, memberId, taskId, options) { return use(variantForMember(state, memberId), compiled => compiled.how(state, memberId, taskId, options)); },
    evaluate(state, memberId, evaluateOptions) {
      if (evaluateOptions?.cancelled?.()) throw createEvaluationCancelledError();
      const prevCancelled = activeCancelled;
      if (evaluateOptions?.cancelled) activeCancelled = evaluateOptions.cancelled;
      if (!evaluateOptions?.cancelled && activeCancelled) {
        evaluateOptions = evaluateOptions?.[TRANSPORT_BASELINE]
          ? Object.defineProperty({ ...evaluateOptions, cancelled: activeCancelled }, TRANSPORT_BASELINE, { value: true })
          : { ...evaluateOptions, cancelled: activeCancelled };
      }
      try { return use(variantForMember(state, memberId), compiled => compiled.evaluate(state, memberId, evaluateOptions)); }
      finally { activeCancelled = prevCancelled; }
    },
    eligibilityProofKey(state, memberId, evaluateOptions) {
      const compiled = variantForMember(state, memberId);
      const variantKey = [...variants].find(([, value]) => value === compiled)[0];
      return use(compiled, value => JSON.stringify([evaluateOptions?.eligibilityScope ?? null, variantKey, value.eligibilityProofKey(state, memberId, evaluateOptions)]));
    },
    exportEligibilityProof(key, maxBytes) {
      try { const [, variantKey, inputKey] = JSON.parse(key); return variants.get(variantKey)?.exportEligibilityProof(inputKey, maxBytes); }
      catch { /* Optional miss; exporting never compiles a variant. */ }
    },
    exportEligibilityProofChunk(key, maxBytes, offset, proofId) {
      try { const [, variantKey, inputKey] = JSON.parse(key); return variants.get(variantKey)?.exportEligibilityProofChunk(inputKey, maxBytes, offset, proofId); }
      catch { /* Optional resident-only miss. */ }
    },
    beginEligibilityImport(key, proof) {
      try { const [, variantKey, inputKey] = JSON.parse(key); return variants.get(variantKey)?.beginEligibilityImport(inputKey, proof); }
      catch { /* Optional admission miss. */ }
    },
    importEligibilityProof(key, proof) {
      try { const [, variantKey, inputKey] = JSON.parse(key); return variants.get(variantKey)?.importEligibilityProof(inputKey, proof) ?? false; }
      catch { return false; }
    } });
  baselineProvider = { definitions, engine };
  configureProviders();
  return engine;
}

const createEvaluationCancelledError = () => Object.assign(new Error('Task evaluation cancelled.'), { code: 'TASK_EVALUATION_CANCELLED' });

function createCompiledTaskEngine(definitions, { dataset, cacheWalking = false, cacheResources = false, resourceCatalogue, resourceSelectors,
  cacheArchaeology = false, archaeologyCatalogue, metadataCorrections = false, equipmentCorrections = false, cacheShops = false, shopCatalogue,
  lodestones, transportRoutes, transportFactsByMember, eligibilityBudget, earlyTravelUnlocks = false,
  projectionFast = true, ownedCatalogueSemantics = false, incrementalUnlocks = process.env.RS3_INCREMENTAL_UNLOCKS === '1', deferBookkeeping, coldSolver: coldSolverAdmission = null, coldSolverPack = null } = {}, accessIndexes = [], configureProviders = () => {}) {
  // On by default (IE1 phase 4: cold Preview + first repeat -1.7 s); RS3_FINAL_PROJECTION=0 always forces reference.
  projectionFast = projectionFast === true && process.env.RS3_FINAL_PROJECTION !== '0';
  if (!definitions || typeof definitions.challenges !== 'object') throw new TypeError('Task definitions need challenges.');
  definitions = applyCacheShops(definitions, { enabled: cacheShops, shops: shopCatalogue });
  if (metadataCorrections) definitions = applyMetadataCorrections(definitions);
  if (equipmentCorrections) definitions = applyEquipmentCorrections(definitions);
  definitions = applyArchaeologyTaskCorrections(definitions, { enabled: cacheArchaeology });
  // Guide variants change skill challenges, while the location graph and
  // resource projection often stay identical. Share that compiled index only
  // when every other definition branch and the access-relevant Nonskill branch
  // still has the exact same identity. Custom overlays remain independent.
  const accessBranches = Object.entries(definitions).filter(([key]) => key !== 'challenges');
  accessBranches.push(['challenges.Nonskill', definitions.challenges.Nonskill]);
  const environment = `${dataset?.digest ?? 'injected'}:${cacheWalking}:${cacheResources}:${cacheArchaeology}`;
  let accessIndex;
  const entrances = new Map();
  function prepareAccess() {
    if (accessIndex) return;
    accessIndex = accessIndexes.find(entry => entry.environment === environment && entry.branches.length === accessBranches.length
      && entry.branches.every(([key, value], index) => key === accessBranches[index][0] && value === accessBranches[index][1]))?.index;
    if (!accessIndex) {
      accessIndex = buildAccessIndex(definitions, { dataset, cacheWalking, cacheResources, resourceCatalogue, resourceSelectors,
        cacheArchaeology, archaeologyCatalogue, lodestones, transportRoutes, transportFactsByMember });
      accessIndexes.push({ branches: accessBranches, environment, index: accessIndex });
    }
    for (const [from, edges] of accessIndex.reverse) for (const edge of edges) {
      const list = entrances.get(edge.to) ?? [];
      if (!list.includes(from)) list.push(from);
      entrances.set(edge.to, list);
    }
    configureProviders();
  }
  const code = definitions.codeItems ?? {};
  const compiled = [], byKey = new Map(), compileDiagnostics = [];
  for (const [category, entries] of Object.entries(definitions.challenges)) for (const [rawLabel, rawRecord] of Object.entries(entries)) {
    const record = normalize(usefulTravelRecord(category, rawLabel, withPortsScrollRule(category, withActivityTimingTags(category, rawRecord, rawLabel), rawLabel), definitions, earlyTravelUnlocks));
    for (const field of ['Skills', 'SkillsNeeded', 'Requirements']) if (record[field]) {
      record[field] = Object.fromEntries(Object.entries(record[field]).map(([skill, level]) => {
        const canonical = canonicalSkills.get(skill.toLowerCase()) ?? (skill === 'Constituiton' ? 'Constitution' : skill);
        return [canonical, typeof level === 'string' && /^\d+$/.test(level) ? Number(level) : level];
      }));
    }
    for (const [name, value] of Object.entries(record.Tasks ?? {})) if (skillCaps[name] && typeof value === 'number') {
      record.Skills = { ...record.Skills, [name]: value };
      record.Tasks = { ...record.Tasks }; delete record.Tasks[name];
    }
    // Some reference records have exact task requirements at the record root.
    // Promote only an existing, category-qualified task; arbitrary keys stay hard gates.
    for (const [field, value] of Object.entries(record)) if (!KNOWN.has(field) && typeof value === 'string' && definitions.challenges[value]?.[field]) {
      record.Tasks = { ...record.Tasks, [field]: value }; delete record[field];
    }
    const unknown = Object.keys(record).filter(field => !KNOWN.has(field));
    const requirementAlternatives = compileRequirementAlternatives(record.RequirementAlternatives);
    if (requirementAlternatives === null) unknown.push('Invalid RequirementAlternatives');
    const manualChecks = compileManualChecks(record.ManualChecks);
    if (manualChecks === null) unknown.push('Invalid ManualChecks');
    const dialogueSupply = compileDialogueSupply(record.DialogueSupply);
    if (dialogueSupply === null) unknown.push('Invalid DialogueSupply');
    if (dialogueSupply && (!array(record.NPCs).length || array(record.NPCs).some(name => typeof name !== 'string' || !name.trim())
      || !array(record.Output).length || array(record.Output).some(name => typeof name !== 'string' || !name.trim()))) unknown.push('DialogueSupply needs an NPC and output');
    const finiteRewards = compileFiniteRewards(record.FiniteRewards, record);
    if (finiteRewards === null) unknown.push('Invalid FiniteRewards');
    const personalAlternatives = compilePersonalAlternatives(record.PersonalRequirementAlternatives);
    if (personalAlternatives === null) unknown.push('Invalid PersonalRequirementAlternatives');
    const sourceLocations = compileSourceLocations(record.SourceLocations);
    if (sourceLocations === null) unknown.push('Invalid SourceLocations');
    const completedDependencies = record.CompletedTasks === undefined ? [] : record.CompletedTasks;
    const validCompletedDependencies = Array.isArray(completedDependencies) && completedDependencies.every(isPermanentId);
    if (!validCompletedDependencies) unknown.push('Invalid CompletedTasks');
    const requirements = [];
    for (const [field, aliases] of [['Chunks','chunksPlus'], ['Items','itemsPlus'], ['Objects','objectsPlus'], ['NPCs','npcsPlus'], ['Monsters','monstersPlus'], ['Monster','monstersPlus'], ['Shops','shopsPlus'], ['Mix','mixPlus']]) {
      for (const token of array(record[field])) requirements.push({ field, ...compileAlias(token, code[aliases]) });
    }
    if (travelRewardKind(category, rawLabel, record) === 'furniture') {
      for (const requirement of requirements) if (requirement.field === 'Objects' && requirement.clean === 'Furniture workbench') {
        requirement.alternatives = furnitureWorkbenches(Number(record.Level ?? 1));
      }
    }
    const dependencies = Object.entries(record.Tasks ?? {}).map(([label, cat]) => ({ category: cat, ...compileAlias(label, code.tasksPlus, false) }));
    const level = Number(record.Level ?? 1);
    const needs = { ...record.Requirements, ...record.SkillsNeeded, ...record.Skills };
    if (skillCaps[category] !== undefined) needs[category] = Math.max(Number(needs[category] ?? 1), level);
    const wiki = /~\|([^|]+)\|~/.exec(rawLabel)?.[1];
    const item = { id: taskId(category, rawLabel, record), key: keyOf(category, rawLabel), order: compiled.length, label: displayTaskLabel(rawLabel, record), rawLabel, category, level, record, unknown, requirements, dependencies,
      wiki: wiki ? `https://runescape.wiki/w/${encodeURIComponent(wiki.replace(/#/g, '/'))}` : undefined,
      needs: Object.entries(needs), presentationNeeds: Object.entries({ ...record.Requirements, ...record.SkillsNeeded, ...record.Skills, ...(skillCaps[category] ? { [category]: level } : {}) }),
      tags: array(record.Category), manualChecks: manualChecks ?? [], dialogueSupply, finiteRewards: finiteRewards ?? [], personalAlternatives: personalAlternatives ?? [], sourceLocations: sourceLocations ?? [], completedDependencies: validCompletedDependencies ? [...new Set(completedDependencies)] : [], requirementAlternatives: requirementAlternatives ?? [], localRequirements: requirements.filter(requirement => requirement.field !== 'Items'), itemRequirements: requirements.filter(requirement => requirement.field === 'Items') };
    if (unknown.length) compileDiagnostics.push({ kind: 'unknown-metadata', taskId: item.id, fields: unknown });
    compiled.push(item); byKey.set(item.key, item);
  }
  const byId = new Map(compiled.map(task => [task.id, task]));
  // Compile the original tier exceptions once. Rule switches choose the set;
  // repeated eligibility passes still count category-qualified distinct tasks.
  for (const task of compiled) for (const dependency of task.dependencies) {
    const names = [...new Set((dependency.alternatives ?? [dependency.clean]).map(name => name.split('--')[0]))];
    for (const [field, any] of [['relaxedAlways', false], ['relaxedAny', true]]) {
      dependency[field] = new Set(names.filter(name => relaxesAchievementDependency(task.category, task.record,
        dependency, byKey.get(keyOf(dependency.category, name))?.record, any)));
    }
  }
  const usefulGates = new Map(compiled.flatMap(task => {
    const kind = travelRewardKind(task.category, task.rawLabel, task.record);
    return !earlyTravelUnlocks && kind ? [[task, kind]] : [];
  }));
  const nexusDestinations = nexusDestinationClauses(definitions);
  const cannonSetup = compiled.find(task => task.category === 'Ranged' && unlockLabel(task.rawLabel) === 'Setup a dwarf multicannon');
  const slayerGates = new Map(compiled.flatMap(task => {
    const gate = slayerUnlockGate(task.category, task.rawLabel, task.record);
    return gate ? [[task, gate]] : [];
  }));
  const slayerEntranceTasks = new Map(compiled.filter(task => task.category === 'Quest')
    .map(task => [slayerUnlockTaskName(task.rawLabel), task.key]));
  const catalogue = Object.freeze([...compiled.map(({ id, label, category, rawLabel, level }) => Object.freeze({ id, label, category, rawLabel, level, kind: 'task', aliases: Object.freeze([legacyTaskId(category, rawLabel)]) })), ...buildHouseStorageCatalogue()]);
  const processingSetFields = new Set(['bases', 'sections', 'components', 'compatibilitySections', 'areas', 'blockedAreas',
    'objects', 'npcs', 'monsters', 'shops', 'possibleAreas']);
  const emptyProcessingAccess = Object.freeze({});
  const uniqueTaskKeys = compiled.length === byKey.size;
  const outputGates = new Map();
  for (const [selector, requirements] of Object.entries(definitions.taskUnlocks?.Items ?? {})) {
    const [item, source] = selector.split('^');
    const list = outputGates.get(item) ?? [];
    const split = item === 'Starved ancient effigy' ? splitEffigyGate(requirements) : { gate: requirements, effigies: false };
    list.push({ source, requirements: split.gate, effigies: split.effigies }); outputGates.set(item, list);
  }
  const producers = new Map();
  const declaredOutputRoots = new Map();
  function declaredOutputs(category, output, seen = new Set()) {
    if (typeof output !== 'string' || seen.has(output)) return [];
    const table = definitions.skillItems?.[category]?.[output] ?? code.dropTables?.[output];
    if (!table) return [output];
    // Only a root traversal has a path-independent cycle boundary.
    let roots;
    if (!seen.size) {
      roots = declaredOutputRoots.get(category);
      if (roots?.has(output)) return roots.get(output);
      if (!roots) declaredOutputRoots.set(category, roots = new Map());
    }
    const outputs = Object.keys(table).flatMap(name => declaredOutputs(category, name, new Set([...seen, output])));
    if (roots) roots.set(output, Object.freeze(outputs));
    return outputs;
  }
  for (const task of compiled) for (const [kind, outputs] of [['task', task.record.Output], ['reward', task.record.Reward]]) for (const output of array(outputs)) {
    for (const name of kind === 'task' ? declaredOutputs(task.category, output) : typeof output === 'string' ? [output] : []) {
      const list = producers.get(name) ?? []; list.push({ task, kind, output }); producers.set(name, list);
    }
  }

  let evaluationPrepared = false, processingTasks, recipeIds, processingBoostFields, processingBoostEntries,
    processingRowsForDiscovery, capabilitySeeds, primarySkillTasks, pointTasks, setTasks, tasksById, equipmentEntries, rangedAmmoEntries, boneItemsList, slayerMonsterLevels, maxSlayerMonsterLevel, hasNonFiniteSlayerMonster, unsupportedTasks, playUnsupportedTasks, playSpecialistTasks, playSourceLocationObjects;
  function includeCapabilityTask(task, tasks, onAdd) {
    if (!task || tasks.has(task)) return;
    tasks.add(task);
    onAdd?.(task);
    for (const dependency of task.dependencies) for (const name of dependency.alternatives ?? [dependency.clean]) {
      includeCapabilityTask(byKey.get(keyOf(dependency.category, name.split('--')[0])), tasks, onAdd);
    }
    for (const id of task.completedDependencies) includeCapabilityTask(byId.get(id), tasks, onAdd);
  }
  function prepareEvaluation() {
    if (evaluationPrepared) return;
    // Identity-only variants need no geography. Build it only when a variant
    // is actually prepared/evaluated, still sharing exact matching branches.
    prepareAccess();
    // The initial variant may be used only for its identity catalogue. Runtime
    // metadata belongs to variants actually selected for prepare/evaluation.
    const itemMembership = new Map(), membershipOutputRoots = new Map();
    const itemBlockerFor = name => {
      if (!itemMembership.has(name)) itemMembership.set(name, evaluateItemMembership(name, true, definitions));
      return itemMembership.get(name);
    };
    for (const task of compiled) {
      task.hasOutputs = Boolean(task.record.Output || task.record['Output Object'] || task.record.Reward);
      task.starredItemRequirements = task.itemRequirements.filter(requirement => requirement.token.includes('*'));
      task.maybePrimaryTags = task.tags.filter(tag => MAYBE_PRIMARY.has(tag));
      task.hasSecondaryPrimaryTag = task.tags.includes('Secondary Primary');
      task.accessSensitiveMaterialize = Boolean(task.dialogueSupply || task.sourceLocations.length || task.record['Output Object']);
      task.pointChecks = pointRequirements.filter(name => task.record[name] !== undefined);
      for (const dependency of task.dependencies) {
        if (dependency.alias && !dependency.alternatives) continue;
        const names = dependency.alternatives ?? [dependency.clean];
        const cat = dependency.category;
        const resolved = [];
        let allSelf = true, allUnknown = true;
        for (let i = 0; i < names.length; i++) {
          const raw = names[i].split('--')[0];
          const targetKey = keyOf(cat, raw);
          const target = byKey.get(targetKey);
          if (target) allUnknown = false;
          if (raw === task.rawLabel && cat === task.category) continue;
          allSelf = false;
          resolved.push({ raw, targetKey, target });
        }
        dependency.resolved = resolved;
        dependency.allSelf = allSelf;
        dependency.allUnknown = allUnknown;
      }
      if (task.category === 'Quest' && task.record.BaseQuest) {
        const depIds = [...new Set(task.dependencies.filter(dependency => dependency.category === 'Quest' && !dependency.alias)
          .map(dependency => byKey.get(keyOf('Quest', dependency.clean.split('--')[0])))
          .filter(target => target && target.record.BaseQuest === task.record.BaseQuest).map(target => target.id))];
        task.questDependencyTaskIds = depIds.length ? depIds : null;
      } else {
        task.questDependencyTaskIds = null;
      }
      const itemBlockers = taskItemMembershipBlockers(task.record, task.category, definitions, task.rawLabel, itemBlockerFor, membershipOutputRoots);
      const source = evaluateSourceMembership('Task', task.rawLabel, true, task.category);
      const area = task.record.UnlocksArea ? evaluateSourceMembership('Area', task.rawLabel, true) : null;
      task.membershipBlockers = [...itemBlockers,
        ...sourceMembershipRequiredItems(task.category, task.rawLabel, task.record, true)
          .map(itemBlockerFor).filter(Boolean),
        ...(source ? [{ kind: 'membership', code: source.code ?? 'members-only-method', detail: source.detail,
          evidence: source.evidence, ...(source.item ? { item: source.item } : {}) }] : []),
        ...(area && (!source || source.detail !== area.detail) ? [{ kind: 'membership', code: area.code ?? 'members-only-area', detail: area.detail,
          evidence: area.evidence }] : [])];
      task.invalidRequirements = task.requirements.filter(requirement => requirement.alias && !requirement.alternatives && requirement.clean !== 'Monster[+]');
      task.invalidDependencies = task.dependencies.filter(dependency => dependency.alias ? !dependency.alternatives : !byKey.has(keyOf(dependency.category, dependency.clean.split('--')[0])));
      task.invalidCompletedDependencies = task.completedDependencies.filter(id => !byId.has(id));
      task.invalidCompletedDependencies.push(...task.personalAlternatives.filter(clause => clause.completedTask && !byId.has(clause.completedTask)).map(clause => clause.completedTask));
      task.nonPresentationRuleTags = task.tags.filter(tag => !PRESENTATION_RULES.has(tag) && !MAYBE_PRIMARY.has(tag));
      task.insidePohPrimaryAbove1 = task.level > 1 && task.tags.includes('InsidePOH Primary');
    }
    unsupportedTasks = new Set(compiled.filter(task => task.unknown.length || task.record.Categories || task.record.OutputVar
      || task.invalidRequirements.length || task.invalidDependencies.length || task.invalidCompletedDependencies.length
      || task.needs.some(([skill, level]) => !skillCaps[skill] || typeof level !== 'number' || !Number.isFinite(level))
      || task.dependencies.some(dependency => (dependency.alternatives ?? [dependency.clean])
        .every(name => !byKey.has(keyOf(dependency.category, name.split('--')[0]))))));
    const completionDependents = new Map();
    for (const task of compiled) for (const id of task.completedDependencies) {
      const dependents = completionDependents.get(id) ?? [];
      dependents.push(task); completionDependents.set(id, dependents);
    }
    // Set iteration visits added entries, propagating unsupported prerequisites
    // through the whole completion graph without admitting cycles as evidence.
    for (const target of unsupportedTasks) for (const task of completionDependents.get(target.id) ?? []) unsupportedTasks.add(task);
    for (const task of compiled) {
      task.unsupportedCompletedDependencies = task.completedDependencies
        .map(id => byId.get(id)).filter(target => target && unsupportedTasks.has(target));
      task.staticHardBlocked = Boolean(task.unknown.length || task.manualChecks.length || task.record.Categories || task.record.OutputVar
        || task.invalidRequirements.length || task.invalidDependencies.length || task.invalidCompletedDependencies.length || task.unsupportedCompletedDependencies.length);
    }
    // Play fast path (evaluatePass): rows whose explanation can name an
    // unsupported blocker, apart from capped skills, which depend on the state.
    playUnsupportedTasks = new Set(compiled.filter(task => unsupportedTasks.has(task) || task.unsupportedCompletedDependencies.length
      || Object.hasOwn(task.record, 'PersonalQuestProgress')
      || task.requirements.some(requirement => requirement.alias && !requirement.alternatives && requirement.clean !== 'Monster[+]')
      || task.dependencies.some(dependency => dependency.alias && !dependency.alternatives || dependency.allUnknown)));
    // Rows equipment.mjs summarizes as skilling, relic and unlock specialists
    // keep their full projection even when hidden.
    playSpecialistTasks = new Set(compiled.filter(task => {
      const tags = array(task.record.Category);
      return tags.includes('BIS Skilling') || tags.includes('BIS Skilling Relics') || tags.includes('PvM Relics')
        || task.category === 'Extra' && (tags.includes('Permanent Unlockables') || tags.includes('Unlock Abilities') || tags.includes('Unlock Prayers'));
    }));
    // Producing an object replaces its world locations in access.locations,
    // while the monotone cold solver keeps both. Decline fastPlay when any
    // produced object overlaps an explicit Objects SourceLocations selector.
    playSourceLocationObjects = new Set();
    for (const task of compiled) for (const selector of task.sourceLocations) if (selector.field === 'Objects') playSourceLocationObjects.add(selector.name);
    processingBoostFields = [...new Set(Object.values(code.boostItems ?? {}).flatMap(entries => Object.keys(entries ?? {})
      .map(source => source.split('~')[1] ?? 'items').filter(field => field !== 'items')))];
    processingTasks = new Set(compiled.filter(task => isProcessingSourceTask(task, definitions)));
    recipeIds = new Set([...processingTasks].map(task => task.id));
    // Nonprocessing rows contribute only literal prerequisite eligibility and
    // gathering-source metadata. Keep those dependencies, plus every skill row
    // that can establish a frontier, without explaining unrelated catalogue rows.
    const processingInputs = new Set(compiled.filter(task => processingSkills.has(task.category) || processingTasks.has(task)
      || task.category === 'Nonskill' || task.category === 'Farming'));
    for (const task of [...processingInputs]) for (const [label, category] of Object.entries(task.record.Tasks ?? {})) {
      const target = byKey.get(keyOf(category, label));
      if (target) processingInputs.add(target);
    }
    processingRowsForDiscovery = compiled.filter(task => processingInputs.has(task));
    const capabilityTasks = new Set(compiled.filter(task => ['Output', 'Reward', 'Output Object', 'Primary', 'XpReward',
      'QuestPoints', 'Kudos', 'CombatScore', 'UnlocksArea', 'ConnectsSections'].some(field => task.record[field])));
    capabilitySeeds = new Set();
    primarySkillTasks = compiled.filter(task => task.record.Primary && skillCaps[task.category]);
    pointTasks = compiled.filter(task => ['QuestPoints', 'Kudos', 'CombatScore', 'XpReward'].some(field => task.record[field] !== undefined));
    setTasks = compiled.filter(task => task.category === 'Extra' && task.record.Set);
    tasksById = new Map();
    for (const task of compiled) {
      let bucket = tasksById.get(task.id);
      if (!bucket) { bucket = []; tasksById.set(task.id, bucket); }
      bucket.push(task);
    }
    equipmentEntries = Object.entries(definitions.equipment ?? {}).map(([name, record]) => ({
      name, record, reqEntries: Object.entries(record.requirements ?? {}),
      slot: record.slot, cls: record.class, tier: Number(record.tier ?? 0), armour: Number(record.armour ?? 0),
      prayer: Number(record.prayer ?? 0), damage: Number(record.ability_damage ?? 0), accuracy: Number(record.accuracy ?? 0),
      members: record.members === true,
    }));
    rangedAmmoEntries = Object.entries(code.ammoTools ?? {}).map(([ammo, weapons]) => ({
      noAmmo: ammo === 'No ammo',
      ammoItems: ammo === 'No ammo' ? null : (code.itemsPlus?.[ammo] ?? [ammo]),
      weapons: Object.keys(weapons ?? {}).map(weapon => [weapon, code.rangedItems?.[weapon] ?? definitions.equipment?.[weapon]?.requirements?.Ranged ?? 1]),
    }));
    boneItemsList = array(code.boneItems);
    slayerMonsterLevels = new Map();
    maxSlayerMonsterLevel = 0;
    hasNonFiniteSlayerMonster = false;
    for (const [monster, raw] of Object.entries(definitions.slayerMonsters ?? {})) {
      const required = Number(raw);
      slayerMonsterLevels.set(monster, required);
      if (!Number.isFinite(required)) hasNonFiniteSlayerMonster = true;
      else if (required > maxSlayerMonsterLevel) maxSlayerMonsterLevel = required;
    }
    processingBoostEntries = [];
    for (const skill of processingSkills) {
      for (const source of Object.keys(code.boostItems?.[skill] ?? {})) {
        const [name, field = 'items'] = source.split('~');
        processingBoostEntries.push([name, field]);
      }
    }
    for (const task of capabilityTasks) includeCapabilityTask(task, capabilitySeeds);
    for (const task of processingRowsForDiscovery) for (const dependency of task.dependencies) {
      for (const name of dependency.alternatives ?? [dependency.clean]) {
        includeCapabilityTask(byKey.get(keyOf(dependency.category, name.split('--')[0])), capabilitySeeds);
      }
    }
    evaluationPrepared = true;
  }
  function* evaluatePass(state, memberId, { ownItemQueries = [], reuseObligations = true, howRequest, cancelled, [TRANSPORT_BASELINE]: transportBaseline = false } = {}, admitted = new Set(), multiAdmitted = new Set(), replay, projectOnly = false, expectedClosure = null) {
    const started = performance.now();
    const sourceMembershipBlocker = replay.membership.source, itemMembershipBlocker = replay.membership.item;
    const member = state.members.find(value => value.id === memberId);
    if (!member) throw new TypeError(`Unknown member: ${memberId}`);
    const legacyMap = state.legacy?.maps?.[member.sourceMapId] ?? {};
    const legacy = legacyMap.chunkinfo ?? {};
    const xpAllocations = importedXpAllocations(state, member);
    const authoredXpTasks = new Set(Object.keys(member.xpChoices ?? {}));
    const playerControls = resolvePlayerControls(state, member);
    const observedProgress = {};
    for (const skill of observedSkills) {
      if (!Object.hasOwn(skillCaps, skill)) continue;
      const observation = member.skillProgress?.[skill];
      const boundObservation = progressBelongsToMember(observation, member);
      if (boundObservation
        && Number.isSafeInteger(observation.level) && observation.level >= 1 && observation.level <= 120
        && Number.isFinite(observation.xp) && observation.xp >= 0) observedProgress[skill] = observation;
    }
    // Gates need the player's own synced levels and tier gear the group can
    // get. The item set pools partners' areas under shared access, so gates are
    // checked again each pass as items arrive; they only ever open.
    const gateLevels = Object.fromEntries(Object.entries(observedProgress).map(([skill, observation]) => [skill, observation.level]));
    const gateGear = bossGearCatalogue(definitions.equipment);
    let bossGates = evaluateBossGates(gateLevels, member.bossUnlocks, bossGateData, null);
    let gatedBosses = closedBossMonsters(bossGates);
    const refreshBossGates = obtainable => {
      const next = evaluateBossGates(gateLevels, member.bossUnlocks, bossGateData, bestBossGear(gateGear, obtainable));
      const opened = next.some((status, index) => status.open !== bossGates[index].open);
      bossGates = next; gatedBosses = closedBossMonsters(bossGates);
      return opened;
    };
    const restrictGatedBosses = access => {
      let mutated = false;
      for (const [monster, gate] of gatedBosses) if (access.monsters.delete(monster)) {
        mutated = true;
        access.diagnostics.push({ code: 'boss-gated', kind: 'Monster', source: monster, gate: gate.id, detail: gate.reason });
      }
      return mutated;
    };
    const rules = resolveTaskRules(!hasGameplayMigration(state, member) ? legacyMap.rules : {}, state.taskRules, member.taskRules);
    const ruleDiagnostics = taskRuleDiagnostics(rules, { memberId });
    for (const { ruleId } of ruleDiagnostics) {
      if (Object.hasOwn(taskRuleCutoffDefaults, ruleId)) rules[ruleId] = taskRuleCutoffDefaults[ruleId];
      else delete rules[ruleId];
    }
    const anyAchievements = on(rules, 'Show Diary Tasks Any', false);
    const f2p = state.rules?.['content.f2p'] ?? true;
    rules.F2P = f2p;
    const membershipByTask = replay.membershipByTask ??= (() => {
      const rows = [];
      return { get(task) {
        if (!f2p || !task.membershipBlockers.length) return availableCheck;
        // Public blockers may be edited by a caller. Keep the compiled metadata
        // template immutable in use and clone only each positive invocation row.
        return rows[task.order] ??= task.membershipBlockers.map(blocker => ({ ...blocker,
          ...(Array.isArray(blocker.candidateIds) ? { candidateIds: [...blocker.candidateIds] } : {}) }));
      } };
    })();
    // These gates cannot change during the capability closure. The ordinary
    // pass only tests whether any blocker exists; final explanation still
    // evaluates every guard in its original order, including dynamic access.
    const staticBlocked = replay.staticBlocked ??= (() => {
      const blockedSet = new Set();
      const skillerOn = on(rules, 'Skiller', false);
      const insidePohOff = !on(rules, 'InsidePOH', true);
      const taskStatus = member.taskStatus;
      const ruleOffCache = new Map();
      for (let i = 0; i < compiled.length; i++) {
        const task = compiled[i];
        if (task.staticHardBlocked || (f2p && (task.record['Not F2P'] || task.membershipBlockers.length))
          || (skillerOn && task.record['Not Skiller'])
          || (insidePohOff && task.insidePohPrimaryAbove1)
          || taskStatus?.[task.id]?.backlogged) {
          blockedSet.add(task);
          continue;
        }
        const tags = task.nonPresentationRuleTags;
        for (let j = 0; j < tags.length; j++) {
          const tag = tags[j];
          let off = ruleOffCache.get(tag);
          if (off === undefined) { off = !on(rules, tag); ruleOffCache.set(tag, off); }
          if (off) { blockedSet.add(task); break; }
        }
      }
      return blockedSet;
    })();
    // Rules are fixed throughout this evaluation. Compile both rate cutoffs
    // once so source checks reduce to a single floating-point comparison.
    const rareCutoff = replay.rareCutoff ??= compileRateCutoff(rules, 'rare');
    const primaryCutoff = replay.primaryCutoff ??= compileRateCutoff(rules, 'primary');
    const passesRateCutoff = (probability, currentRules, kind = 'rare') =>
      currentRules === rules ? (kind === 'primary' ? primaryCutoff(probability) : rareCutoff(probability))
        : evaluateRateCutoff(probability, currentRules, kind);
    const memo = replay.dependencyMemo;
    const watched = (name, value) => {
      memo?.root(name, () => value);
      return memo ? memo.wrap(name, value) : value;
    };
    const caps = watched('caps', Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, Math.min(skillCaps[skill], f2p ? f2pCap(skill) : Infinity)])));
    for (const [skill, limit] of Object.entries(playerControls.maxLevels)) if (caps[skill] && Number.isFinite(Number(limit)) && Number(limit) >= 1) caps[skill] = Math.min(caps[skill], Number(limit));
    const unlockedSlayerCap = caps.Slayer;
    const isSlayerAssignmentTask = task => task.category === 'Slayer' && /Receive a slayer assignment from |Reaper assignment/i.test(task.rawLabel);
    const publications = new Map();
    const settledNormal = new Uint8Array(compiled.length);
    let effectiveSlayerLock = playerControls.slayerLock, slayerLockRelease = null;
    memo?.root('slayerLock', () => effectiveSlayerLock ? effectiveSlayerLock.level : null);
    if (effectiveSlayerLock) caps.Slayer = Math.min(caps.Slayer, effectiveSlayerLock.level);
    const releaseSlayerLock = reason => {
      if (!effectiveSlayerLock) return false;
      effectiveSlayerLock = null; slayerLockRelease = reason; caps.Slayer = unlockedSlayerCap;
      publications.clear();
      settledNormal.fill(0);
      wakeList(skillWatchers, 'Slayer');
      return true;
    };
    const releaseForTargets = access => {
      if (!effectiveSlayerLock) return;
      for (const [field, mapping] of [['monster', code.slayerTasks], ['boss', code.reaperTasks]]) {
        const target = effectiveSlayerLock[field];
        const reachable = Object.keys(mapping?.[target] ?? {}).find(name => access.monsters.has(name) && (definitions.slayerMonsters?.[name] === undefined || Number(definitions.slayerMonsters[name]) <= effectiveSlayerLock.level));
        if (reachable) { releaseSlayerLock({ kind: 'target', name: reachable, assignment: target }); return; }
      }
    };
    const restrictSlayerMonsters = (access, level, getBoost = () => 0) => {
      if (!slayerMonsterLevels.size || (!hasNonFiniteSlayerMonster && level >= maxSlayerMonsterLevel)) return false;
      let mutated = false;
      for (const monster of access.monsters) {
        const required = slayerMonsterLevels.get(monster);
        if (required === undefined) continue;
        const amount = getBoost(monster), reachableBoost = Number.isFinite(amount) ? Math.max(0, amount) : 0;
        const boostedLevel = Math.min(unlockedSlayerCap, level + reachableBoost);
        if (!Number.isFinite(required) || required > boostedLevel) {
          mutated = true;
          access.monsters.delete(monster);
          access.diagnostics.push({ code: 'slayer-level-required', kind: 'Monster', source: monster, requiredLevel: required, reachableLevel: level, reachableBoost, boostedLevel });
        }
      }
      return mutated;
    };
    const recordedCompleted = new Set(member.completedTasks ?? []);
    // Keep the saved checkmark visible, but a checkmark cannot supply a recipe,
    // level, reward or prerequisite whose hard requirements are still unknown.
    const valid = watched('valid', new Set()), validRows = [], completed = recordedCompleted;
    let validRowsDirty = false;
    const completedTask = task => completed.has(task.id) && !unsupportedTasks.has(task);
    const completedCompiledTasks = [];
    if (recordedCompleted.size) {
      for (const id of recordedCompleted) {
        const bucket = tasksById.get(id);
        if (!bucket) continue;
        for (let i = 0; i < bucket.length; i++) if (!unsupportedTasks.has(bucket[i])) completedCompiledTasks.push(bucket[i]);
      }
      if (completedCompiledTasks.length > 1) completedCompiledTasks.sort((a, b) => a.order - b.order);
    }
    const supportedPersonalCompletions = new Set();
    for (const id of recordedCompleted) { const t = byId.get(id); if (t && !unsupportedTasks.has(t)) supportedPersonalCompletions.add(id); }
    const personallyCompletedQuests = [];
    for (let i = 0; i < completedCompiledTasks.length; i++) {
      const task = completedCompiledTasks[i];
      if (task.category === 'Quest' && task.record.QuestPoints !== undefined
        && (!member.questProgress?.[task.id] || progressBelongsToMember(member.questProgress[task.id], member))) {
        if (task.record.BaseQuest) personallyCompletedQuests.push(task.record.BaseQuest);
        const stripped = plainLabel(task.rawLabel).replace(/ Complete the quest$/, '');
        if (stripped) personallyCompletedQuests.push(stripped);
      }
    }
    const proof = howRequest ? createHowCapture({ state, memberId, definitions, byKey, completedTask, limits: howRequest.limits, deadline: howRequest.deadline }) : null;
    const useWatchers = !proof && !memo && !replay.fastPlay && !replay.seedValid && uniqueTaskKeys;
    const activeMask = useWatchers ? new Uint32Array((compiled.length + 31) >>> 5) : null;
    const parkedState = useWatchers ? new Uint8Array(compiled.length) : null;
    const parkedDepCost = useWatchers ? new Uint16Array(compiled.length) : null;
    const itemWatchers = useWatchers ? new Map() : null;
    const skillWatchers = useWatchers ? new Map() : null;
    const taskWatchers = useWatchers ? new Map() : null;
    const spatialWatchers = useWatchers ? new Map() : null;
    const seenSpatial = useWatchers ? new Set() : null;
    let parkedChecks = 0, parkedDepChecks = 0, inScanLoop = false, currentScanOrder = -1, lastFailedReq = null, lastFailedNeed = null, lastFailedDep = null;
    const boostingEnabled = on(rules, 'Boosting', false);
    const isTaskEligible = task => (!discoveryTasks || discoveryTasks.has(task)) && !valid.has(task.key) && (!processingTasks.has(task) || admitted.has(task.id)) && !staticBlocked.has(task);
    const setActive = order => { activeMask[order >>> 5] |= 1 << (order & 31); };
    const clearActive = order => { activeMask[order >>> 5] &= ~(1 << (order & 31)); };
    const watchAdd = (map, key, order) => {
      let list = map.get(key);
      if (!list) { list = []; map.set(key, list); }
      list.push(order);
    };
    const parkOrder = (order, depCost) => {
      clearActive(order);
      if (!parkedState[order]) {
        parkedState[order] = 1;
        parkedDepCost[order] = depCost;
        parkedChecks++;
        parkedDepChecks += depCost;
      }
    };
    const wakeOrder = order => {
      if (!parkedState[order]) return;
      parkedState[order] = 0;
      const depCost = parkedDepCost[order];
      parkedChecks--;
      parkedDepChecks -= depCost;
      if (inScanLoop && order > currentScanOrder) {
        counters.checks--;
        counters.dependencyChecks -= depCost;
      }
      if (isTaskEligible(compiled[order])) setActive(order);
    };
    const wakeList = (map, key) => {
      if (!map) return;
      const list = map.get(key);
      if (!list) return;
      map.delete(key);
      for (let i = 0; i < list.length; i++) wakeOrder(list[i]);
    };
    const syncSpatialWatchers = () => {
      if (!useWatchers) return;
      const visit = (prefix, set) => {
        for (const name of set) {
          const key = prefix + name;
          if (!seenSpatial.has(key)) { seenSpatial.add(key); wakeList(spatialWatchers, key); }
        }
      };
      visit('C:', access.bases);
      visit('C:', access.sections);
      visit('C:', access.areas);
      visit('O:', access.objects);
      visit('N:', access.npcs);
      visit('M:', access.monsters);
      visit('S:', access.shops);
      if (access.monsters.size > 0 && !seenSpatial.has('M:*')) {
        seenSpatial.add('M:*');
        wakeList(spatialWatchers, 'M:*');
      }
    };
    const parkFailedTask = task => {
      const order = task.order;
      if (lastFailedReq) {
        const req = lastFailedReq;
        if (req.alias && !req.alternatives && req.clean !== 'Monster[+]') return;
        const names = req.alternatives ?? [req.clean];
        const field = req.field;
        if (field === 'Items') {
          for (let i = 0; i < names.length; i++) watchAdd(itemWatchers, names[i], order);
          parkOrder(order, task.completedDependencies.length);
          return;
        }
        const prefix = field === 'Chunks' ? 'C:' : field === 'Objects' ? 'O:' : field === 'NPCs' ? 'N:' : field === 'Shops' ? 'S:'
          : field === 'Monsters' || field === 'Monster' ? 'M:' : field === 'Mix' ? 'X:' : null;
        if (prefix) {
          for (let i = 0; i < names.length; i++) {
            const name = names[i];
            if (prefix === 'X:') { watchAdd(spatialWatchers, 'N:' + name, order); watchAdd(spatialWatchers, 'M:' + name, order); }
            else if (prefix === 'M:' && name === 'Monster[+]') watchAdd(spatialWatchers, 'M:*', order);
            else watchAdd(spatialWatchers, prefix + name, order);
          }
          parkOrder(order, task.completedDependencies.length);
          return;
        }
      }
      if (lastFailedNeed && (!boostingEnabled || task.record.NoBoost)) {
        watchAdd(skillWatchers, lastFailedNeed[0], order);
        parkOrder(order, task.completedDependencies.length + task.dependencies.length);
        return;
      }
      if (lastFailedDep) {
        const dep = lastFailedDep;
        if (!(task.category === 'Slayer' && dep.category === 'Quest')) {
          const names = dep.alternatives ?? [dep.clean];
          for (let i = 0; i < names.length; i++) {
            const raw = names[i].split('--')[0];
            if (raw === task.rawLabel && dep.category === task.category) continue;
            watchAdd(taskWatchers, keyOf(dep.category, raw), order);
          }
        }
        parkOrder(order, task.completedDependencies.length + task.dependencies.length);
      }
    };
    function admitTask(task) {
      if (proof) proof.task(task, proofEnvironment());
      valid.add(task.key);
      if (useWatchers) {
        clearActive(task.order);
        wakeList(taskWatchers, task.key);
      }
      if (validRows.length && validRows[validRows.length - 1].order > task.order) validRowsDirty = true;
      validRows.push(task);
    }
    const discoveryTasks = projectOnly || replay.fullDiscovery ? null : new Set(capabilitySeeds);
    let discoveryExpanded = false;
    function observeCapabilityTask(key) {
      const task = byKey.get(key);
      if (discoveryTasks && task && !discoveryTasks.has(task)) {
        includeCapabilityTask(task, discoveryTasks, useWatchers ? added => {
          if (!parkedState[added.order] && isTaskEligible(added)) setActive(added.order);
        } : undefined);
        discoveryExpanded = true;
      }
      return valid.has(key);
    }
    // Personal completion above can seed capabilities. Challenge satisfaction
    // is neutral in the retained proof and applied only by the final overlay.
    const challengeSatisfied = () => false;
    for (let i = 0; i < completedCompiledTasks.length; i++) { const task = completedCompiledTasks[i]; valid.add(task.key); validRows.push(task); }
    // Play fast path (computeEligibility): the closure solver's converged task
    // validity replaces discovery. Only the catalogue prefix compiled into the
    // pack is seeded; the passes below then publish sources without scanning.
    // A transport baseline seeds validity the same way (replay.seedValid) but
    // keeps JS obligation and rows, and proves the seed closed before use.
    const fastPlay = replay.fastPlay, fastStatus = fastPlay?.status, seededBaseline = !fastPlay && !!replay.seedValid;
    const seedStatus = fastStatus ?? replay.seedValid;
    if (seedStatus && UNSUPPORTED_RULES.some(rule => on(rules, rule, false))) return { fastPlayDeclined: 'unsupported-rule' };
    if (seedStatus) for (let t = 0; t < seedStatus.length; t++) if (seedStatus[t] & ST.VALID) {
      const task = compiled[t];
      if (valid.has(task.key)) continue;
      // Discovery never admits a statically blocked row or an unadmitted recipe.
      if (seededBaseline && (staticBlocked.has(task) || processingTasks.has(task) && !admitted.has(task.id))) return { fastPlayDeclined: 'seed-scope' };
      valid.add(task.key); validRows.push(task); validRowsDirty = true;
    }
    if (proof) for (let i = 0; i < completedCompiledTasks.length; i++) proof.task(completedCompiledTasks[i]);
    const discoveryRows = uniqueTaskKeys && discoveryTasks
      ? processingRowsForDiscovery.filter(task => !staticBlocked.has(task) || completedTask(task))
      : processingRowsForDiscovery;
    const checkableTasks = [], multiRows = [];
    let blockedCheckCount = 0;
    if (seedStatus) {
      if (multiAdmitted.size) {
        for (let i = 0; i < compiled.length; i++) {
          const task = compiled[i];
          if (multiAdmitted.has(task.id)) multiRows.push(task);
        }
      }
    } else {
      for (const task of compiled) {
        if (multiAdmitted.has(task.id)) multiRows.push(task);
        if (!uniqueTaskKeys || !staticBlocked.has(task)) {
          checkableTasks.push(task);
          if (useWatchers && isTaskEligible(task)) setActive(task.order);
        } else if (!discoveryTasks && !valid.has(task.key) && (!processingTasks.has(task) || admitted.has(task.id))) blockedCheckCount++;
      }
    }
    const shared = state.rules?.['access.shared'] !== false && state.members.some(owner => owner.id !== memberId && owner.unlocked?.length);
    let ownAccess, connections, connectionKey, retainedConnections, retainedConnectionKey, access;
    const ownItems = new Set(), ownTaskKeys = new Set();
    const travelSections = access => [...(accessIndex.world.cacheWalking ? access.components : access.sections)].sort();
    let cachedAccess, accessTaskReads, accessTaskOrder;
    const sameTaskReads = entry => [...entry.reads].every(([task, present]) => valid.has(task) === present)
      && (!entry.order || entry.order.length === valid.size && [...valid].every((task, index) => task === entry.order[index]));
    const readValidTask = task => {
      const present = observeCapabilityTask(task);
      accessTaskReads.set(task, present);
      return present;
    };
    // Preserve the Set contract. Raw access currently uses only has; a future
    // iterator/size reader conservatively makes the entire ordered Set a
    // dependency instead of silently omitting those reads.
    const taskSetReaders = new Set(['size', 'keys', 'values', 'entries', 'forEach', Symbol.iterator]);
    const accessValidTasks = new Proxy(valid, { get(target, property) {
      if (property === 'has') return readValidTask;
      if (taskSetReaders.has(property)) accessTaskOrder ??= [...target];
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    } });
    function memoAccess(index, evaluationState, ownerId, options = {}) {
      if (proof) return calculateAccess(index, evaluationState, ownerId, { ...options, validTasks: options.validTasks ?? accessValidTasks, legacyRules: rules,
        membershipChecks: replay.membership, transportMemo: replay.transportMemo,
        proof: ownerId === memberId && index === accessIndex && !options.territory ? proof : undefined });
      const parentTasks = options.validTasks ?? accessValidTasks;
      const territory = value => value ? [[...value.bases], [...value.sections], value.transportNoop === true] : null;
      const key = JSON.stringify([ownerId, evaluationState.rules?.['access.transport'], options.collectSources !== false,
        territory(options.territory), territory(options.retainedTerritory)]);
      let cache = replay.rawAccess.get(index);
      if (!cache) { cache = new Map(); replay.rawAccess.set(index, cache); }
      const entries = cache.get(key) ?? [];
      let entry = entries.find(sameTaskReads);
      if (entry) {
        // A subcall hit must remain visible to the enclosing access dependency
        // trace, including any future reader of the whole ordered task Set.
        for (const task of entry.reads.keys()) parentTasks.has(task);
        if (entry.order) void parentTasks.size;
        return entry.value;
      }
      const reads = new Map();
      let order;
      const hasTask = task => { const present = parentTasks.has(task); reads.set(task, present); return present; };
      const tasks = new Proxy(accessValidTasks, { get(target, property) {
        if (property === 'has') return hasTask;
        if (taskSetReaders.has(property)) order ??= [...valid];
        return Reflect.get(parentTasks, property);
      } });
      const value = calculateAccess(index, evaluationState, ownerId, { ...options, validTasks: tasks, legacyRules: rules,
        membershipChecks: replay.membership, resolveAccess: memoAccess, getSurfaceEligibility, transportMemo: replay.transportMemo });
      replay.rawAccessEvaluations++;
      entry = { value, reads, order }; entries.push(entry); cache.set(key, entries);
      return value;
    }
    function getSurfaceEligibility(world, claimed, overrides, { f2p }) {
      let cache = replay.surfaceEligibility.get(world);
      if (!cache) { cache = new Map(); replay.surfaceEligibility.set(world, cache); }
      const key = JSON.stringify([[...claimed], Object.entries(overrides), f2p]);
      let eligibility = cache.get(key);
      if (!eligibility) { eligibility = createSurfaceEligibility(world, claimed, overrides, { f2p }); cache.set(key, eligibility); }
      return eligibility;
    }
    function refreshAccess(copyLocations = false) {
      // State and rules stay fixed throughout this evaluation. Only observed
      // task reads can affect the previous raw result; when a short-circuiting
      // gate changes, recompute and observe the newly visited dependencies.
      cachedAccess = cachedAccess && sameTaskReads(cachedAccess) ? cachedAccess : proof ? undefined : replay.access.find(sameTaskReads);
      if (cachedAccess) {
        for (const key of cachedAccess.reads.keys()) observeCapabilityTask(key);
        ownAccess = copyMutableAccess(cachedAccess.own, copyLocations);
        access = cachedAccess.shared === cachedAccess.own ? ownAccess : copyMutableAccess(cachedAccess.shared, copyLocations);
        connections = cachedAccess.connections;
        return;
      }
      accessTaskReads = new Map();
      accessTaskOrder = undefined;
      calculateFreshAccess();
      replay.accessEvaluations++;
      cachedAccess = { own: ownAccess, shared: access, connections, reads: accessTaskReads, order: accessTaskOrder };
      if (!proof) replay.access.push(cachedAccess);
      // Slayer restrictions and produced objects mutate only these copies.
      ownAccess = copyMutableAccess(cachedAccess.own, copyLocations);
      access = cachedAccess.shared === cachedAccess.own ? ownAccess : copyMutableAccess(cachedAccess.shared, copyLocations);
    }
    function calculateFreshAccess() {
      ownAccess = memoAccess(accessIndex, state, memberId);
      if (!shared) { access = ownAccess; return; }
      const sectionsByMember = Object.fromEntries(state.members.filter(owner => owner.id !== memberId).map(owner => [owner.id, travelSections(memoAccess(accessIndex, state, owner.id, { collectSources: false }))]));
      const walkingRoutes = walkingConnections(accessIndex, accessValidTasks);
      const personalTravelSeeds = state.rules?.['access.transport'] === true ? travelSections(memoAccess(accessIndex,
        { ...state, rules: { ...state.rules, 'access.transport': false } }, memberId, { collectSources: false })) : undefined;
      const ownTravel = travelSections(ownAccess);
      const key = JSON.stringify([ownTravel, sectionsByMember, walkingRoutes, personalTravelSeeds]);
      if (key !== connectionKey) {
        connectionKey = key;
        const connCache = (replay.partnerConnections ??= new Map());
        const cacheKey = `main\0${key}`;
        connections = connCache.get(cacheKey);
        if (!connections) {
          connections = evaluatePartnerConnections(accessIndex.world, state, memberId, { sectionsByMember: { ...sectionsByMember, [memberId]: ownTravel }, sectionOverrides: effectiveSectionOverrides(state, member), walkingRoutes, lodestones, personalTravelSeeds, transportMemo: replay.transportMemo });
          connCache.set(cacheKey, connections);
        }
      }
      const bases = new Set([...ownAccess.bases, ...connections.bases]);
      const sections = new Set([...ownAccess.sections, ...connections.sections]);
      let retainedTerritory;
      if (accessIndex.retained) {
        const retainedOwn = memoAccess(accessIndex.retained, state, memberId, { collectSources: false });
        const retainedSections = Object.fromEntries(state.members.map(owner => [owner.id,
          [...(owner.id === memberId ? retainedOwn : memoAccess(accessIndex.retained, state, owner.id,
            { collectSources: false })).sections]]));
        const retainedWalking = walkingConnections(accessIndex.retained, accessValidTasks).filter(([from, to]) => accessIndex.resourceBoundaryAllowed(from, to));
        const retainedKey = JSON.stringify([retainedSections, retainedWalking]);
        if (retainedKey !== retainedConnectionKey) {
          retainedConnectionKey = retainedKey;
          const connCache = (replay.partnerConnections ??= new Map());
          const cacheKey = `retained\0${retainedKey}`;
          retainedConnections = connCache.get(cacheKey);
          if (!retainedConnections) {
            retainedConnections = evaluatePartnerConnections(accessIndex.retainedResourceWorld, state, memberId,
              { sectionsByMember: retainedSections, sectionOverrides: effectiveSectionOverrides(state, member),
                walkingRoutes: retainedWalking, lodestones, transportMemo: replay.transportMemo });
            connCache.set(cacheKey, retainedConnections);
          }
        }
        retainedTerritory = { bases: new Set([...retainedOwn.bases, ...retainedConnections.bases]),
          sections: new Set([...retainedOwn.sections, ...retainedConnections.sections]), transportNoop: retainedConnections.transportNoop === true };
      }
      access = !retainedTerritory && bases.size === ownAccess.bases.size && sections.size === ownAccess.sections.size ? ownAccess
        : memoAccess(accessIndex, state, memberId, { territory: { bases, sections, transportNoop: connections.transportNoop === true }, retainedTerritory });
    }
    refreshAccess();
    let completedMaxSlayer = 1;
    for (let i = 0; i < completedCompiledTasks.length; i++) if (completedCompiledTasks[i].category === 'Slayer' && completedCompiledTasks[i].level > completedMaxSlayer) completedMaxSlayer = completedCompiledTasks[i].level;
    const initialSlayerLevel = Math.min(caps.Slayer, Math.max(1, Number(playerControls.passiveLevels.Slayer ?? 1), observedProgress.Slayer?.level ?? 1, Number(playerControls.slayerLock?.level ?? 1), completedMaxSlayer));
    let accessRestrictedBossSig = '';
    const bossRestrictionSig = () => {
      if (!gatedBosses.size) return '';
      let sig = '';
      for (const monster of gatedBosses.keys()) sig += `${monster}\0`;
      return sig;
    };
    const restrictedInitialBosses = restrictGatedBosses(access);
    if (access !== ownAccess) restrictGatedBosses(ownAccess);
    releaseForTargets(access);
    if (playerControls.primaryOverrides.Slayer === true) releaseSlayerLock({ kind: 'manual-primary' });
    const restrictedInitialSlayer = restrictSlayerMonsters(access, initialSlayerLevel);
    accessRestrictedBossSig = restrictedInitialBosses ? bossRestrictionSig() : '';
    const producedObjects = new Map();
    let previousBaseEntry, previousBaseOwn, previousBaseOwnObjects, previousBaseAlias, previousBase, baseUnchanged;
    let previousBaseAccessRef, previousBaseBossSig, previousBaseSlayerMutated, previousBaseSlayerKey, previousBaseProducedKey;
    // Replays often visit the same resource view. Track the task gates read by
    // collection separately from access gates, and clone mutable source records
    // before ownership/primary annotations can touch a cached resource result.
    // Captured source admissions are idempotent within one proof. Keep its
    // memo private: a later proof must capture its own evidence from scratch.
    const baseMemo = proof ? new Map() : replay.base;
    function collectSources(slayerMutated = restrictedInitialSlayer, slayerKey = restrictedInitialSlayer ? `${initialSlayerLevel}:${unlockedSlayerCap}` : 'none', bossSig = accessRestrictedBossSig, producedKey = '') {
      let entry;
      if (!proof && previousBaseEntry && cachedAccess.shared === previousBaseAccessRef
        && bossSig === previousBaseBossSig && producedKey === previousBaseProducedKey
        && ((!slayerMutated && !previousBaseSlayerMutated) || (slayerKey !== null && slayerKey === previousBaseSlayerKey))
        && sameTaskReads(previousBaseEntry)) {
        entry = previousBaseEntry;
      } else {
        const view = baseItemSourceView(access, definitions);
        const entries = baseMemo.get(view) ?? [];
        entry = entries.find(sameTaskReads);
        if (!entry) {
          const reads = new Map();
          const tasks = { has(key) { const present = observeCapabilityTask(key); reads.set(key, present); return present; } };
          entry = { reads, value: collectBaseItemSources(definitions, access, { validTasks: tasks, rules,
            expansionCache: replay.expansions, entityCache: replay.entitySources, membershipChecks: replay.membership, proof, collectDiagnostics: !fastPlay }) };
          replay.baseCollections++;
          entries.push(entry); baseMemo.set(view, entries);
        }
      }
      for (const key of entry.reads.keys()) observeCapabilityTask(key);
      const ownObjects = producedObjects.size ? JSON.stringify([...producedObjects.keys()].map(name => [name,
        [...(ownAccess.locations.get(`Object:${name}`) ?? [])]])) : '';
      const alias = access === ownAccess;
      previousBaseAccessRef = cachedAccess.shared;
      previousBaseBossSig = bossSig;
      previousBaseSlayerMutated = slayerMutated;
      previousBaseSlayerKey = slayerKey;
      previousBaseProducedKey = producedKey;
      if (entry === previousBaseEntry && cachedAccess.own === previousBaseOwn && ownObjects === previousBaseOwnObjects
        && alias === previousBaseAlias) {
        baseUnchanged = true;
        return previousBase;
      }
      baseUnchanged = false;
      previousBaseEntry = entry; previousBaseOwn = cachedAccess.own;
      previousBaseOwnObjects = ownObjects; previousBaseAlias = alias;
      return previousBase = entry.value;
    }
    let base = collectSources();
    const ownSource = source => source.own === true;
    const baseSourceKinds = { drop: 'Monster', shop: 'Shop', object: 'Object', spawn: 'Spawn' };
    const computeBaseOwnership = () => {
      const alias = access === ownAccess;
      if (alias) {
        for (const name of base.sources.keys()) ownItems.add(name);
        return null;
      }
      const entries = replay.baseOwnership.get(previousBaseEntry) ?? [];
      const ownership = entries.find(value => value.own === previousBaseOwn && value.objects === previousBaseOwnObjects);
      if (ownership) {
        for (const name of ownership.ownItemNames) ownItems.add(name);
        return ownership;
      }
      const flags = new Map(), ownCounts = new Map(), ownItemNames = [];
      const ownLocCache = { drop: new Map(), shop: new Map(), object: new Map(), spawn: new Map() };
      const ownLocations = ownAccess.locations;
      const hasOwnLoc = (kind, entity, location) => {
        const cache = ownLocCache[kind];
        let entry = cache.get(entity);
        if (entry === undefined) {
          const raw = ownLocations.get(`${baseSourceKinds[kind]}:${entity}`);
          if (!raw) entry = null;
          else if (raw instanceof Set) entry = raw;
          else if (Array.isArray(raw)) entry = raw.length === 1 ? raw[0] : raw.length <= 4 ? raw : new Set(raw);
          else entry = new Set(raw);
          cache.set(entity, entry);
        }
        if (entry === null) return false;
        if (typeof entry === 'string') return entry === location;
        return Array.isArray(entry) ? entry.includes(location) : entry.has(location);
      };
      for (const [name, list] of base.sources) {
        const values = new Array(list.length);
        let ownCount = 0;
        for (let index = 0; index < list.length; index++) {
          const source = list[index];
          let own = hasOwnLoc(source.kind, source.kind === 'spawn' ? name : source.source, source.location);
          if (!own && source.kind === 'shop') own = ownLocation(source.location);
          if (own) ownCount++;
          values[index] = own;
        }
        if (ownCount > 0) { ownItems.add(name); ownItemNames.push(name); }
        flags.set(name, values);
        ownCounts.set(name, ownCount);
      }
      const record = { own: previousBaseOwn, objects: previousBaseOwnObjects, flags, ownCounts, ownItemNames };
      entries.push(record);
      replay.baseOwnership.set(previousBaseEntry, entries);
      return record;
    };
    const initialOwnership = computeBaseOwnership();
    const initialFlags = initialOwnership?.flags ?? null;
    const initialSources = new Map();
    const lastMergedBaseLen = new Map();
    const lastMergedAllOwn = new Map();
    const lastMergedOwnCount = new Map();
    const mergedBaseTrue = new WeakSet();
    const mergedBaseFalse = new WeakSet();
    for (const [name, list] of base.sources) {
      const saved = initialFlags?.get(name);
      const copy = new Array(list.length);
      let ownCount = 0;
      for (let i = 0; i < list.length; i++) {
        const src = list[i];
        const own = saved ? saved[i] : true;
        if (own) { ownCount++; mergedBaseTrue.add(src); }
        else mergedBaseFalse.add(src);
        copy[i] = { ...src, own };
      }
      initialSources.set(name, copy);
      lastMergedBaseLen.set(name, list.length);
      lastMergedOwnCount.set(name, ownCount);
      if (ownCount === list.length) lastMergedAllOwn.set(name, true);
    }
    let lastMergedOwnAccess = cachedAccess.own, lastMergedOwnObjects = previousBaseOwnObjects, lastMergedProducedSig = '';
    let lastMergedSpawns = access.spawns.size, lastMergedShops = access.shops.size, lastMergedMonsters = access.monsters.size, lastMergedObjects = access.objects.size, lastMergedOwnSections = ownAccess.sections.size;
    let items = watched('items', new Set(base.items)), sources = watched('sources', initialSources);
    const manualItems = [...Object.entries(legacy.manualMonsters?.Items ?? {}).map(([name, primary]) => [decodeLegacyText(name), primary, 'manual']), ...Object.keys(legacy.manualEquipment ?? {}).map(name => [decodeLegacyText(name), false, 'drop'])];
    const declaredNames = new Set(manualItems.map(([name]) => name));
    for (const [name, primary] of Object.entries(state.legacy?.gameplayMigration?.randomLootSources?.[member.sourceMapId]?.Items ?? {})) {
      if (!declaredNames.has(name)) manualItems.push([name, primary, 'manual']);
    }
    const membershipDiagnostics = [];
    for (const [name, primary, kind] of manualItems) if (!access.backloggedSources?.items?.[name]) {
      const membership = itemMembershipBlocker(name, f2p, definitions);
      if (membership) { membershipDiagnostics.push({ ...membership, source: 'Manually declared item/equipment' }); continue; }
      items.add(name); ownItems.add(name); sources.set(name, [...(sources.get(name) ?? []), { kind, source: kind === 'drop' ? 'Manually declared equipment' : 'Manually declared item', primary: !!primary, own: true }]);
    }
    // Personal obtain evidence supplies the item even when its original source
    // is unreachable. Membership and equip requirements still apply normally.
    for (const record of recordedEquipment(member, definitions)) {
      const membership = itemMembershipBlocker(record.name, f2p, definitions);
      if (membership) { membershipDiagnostics.push({ ...membership, source: 'Personal obtain record' }); continue; }
      items.add(record.name); ownItems.add(record.name);
      sources.set(record.name, [...(sources.get(record.name) ?? []), { kind: 'recorded', source: 'Personal obtain record', primary: true, own: true, provenance: record.provenance }]);
    }
    const passive = Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, 1]));
    for (const [skill, level] of Object.entries(playerControls.passiveLevels)) if (caps[skill] && Number.isFinite(Number(level))) passive[skill] = Math.max(1, Math.min(Number(level), caps[skill]));
    // Observed base levels are independent personal capability evidence. Keep the
    // raw observation separate from manual controls and apply only planning caps.
    for (const [skill, observation] of Object.entries(observedProgress)) passive[skill] = Math.max(passive[skill], Math.min(observation.level, caps[skill]));
    // A lock explicitly declares the reached Slayer level as well as restricting
    // further assignment training. It is personal evidence, not a group ceiling.
    passive.Slayer = Math.max(passive.Slayer, Math.min(Number(playerControls.slayerLock?.level ?? 1), caps.Slayer));
    for (let i = 0; i < completedCompiledTasks.length; i++) { const task = completedCompiledTasks[i]; if (caps[task.category]) passive[task.category] = Math.max(passive[task.category], Math.min(task.level, caps[task.category])); }
    passive.Combat = Math.max(passive.Combat, combatLevelFromSkills(passive, { f2p }));
    const levels = watched('levels', { ...passive }), trained = new Set(), ownTraining = new Set(), trainingVia = new Map();
    const refreshSlayerLevel = () => {
      const prev = levels.Slayer;
      passive.Slayer = Math.min(caps.Slayer, Math.max(passive.Slayer, Number(playerControls.passiveLevels.Slayer ?? 1), observedProgress.Slayer?.level ?? 1, Number(playerControls.slayerLock?.level ?? 1), completedMaxSlayer));
      levels.Slayer = trained.has('Slayer') ? caps.Slayer : passive.Slayer;
      if (levels.Slayer > prev) wakeList(skillWatchers, 'Slayer');
    };
    let points = { QuestPointsNeeded: 0, KudosNeeded: 0, CombatScoreNeeded: 0, TotalLevelNeeded: 0, TotalVirtualLevelNeeded: 0 };
    const counters = { passes: 0, checks: 0, dependencyChecks: 0, accessPasses: 0 };
    const outputCache = replay.outputCache ??= new Map();
    const parsedRates = replay.parsedRates ??= new Map();
    const parseOutputRate = raw => {
      let value = parsedRates.get(raw);
      if (value === undefined && !parsedRates.has(raw)) { value = parseDropRate(raw); parsedRates.set(raw, value); }
      return value;
    };
    const sourceList = item => sources.get(item) ?? [];
    const ordinaryItem = (name, own = false) => sourceList(name).some(source => source.processingMode !== 'multi' && (!own || ownSource(source)));
    // Crafted gear counts here: one player's ore and another's smithing make it.
    const gateItem = name => items.has(name) && ordinaryItem(name) && !itemMembershipBlocker(name, f2p, definitions) && (!f2p || definitions.equipment?.[name]?.members !== true);
    const sourceName = value => typeof value === 'string' ? value : value.name ?? value.source ?? value.task ?? value.location ?? '';
    const sourceType = value => typeof value === 'string' ? value : value.kind ?? value.type ?? '';
    const primarySpawnsEnabled = on(rules, 'Primary Spawns', true);
    const farmingPrimaryEnabled = on(rules, 'Farming Primary', false);
    const wieldCraftedEnabled = on(rules, 'Wield Crafted Items', false);
    const multiStepEnabled = on(rules, 'Multi Step Processing', false);
    const sourcePrimary = source => {
      const type = typeof source === 'string' ? source : source.kind ?? source.type ?? '';
      if (type === 'drop') return passesRateCutoff(source.probability, rules, 'primary');
      if (type === 'shop') return true;
      if (type === 'spawn') return primarySpawnsEnabled;
      if (source.category === 'Farming' && !farmingPrimaryEnabled) return false;
      if (source.probability !== undefined || Object.hasOwn(source, 'probability')) return source.primary === true && passesRateCutoff(source.probability, rules, 'primary');
      return source.primary === true;
    };
    const matchesItemSources = (list, record, category, itemName, evidence, ownOnly = false, excludeMulti = false) => {
      // Virtual outputs from an unselected processing candidate are conditional
      // multistep supplies, not ordinary output or equipment proof (worker:4457).
      let allowMulti, rejectedMulti = false, rejectedCrafted = false;
      // Prayer recipes consume crafted materials (incense, urns, etc.). Wielding
      // restrictions apply to equipment/training rows, not those recipe inputs.
      const excludeCrafted = !wieldCraftedEnabled && !record?.['Not Equip'] && (
        MONSTER_TRAINING.has(category) || category === 'Ranged' || category === 'Summoning' || category === 'Necromancy'
        || (category === 'Prayer' && !(array(record?.Output).length > 0 && !definitions.equipment?.[itemName]))
        || Boolean(record?.Category?.includes('BIS Skilling'))
      );
      // With an output, Source describes the produced loot/shop channel. Keep
      // Source-only selectors and the explicit input constraints above intact.
      let nonShop = !record?.NonShop, allowed = !record?.AllowedSources,
        channel = !record?.Source || array(record.Output).length > 0;
      for (const source of list) {
        if (ownOnly && source.own !== true) continue;
        if (source.processingMode === 'multi') {
          if (excludeMulti) continue;
          allowMulti ??= multiStepEnabled
            && !(category === 'Extra' || category === 'Nonskill' || (MONSTER_TRAINING.has(category) || category === 'Ranged' || category === 'Prayer' || category === 'Summoning' || category === 'Necromancy') && !record?.['Not Equip']);
          if (!(allowMulti && Number(record?.Level ?? 1) >= source.producerLevel)) { rejectedMulti = true; continue; }
        }
        const type = excludeCrafted || !nonShop || !channel ? sourceType(source) : null;
        if (excludeCrafted && type === 'task' && PROCESSING.has(source.category)) { rejectedCrafted = true; continue; }
        nonShop ||= !type.includes('shop');
        allowed ||= record.AllowedSources.includes(sourceName(source));
        channel ||= type.includes(record.Source);
        // Each constraint can be witnessed by a different admitted source.
        if (nonShop && allowed && channel) return true;
      }
      // Observe the same predicate only on the final explanation path. Each
      // condition is witnessed independently; never require one source to pass all.
      if (evidence) {
        if (!allowed) evidence.push({ kind: 'allowed-sources', detail: `allowed sources: ${array(record.AllowedSources).map(plainLabel).join(', ')}` });
        if (!nonShop) evidence.push({ kind: 'non-shop', detail: 'a non-shop source is required' });
        if (!channel) evidence.push({ kind: 'source-channel', detail: `required source channel: ${record.Source}` });
        if (rejectedCrafted) evidence.push({ kind: 'crafted-wielding', detail: 'Wield Crafted Items is off for this equipment or training requirement' });
        if (rejectedMulti) evidence.push({ kind: 'conditional-processing', detail: 'conditional multistep supplies are not admitted for this requirement at its current level and processing settings' });
      }
      return false;
    };
    const matchesSingleItemSource = (source, record, category, itemName) => {
      if (source.processingMode === 'multi') {
        const allowMulti = multiStepEnabled
          && !(category === 'Extra' || category === 'Nonskill' || (MONSTER_TRAINING.has(category) || category === 'Ranged' || category === 'Prayer' || category === 'Summoning' || category === 'Necromancy') && !record?.['Not Equip']);
        if (!(allowMulti && Number(record?.Level ?? 1) >= source.producerLevel)) return false;
      }
      const excludeCrafted = !wieldCraftedEnabled && !record?.['Not Equip'] && (
        MONSTER_TRAINING.has(category) || category === 'Ranged' || category === 'Summoning' || category === 'Necromancy'
        || (category === 'Prayer' && !(array(record?.Output).length > 0 && !definitions.equipment?.[itemName]))
        || Boolean(record?.Category?.includes('BIS Skilling'))
      );
      const needNonShop = Boolean(record?.NonShop);
      const needAllowed = Boolean(record?.AllowedSources);
      const needChannel = Boolean(record?.Source && array(record.Output).length === 0);
      const type = excludeCrafted || needNonShop || needChannel ? sourceType(source) : null;
      if (excludeCrafted && type === 'task' && PROCESSING.has(source.category)) return false;
      if (needNonShop && type.includes('shop')) return false;
      if (needAllowed && !record.AllowedSources.includes(sourceName(source))) return false;
      if (needChannel && !type.includes(record.Source)) return false;
      return true;
    };
    const warningItemPolicy = (row, itemName) => {
      const record = row.record;
      if (record?.NonShop || record?.AllowedSources || (record?.Source && array(record.Output).length === 0)) return 'custom';
      const category = row.category;
      const excludeCrafted = !wieldCraftedEnabled && !record?.['Not Equip'] && (
        MONSTER_TRAINING.has(category) || category === 'Ranged' || category === 'Summoning' || category === 'Necromancy'
        || (category === 'Prayer' && !(array(record?.Output).length > 0 && !definitions.equipment?.[itemName]))
        || Boolean(record?.Category?.includes('BIS Skilling'))
      );
      return excludeCrafted ? 'wield' : 'ordinary';
    };
    const hasItemFresh = (name, record, category, own = false) => items.has(name) && matchesItemSources(sourceList(name), record, category, name, undefined, own, false);
    const taskRecords = memo ? new Map(compiled.map(task => [task.record, task])) : undefined;
    memo?.root('itemAdmission', (order, name, own) => {
      const task = compiled[order];
      return hasItemFresh(name, task.record, task.category, own);
    });
    const hasItem = (name, record, category, own = false) => {
      const task = memo?.active && taskRecords.get(record);
      return task && task.category === category
        ? memo.predicate('itemAdmission', [task.order, name, own], () => hasItemFresh(name, record, category, own))
        : hasItemFresh(name, record, category, own);
    };
    const ordinaryProcessingInput = (row, name) => items.has(name)
      && matchesItemSources(sourceList(name), row.record, row.category, name, undefined, false, true);
    function ownItemOrigin(name, task, visiting) {
      if (itemMembershipBlocker(name, f2p, definitions)) return false;
      if (hasItem(name, task?.record, task?.category, true)) return true;
      // Queries ask for admitted supply proof. The producer catalogue is used
      // only below to define a task's own obligation, not to assert inventory.
      if (!task) return false;
      if (access.backloggedSources?.items?.[name]) return false;
      const candidates = producers.get(name) ?? [];
      if (projectionFast && !candidates.length) return false;
      const qualifies = producer => (!f2p || !producer.task.record['Not F2P'] && !membershipByTask.get(producer.task).length)
        && obligation(producer.task, projectionFast ? visiting : new Set(visiting), projectionFast) && (producer.kind === 'reward' || outputItems(producer.task, producer.output).some(item => item.name === name
          && !(item.tables ?? []).some(table => sourceMembershipBlocker('DropItem', name, f2p, table))));
      if (projectionFast) {
        // The matcher consumes witnesses in catalogue order and stops only when
        // every independent source constraint is satisfied. Unconsumed suffixes
        // cannot change that boolean. Obligation footprints still capture every
        // recursive read used by the selected proof, including cycle guards.
        return matchesItemSources(ownProducerSources(candidates, qualifies), task?.record, task?.category, name);
      }
      const list = candidates.filter(qualifies).map(producer => ({ kind: producer.kind, name: producer.task.rawLabel, category: producer.task.category }));
      return matchesItemSources(list, task?.record, task?.category, name);
    }
    function isNumericSection(name) {
      const dash = name.indexOf('-');
      if (dash <= 0 || dash === name.length - 1) return false;
      for (let i = 0; i < dash; i++) { const c = name.charCodeAt(i); if (c < 48 || c > 57) return false; }
      for (let i = dash + 1; i < name.length; i++) { const c = name.charCodeAt(i); if (c < 48 || c > 57) return false; }
      return true;
    }
    const availableLocation = name => isNumericSection(name) ? access.sections.has(name) : access.bases.has(name) || access.areas.has(name);
    function ownLocation(name) { return isNumericSection(name) ? ownAccess.sections.has(name) : ownAccess.areas.has(name) || ownAccess.bases.has(name) && (!accessIndex.baseSections.has(name) || accessIndex.baseSections.get(name).some(id => ownAccess.sections.has(id))); }
    function ownRequirement(requirement, task, visiting = new Set(), defining = true) {
      const has = name => requirement.field === 'Chunks' ? ownLocation(name) : requirement.field === 'Items' ? defining ? ownItemOrigin(name, task, visiting) : hasItem(name, task?.record, task?.category, true)
        : requirement.field === 'Mix' ? ownAccess.npcs.has(name) || ownAccess.monsters.has(name)
          : ['Monsters', 'Monster'].includes(requirement.field) ? name === 'Monster[+]' ? ownAccess.monsters.size > 0 : ownAccess.monsters.has(name)
            : ownAccess[requirement.field.toLowerCase()]?.has(name) ?? false;
      const alts = requirement.alternatives;
      if (!alts) return has(requirement.clean);
      const needed = requirement.count;
      let matched = 0;
      for (let i = 0; i < alts.length; i++) {
        if (has(alts[i]) && ++matched >= needed) return true;
      }
      return matched >= needed;
    }
    // Spatial requirements define a task. Supplies may be sourced from the
    // capability map. Location-free item/dependency goals inherit own provenance.
    const ownRootProofs = new Set();
    // Avoid FIFO churn during the full catalogue projection. Still private to
    // this pass, cleared on exactly the same fact changes, and bounded at 32k.
    const obligationCache = createObligationCache({ enabled: reuseObligations,
      ...(projectionFast ? { maxEntries: Math.max(4096, Math.min(compiled.length, 32768)) } : {}) });
    function referenceObligation(task, visiting) {
      return obligationCache.evaluate(task, visiting, () => computeObligation(task, visiting));
    }
    function obligation(task, visiting = projectionFast ? undefined : new Set(), copyOnMiss = false) {
      if (ownedCatalogueSemantics && hasResidentIdentities(state) && state.provenance?.ownedCatalogue?.retiredIds?.includes(task.id)) return false;
      // The solver's own-origin obligation bit (ST.OBL) is the converged value of
      // this predicate; with every root answered here, nothing recurses.
      if (fastStatus && task.order < fastStatus.length) return (fastStatus[task.order] & ST.OBL) !== 0;
      const root = visiting === undefined || visiting.size === 0;
      if (root && ownRootProofs.has(task)) return true;
      // Cache lookup only reads the caller's path. The shared evaluator copies
      // each recursive path on a miss; hits allocate neither a Set nor a thunk.
      // These predicates cannot recurse: computeObligation returns before its
      // item/producer or task-dependency branches. The cache still observes the
      // task's own cycle guard and propagates its read to any parent proof.
      const leaf = projectionFast && (task.record.UnlocksArea || task.record.ConnectsSections || task.localRequirements.length
        || !task.itemRequirements.length && !task.dependencies.length);
      const own = projectionFast
        ? (leaf ? obligationCache.evaluateLeaf : obligationCache.evaluate)(task, visiting, computeObligation, copyOnMiss)
        : referenceObligation(task, visiting);
      // Personal reachability and source ownership only grow in this closure.
      // Recursive calls still use their path-specific cycle guard, and a fresh
      // replay gets a fresh proof cache whenever admissions retract/change mode.
      if (root && own) ownRootProofs.add(task);
      return own;
    }
    function computeObligation(task, visiting) {
      if (visiting.has(task.key)) return ownTaskKeys.has(task.key);
      visiting.add(task.key);
      if (sourceLocationBlocker(task.sourceLocations, ownAccess)) return false;
      const local = task.localRequirements;
      if (task.record.UnlocksArea) return ownAccess.areas.has(task.rawLabel) || ownAccess.possibleAreas.has(task.rawLabel);
      if (task.record.ConnectsSections) return array(task.record.Sections).every(name => ownAccess.bases.has(name.split('-')[0]) || ownLocation(name)) && array(task.record.Sections).some(ownLocation);
      if (local.length) return local.every(requirement => ownRequirement(requirement, task));
      const itemRequirements = task.itemRequirements;
      if (itemRequirements.length) return itemRequirements.every(requirement => ownRequirement(requirement, task, visiting));
      if (task.dependencies.length) return task.dependencies.every(dependency => (dependency.alternatives ?? [dependency.clean]).filter(name => {
        const target = byKey.get(keyOf(dependency.category, name.split('--')[0]));
        const relaxed = anyAchievements ? dependency.relaxedAny : dependency.relaxedAlways;
        return target && (target.key === task.key || relaxed.has(name.split('--')[0]) || obligation(target, projectionFast ? visiting : new Set(visiting), projectionFast));
      }).length >= dependency.count);
      if (task.record.ClueTier) return (ownAccess.clues.get(task.record.ClueTier) ?? 0) > 0;
      return true;
    }
    const requirementNameAvailable = (field, name, task) => {
      if (field === 'Chunks') return availableLocation(name);
      if (field === 'Items') return hasItem(name, task.record, task.category);
      if (field === 'Mix') return access.npcs.has(name) || access.monsters.has(name);
      if (field === 'Monsters' || field === 'Monster') return name === 'Monster[+]' ? access.monsters.size > 0 : access.monsters.has(name);
      return access[field.toLowerCase()]?.has(name) ?? false;
    };
    const requirementAvailable = (requirement, task) => {
      if (requirement.clean === 'Monster[+]') return access.monsters.size > 0;
      if (requirement.alias && !requirement.alternatives) return false;
      const has = name => requirementNameAvailable(requirement.field, name, task);
      return requirement.alternatives ? requirement.alternatives.filter(has).length >= requirement.count : has(requirement.clean);
    };
    function boost(skill, task) {
      if (!on(rules, 'Boosting', false) || task.record.NoBoost) return 0;
      let best = 0, saw = 0;
      for (const [name, amount] of Object.entries(code.boostItems?.[skill] ?? {})) {
        if (code.boostTaskBans?.[skill]?.[task.rawLabel]?.includes(name)) continue;
        const [itemName, field = 'items'] = name.split('~');
        if (!(field === 'items' ? items.has(itemName) && sourceList(itemName).some(source => source.processingMode !== 'multi') : access[field]?.has(itemName))) continue;
        if (itemName === 'Crystal saw') { if (skill === 'Construction' && task.record.Items?.includes('Saw[+]')) saw = 3; continue; }
        if (typeof amount === 'number') best = Math.max(best, amount);
        else if (/^\d+(?:\.\d+)?%\+\d+$/.test(amount)) {
          const [percent, addition] = amount.split('%+').map(Number);
          best = Math.max(best, Math.floor(levels[skill] * percent / 100 + addition));
        }
      }
      return best + saw;
    }
    const failedRequirements = new Map();
    const failedTrainingNeeds = new Map();
    const fixedRequirementFields = new Set(['Chunks', 'NPCs', 'Shops']);
    function needBlocked(task, [skill, required]) {
      if (typeof required !== 'number' || !Number.isFinite(required) || !caps[skill]) return true;
      if (required > caps[skill] && !(task.record['Allow Virtual'] && !f2p && required <= 120)) return true;
      return required > (levels[skill] ?? 1) && required > (levels[skill] ?? 1) + boost(skill, task);
    }
    function slayerGateStatus(task, gate) {
      return evaluateSlayerUnlockGate(gate, rules, access, name => hasItem(name, task.record, task.category), {
        hasQuestTask: name => valid.has(slayerEntranceTasks.get(name)), slayerLevel: levels.Slayer,
      });
    }
    function cannonAvailable() {
      if (hasItem('Dwarf multicannon', {}, 'Extra') || cannonSetup && valid.has(cannonSetup.key)) return true;
      // Legacy conversion stock is not a cannon supply by itself: accepting it
      // would let a conversion open its own gate. Other admitted variant sources
      // (for example a personal obtain record) do establish an available cannon.
      return ['Gold dwarf multicannon', 'Royale cannon', 'Royale dwarf multicannon', 'Dwarven siege engine'].some(name =>
        hasItem(name, {}, 'Extra') && sourceList(name).some(source => !sourceType(source).includes('shop') && source.processingMode !== 'multi'));
    }
    memo?.root('access', () => access);
    memo?.root('points', () => points);
    memo?.root('connections', () => connections);
    function check(task, explain = false, firstOnly = false) {
      counters.checks++;
      if (!memo || proof) return checkFresh(task, explain, firstOnly);
      return memo.check(`${task.order}:${explain}:${firstOnly}`, () => {
        const rawAccess = access, rawPoints = points;
        access = memo.wrap('access', access); points = memo.wrap('points', points);
        try { return checkFresh(task, explain, firstOnly); }
        finally { access = rawAccess; points = rawPoints; }
      }, counters);
    }
    const canonicalBlockers = new Map();
    function canonicalBlocker(kind, detail) {
      let byDetail = canonicalBlockers.get(kind);
      if (!byDetail) { byDetail = new Map(); canonicalBlockers.set(kind, byDetail); }
      let entry = byDetail.get(detail);
      if (!entry) { entry = { kind, detail }; byDetail.set(detail, entry); }
      return entry;
    }
    function checkFresh(task, explain = false, firstOnly = false) {
      const stop = explain && firstOnly;
      if (!explain) { lastFailedReq = null; lastFailedNeed = null; lastFailedDep = null; }
      if (!explain && staticBlocked.has(task)) return unavailableCheck;
      const { record, category } = task;
      const blockers = explain ? [] : null;
      let blocked = false;
      const add = (kind, detail) => { blocked = true; if (explain) blockers.push(canonicalBlocker(kind, detail)); };
      // The boolean path already tested all immutable guards in staticBlocked.
      // Keep their original order only when building the public explanation.
      if (explain) {
        if (task.unknown.length) add('unsupported', `Some task requirements are not yet supported: ${task.unknown.join(', ')}.`);
        if (record.Categories) add('unsupported', `Special task-group requirements are not yet supported: ${record.Categories.join(', ')}.`);
        if (record.OutputVar) add('unsupported', 'The items this task produces can vary; the picker cannot yet check them.');
        for (const requirement of task.invalidRequirements) add('unsupported', `Unknown ${requirement.field.toLowerCase()} alias ${requirement.token}.`);
        for (const dependency of task.invalidDependencies) add('unsupported', `Unknown task reference ${dependency.token} (${dependency.category}).`);
        for (const id of task.invalidCompletedDependencies) add('unsupported', `Unknown completed task reference ${id}.`);
        for (const target of task.unsupportedCompletedDependencies) add('unsupported', `Completion prerequisite ${target.label} (${target.category}) has unsupported requirements.`);
        if (f2p && record['Not F2P']) add('membership', 'This activity requires membership.');
        const membership = membershipByTask.get(task);
        if (membership.length) { blocked = true; blockers.push(...membership); }
        if (record['Not Skiller'] && on(rules, 'Skiller', false)) add('rule', 'Unavailable under the skiller rule.');
        for (const tag of task.tags) if (!PRESENTATION_RULES.has(tag) && !MAYBE_PRIMARY.has(tag) && !on(rules, tag)) add('rule', `Turned off in Rules: ${tag}.`);
        if (task.level > 1 && task.tags.includes('InsidePOH Primary') && !on(rules, 'InsidePOH', true)) add('rule', 'InsidePOH is disabled for workbench tasks above level 1.');
        if (member.taskStatus?.[task.id]?.backlogged) add('backlog', 'This task is backlogged by the current member.');
      }
      if (record.UnlocksArea && access.blockedAreas?.has(task.rawLabel)) add('access', explain ? `${task.rawLabel} is manually blocked by the current member.` : undefined);
      if (blocked) return explain ? blockers : unavailableCheck;
      if (task.tags.includes('PortSkills') && !canTrainAllPortSkills(levels, caps)) {
        add('training', explain ? 'These goals start when all twelve port skills can reach level 90.' : undefined);
        if (stop) return blockers;
      }
      if (effectiveSlayerLock && !items.has('Slayer points')
        && (record.Shops?.includes('Slayer Rewards') || task.itemRequirements.some(req => (req.alternatives ?? [req.clean]).includes('Slayer points')))) {
        memo?.depend('slayerLock');
        add('slayer-lock', explain ? `Slayer is locked at level ${effectiveSlayerLock.level}; finish or unlock your current Slayer assignment to earn Slayer points.` : undefined);
        if (stop) return blockers;
        if (!explain) {
          if (useWatchers) {
            watchAdd(itemWatchers, 'Slayer points', task.order);
            watchAdd(skillWatchers, 'Slayer', task.order);
            parkOrder(task.order, 0);
          }
          return unavailableCheck;
        }
      }
      const slayerGate = slayerGates.get(task);
      if (slayerGate && !slayerGateStatus(task, slayerGate).open) {
        add('slayer-unlock', explain ? `Requires: ${slayerGate.condition}` : undefined);
        if (stop) return blockers;
        if (!explain) return unavailableCheck;
      }
      const usefulGate = usefulGates.get(task);
      const waiting = usefulGate === 'balloon' && !availableLocation('11060') ? 'Waiting until Entrana is reachable'
        : usefulGate === 'attunement' && !['9011', '14659'].some(availableLocation) ? 'Waiting until a destination or the portal is unlocked'
          : usefulGate === 'nexus' && nexusDestinations.some(clause => !clause.locations.some(availableLocation)) ? 'Waiting until a destination is unlocked'
            : usefulGate === 'cannon' && !cannonAvailable()
              ? 'Waiting until a cannon is available' : null;
      if (waiting) {
        add('useful-unlock', waiting);
        if (stop) return blockers;
        if (!explain) return unavailableCheck;
      }
      // Manual checks need in-game evidence, never inferred map or supply access.
      // A recorded personal completion uses the existing completed-task path.
      for (const reason of task.manualChecks) { add('manual-check', reason); if (stop) return blockers; }
      if (Object.hasOwn(record, 'PersonalQuestProgress')) {
        const prerequisite = personalQuestProgressBlocker(record.PersonalQuestProgress, personallyCompletedQuests);
        if (prerequisite) { add(prerequisite.kind, prerequisite.detail); if (stop) return blockers; }
      }
      const personalAlternative = personalAlternativesBlocker(task.personalAlternatives, personallyCompletedQuests, supportedPersonalCompletions,
        id => byId.get(id)?.label ?? 'the entry confirmation');
      if (personalAlternative) { add(personalAlternative.kind, personalAlternative.detail); if (stop) return blockers; }
      const payment = dialogueSupplyBlocker(task.dialogueSupply, name => hasItem(name, record, category));
      if (payment) { add(payment.kind, payment.detail); if (stop) return blockers; }
      const sourceLocation = sourceLocationBlocker(task.sourceLocations, access);
      if (sourceLocation) { add(sourceLocation.kind, sourceLocation.detail); if (stop) return blockers; }
      for (const id of task.completedDependencies) {
        counters.dependencyChecks++;
        const target = byId.get(id);
        if (target && !completedTask(target)) { add('personal-completion', explain ? `Requires ${target.label} (${target.category}) with personal completion evidence.` : undefined); if (stop) return blockers; }
      }
      if (record.UnlocksArea && !access.areas.has(task.rawLabel) && !access.bases.has(task.rawLabel)) {
        const entrance = access.possibleAreas?.has(task.rawLabel) ?? (entrances.get(task.rawLabel) ?? []).some(availableLocation);
        if (!entrance) { add('access', explain ? `No reachable entrance to ${task.rawLabel}.` : undefined); if (stop) return blockers; }
      }
      if (record.ConnectsSections) {
        if (!array(record.Sections).every(name => /^\d+-\d+$/.test(name) ? access.bases.has(name.split('-')[0]) : access.areas.has(name) || access.bases.has(name))) { add('access', 'Both connected section bases must be unlocked.'); if (stop) return blockers; }
        if (!array(record.Sections).some(availableLocation)) { add('access', 'Neither connected section is reachable.'); if (stop) return blockers; }
      }
      if (!explain && !memo?.active) {
        const failed = failedRequirements.get(task);
        // Any still-missing local condition proves the same boolean rejection,
        // without revisiting earlier successful item/provenance requirements.
        // Raw spatial fields cannot change through Slayer/object publication.
        if (failed && (failed.raw === cachedAccess.shared || !requirementAvailable(failed.requirement, task))) { lastFailedReq = failed.requirement; return unavailableCheck; }
        const spatialFailure = replay.spatialFailures.get(cachedAccess.shared)?.get(task);
        if (spatialFailure) { lastFailedReq = spatialFailure; return unavailableCheck; }
      }
      for (const requirement of task.requirements) if (!requirementAvailable(requirement, task)) {
        add(explain ? requirement.alias && !requirement.alternatives && requirement.clean !== 'Monster[+]' ? 'unsupported' : requirement.field.toLowerCase() : undefined, explain ? `${requirement.field}: ${requirement.displayLabel}${requirement.count > 1 ? ` (need ${requirement.count} distinct alternatives)` : ''}.` : undefined);
        if (stop) return blockers;
        if (!explain) {
          const raw = fixedRequirementFields.has(requirement.field) && requirement.clean !== 'Monster[+]' ? cachedAccess.shared : null;
          failedRequirements.set(task, { requirement, raw });
          if (raw) {
            let failures = replay.spatialFailures.get(raw);
            if (!failures) replay.spatialFailures.set(raw, failures = new Map());
            failures.set(task, requirement);
          }
          lastFailedReq = requirement;
          return unavailableCheck;
        }
      }
      if (!explain) failedRequirements.delete(task);
      if (!explain && !memo?.active && task.needs.length) {
        const failed = failedTrainingNeeds.get(task);
        if (failed && needBlocked(task, failed)) {
          // The original boolean path visits every declared dependency after
          // local conditions pass, even when training already proves rejection.
          counters.dependencyChecks += task.dependencies.length;
          lastFailedNeed = failed;
          return unavailableCheck;
        }
        failedTrainingNeeds.delete(task);
      }
      let failedNeed;
      for (const need of task.needs) {
        const [skill, required] = need;
        if (typeof required !== 'number' || !Number.isFinite(required) || !caps[skill]) {
          failedNeed ??= need;
          add('unsupported', explain ? `Invalid skill requirement ${skill}: ${String(required)}.` : undefined);
          if (stop) return blockers;
          continue;
        }
        if (required > caps[skill] && !(record['Allow Virtual'] && !f2p && required <= 120)) {
          failedNeed ??= need;
          add('membership', explain ? `${skill} ${required} exceeds the ${f2p ? 'free-to-play or saved' : 'real or saved'} level cap ${caps[skill]}.` : undefined);
          if (stop) return blockers;
        } else if (required > (levels[skill] ?? 1) && required > (levels[skill] ?? 1) + boost(skill, task)) {
          failedNeed ??= need;
          add('training', explain ? `${skill} ${required} needs an accessible primary training method or personal level/completion evidence; currently reachable level ${levels[skill] ?? 1}.${disconnectedExplanation()}` : undefined);
          if (stop) return blockers;
        }
      }
      if (!explain && failedNeed) { failedTrainingNeeds.set(task, failedNeed); lastFailedNeed = failedNeed; }
      for (let di = 0; di < task.dependencies.length; di++) {
        const dependency = task.dependencies[di];
        counters.dependencyChecks++;
        if (dependency.alias && !dependency.alternatives) { add('unsupported', `Unknown task alias ${dependency.token}.`); if (stop) return blockers; continue; }
        if (dependency.allSelf) continue;
        const relaxed = anyAchievements ? dependency.relaxedAny : dependency.relaxedAlways;
        const resolved = dependency.resolved;
        const isSlayerQuest = category === 'Slayer' && dependency.category === 'Quest';
        const needed = dependency.count;
        let hitCount = 0;
        if (needed <= 1) {
          for (let i = 0; i < resolved.length; i++) {
            const entry = resolved[i];
            if ((relaxed.size > 0 && relaxed.has(entry.raw)) || (isSlayerQuest ? entry.target && completedTask(entry.target) : valid.has(entry.targetKey))) {
              hitCount = 1; break;
            }
          }
        } else {
          const hits = new Set();
          for (let i = 0; i < resolved.length; i++) {
            const entry = resolved[i];
            if ((relaxed.size > 0 && relaxed.has(entry.raw)) || (isSlayerQuest ? entry.target && completedTask(entry.target) : valid.has(entry.targetKey))) {
              hits.add(entry.targetKey);
              if (hits.size >= needed) break;
            }
          }
          hitCount = hits.size;
        }
        if (hitCount < needed) {
          if (!explain && !lastFailedDep) lastFailedDep = dependency;
          add(explain ? dependency.allUnknown ? 'unsupported' : isSlayerQuest ? 'personal-completion' : 'tasks' : undefined, explain ? `Requires ${dependency.displayLabel} (${dependency.category})${isSlayerQuest ? ' with personal completion evidence' : ''}.` : undefined);
          if (stop) return blockers;
        }
      }
      for (let pi = 0; pi < task.pointChecks.length; pi++) {
        const name = task.pointChecks[pi];
        if (points[name] < record[name]) { add('points', explain ? `${name}: needs ${record[name]}, reachable ${points[name]}.` : undefined); if (stop) return blockers; }
      }
      if (task.requirementAlternatives.length && !task.requirementAlternatives.some(clause =>
        clause.needs.every(([skill, required]) => required <= caps[skill] && required <= (levels[skill] ?? 1))
        && clause.points.every(([name, required]) => points[name] >= required))) {
        add('requirements', explain ? typeof record.RequirementAlternativesDescription === 'string' ? `Requires ${record.RequirementAlternativesDescription}` : `Requires one of: ${task.requirementAlternatives.map(clause => [
          ...clause.needs.map(([skill, required]) => `${skill} ${required}`),
          ...clause.points.map(([name, required]) => `${name === 'TotalLevelNeeded' ? 'total level' : name} ${required}`)
        ].join(' and ')).map(clause => task.requirementAlternatives.length > 1 && clause.includes(' and ') ? `(${clause})` : clause).join(' or ')}.` : undefined);
        if (stop) return blockers;
      }
      if (record.ClueTier) {
        const clues = access.clues.get(record.ClueTier);
        if (!(typeof clues === 'number' ? clues > 0 : clues?.size > 0)) add('clue', explain ? `No accessible ${record.ClueTier} clue location.` : undefined);
      }
      if (explain && usefulGate === 'furniture' && blockers.some(blocker => ['items', 'objects', 'training', 'tasks', 'membership'].includes(blocker.kind))) {
        blockers.unshift({ kind: 'useful-unlock', detail: 'Waiting until you can build it' });
      }
      return explain ? blockers : blocked ? unavailableCheck : availableCheck;
    }
    const sourceIndexes = new Map();
    const sameTables = (a, b) => a === b || Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => v === b[i]);
    const sourceKey = source => {
      if (typeof source === 'string') return `${source}\0${source}\0\0\0\0\0`;
      const sName = source.name ?? source.source ?? source.task ?? source.location ?? '';
      const sType = source.kind ?? source.type ?? '';
      const tables = source.tables;
      return `${sName}\0${sType}\0${source.taskId ?? ''}\0${source.location ?? ''}\0${source.rate ?? ''}\0${source.quantity ?? ''}\0${tables ? (tables.length === 1 ? tables[0] : tables.join('\x01')) : ''}`;
    };
    const matchesSource = (value, source, sName, sType) => sourceName(value) === sName && sourceType(value) === sType
      && value.taskId === source.taskId && value.location === source.location && value.rate === source.rate && value.quantity === source.quantity
      && sameTables(value.tables, source.tables);
    const baseSourceKeys = replay.baseSourceKeys ??= new WeakMap();
    // Most names are probed only a few times per pass. Scanning them is cheaper
    // than keying every source; the scan and the index both return the first
    // strict match in list order, so only repeatedly probed names are indexed.
    const sourceScans = new Map();
    const scanSources = (name, list) => {
      if (list.length <= 4) return true;
      const scans = (sourceScans.get(name) ?? 0) + 1;
      sourceScans.set(name, scans);
      return scans <= 4;
    };
    function addSource(name, source, ownOverride, precomputedKey, cloneOnInsert = false) {
      let list = sources.get(name);
      const isNewList = !list;
      if (isNewList) list = [];
      const sName = sourceName(source), sType = sourceType(source);
      let index = sourceIndexes.get(name);
      let existing, key, slot;
      if (!index && scanSources(name, list)) {
        for (let i = 0; i < list.length; i++) {
          if (matchesSource(list[i], source, sName, sType)) { existing = list[i]; break; }
        }
      } else {
        if (!index) {
          index = new Map(); sourceIndexes.set(name, index);
          for (let i = 0; i < list.length; i++) {
            const value = list[i];
            let vKey = baseSourceKeys.get(value);
            if (vKey === undefined) { vKey = sourceKey(value); baseSourceKeys.set(value, vKey); }
            const vSlot = index.get(vKey);
            if (vSlot === undefined) index.set(vKey, value);
            else if (Array.isArray(vSlot)) vSlot.push(value);
            else index.set(vKey, [vSlot, value]);
          }
        }
        key = precomputedKey ?? baseSourceKeys.get(source);
        if (key === undefined) { key = sourceKey(source); if (typeof source === 'object' && source !== null) baseSourceKeys.set(source, key); }
        slot = index.get(key);
        // Keep the original strict predicate: string keys can collide for null,
        // undefined or nonfinite quantities, and the first match is authoritative.
        if (slot !== undefined) {
          if (Array.isArray(slot)) {
            for (let i = 0; i < slot.length; i++) {
              if (matchesSource(slot[i], source, sName, sType)) { existing = slot[i]; break; }
            }
          } else if (matchesSource(slot, source, sName, sType)) {
            existing = slot;
          }
        }
      }
      const own = ownOverride !== undefined ? ownOverride : source.own;
      if (!existing) {
        const record = cloneOnInsert ? { ...source, own } : source;
        list.push(record); memo?.invalidate(list);
        if (isNewList) sources.set(name, list);
        if (index) {
          if (key !== undefined) baseSourceKeys.set(record, key);
          if (slot === undefined) index.set(key, record);
          else if (Array.isArray(slot)) slot.push(record);
          else index.set(key, [slot, record]);
        }
        if (!fastStatus) obligationCache.clear();
        wakeList(itemWatchers, name);
        return true;
      }
      if (own === true && existing.own !== true) { existing.own = true; memo?.invalidate(list); ownItems.add(name); if (!fastStatus) obligationCache.clear(); wakeList(itemWatchers, name); return true; }
      if (source.primary === true && existing.primary !== true) { existing.primary = true; memo?.invalidate(list); if (!fastStatus) obligationCache.clear(); wakeList(itemWatchers, name); return true; }
      return false;
    }
    function primaryEligible(task, forSelection = false) {
      if (!task.record.Primary) return false;
      if (unsupportedTasks.has(task)) return false;
      if (!forSelection && processingTasks.has(task) && !admitted.has(task.id) && !completedTask(task)) return false;
      if (task.hasSecondaryPrimaryTag && !on(rules, 'Secondary Primary', false)) return false;
      const maybeTags = task.maybePrimaryTags;
      for (let i = 0; i < maybeTags.length; i++) {
        const tag = maybeTags[i];
        if (!on(rules, tag)) return false;
      }
      const starred = task.starredItemRequirements;
      for (let i = 0; i < starred.length; i++) {
        const requirement = starred[i];
        const names = requirement.alternatives ?? [requirement.clean];
        let anyPrimary = false;
        for (let j = 0; j < names.length; j++) {
          const list = sourceList(names[j]);
          for (let k = 0; k < list.length; k++) if (sourcePrimary(list[k])) { anyPrimary = true; break; }
          if (anyPrimary) break;
        }
        if (!anyPrimary) return false;
      }
      return task.record.Primary;
    }
    const literalOutputCache = replay.literalOutputCache ??= new Map();
    function outputItems(task, output, path = [], probability = 1, ratesPath = [], quantity = '1') {
      if (!path.length) {
        const table = definitions.skillItems?.[task.category]?.[output] ?? code.dropTables?.[output];
        if (!table) {
          if (typeof output !== 'string') return [];
          let literal = literalOutputCache.get(output);
          if (!literal) { literal = [{ name: output }]; literalOutputCache.set(output, literal); }
          return literal;
        }
        const cacheKey = keyOf(task.category, output);
        if (outputCache.has(cacheKey)) return outputCache.get(cacheKey);
        const result = [];
        for (const [item, rates] of Object.entries(table)) {
          const rows = typeof rates === 'string' ? [[rates.split('@')[1] ?? '1', rates.split('@')[0]]] : Object.entries(rates ?? {});
          for (const [childQuantity, rate] of rows) {
            const amount = /^\d+$/.test(quantity) && /^\d+$/.test(childQuantity) ? String(Number(quantity) * Number(childQuantity)) : `${quantity} × ${childQuantity}`;
            result.push(...outputItems(task, item, [output], composeDropRates(probability, parseOutputRate(rate)), [String(rate ?? '')], amount));
          }
        }
        outputCache.set(cacheKey, result);
        return result;
      }
      if (path.includes(output)) return [];
      const table = definitions.skillItems?.[task.category]?.[output] ?? code.dropTables?.[output];
      if (!table) {
        if (typeof output !== 'string' || ratesPath.length && !on(rules, 'Rare Drop', true) && !passesRateCutoff(probability, rules)) return [];
        const rate = ratesPath.join(' × ');
        return [{ name: output, ...(ratesPath.length ? { rate, probability, quantity, tables: path, ...rateEvidence(rate, probability) } : {}) }];
      }
      const result = [];
      for (const [item, rates] of Object.entries(table)) {
        const rows = typeof rates === 'string' ? [[rates.split('@')[1] ?? '1', rates.split('@')[0]]] : Object.entries(rates ?? {});
        for (const [childQuantity, rate] of rows) {
          const amount = /^\d+$/.test(quantity) && /^\d+$/.test(childQuantity) ? String(Number(quantity) * Number(childQuantity)) : `${quantity} × ${childQuantity}`;
          result.push(...outputItems(task, item, [...path, output], composeDropRates(probability, parseOutputRate(rate)), [...ratesPath, String(rate ?? '')], amount));
        }
      }
      return result;
    }
    let publicationReads;
    function outputGate(name, task, kind = 'task', evidence = {}) {
      if (effectiveSlayerLock && name === 'Slayer points' && isSlayerAssignmentTask(task)) return false;
      if (itemMembershipBlocker(name, f2p, definitions)) return false;
      if ((evidence.tables ?? []).some(table => sourceMembershipBlocker('DropItem', name, f2p, table))) return false;
      if (access.backloggedSources?.items?.[name]) return false;
      const satisfies = value => value === undefined || value === true || (Array.isArray(value) ? value.every(satisfies) : value && typeof value === 'object' && Object.entries(value).every(([label, category]) => {
        const key = keyOf(category, label), present = observeCapabilityTask(key);
        publicationReads?.set(key, present);
        return present;
      }));
      for (const { source, requirements, effigies } of outputGates.get(name) ?? []) {
        if (source === undefined || source === task.rawLabel || source?.endsWith('-source') && task.rawLabel.toLowerCase().includes(source.slice(0, -7).toLowerCase()) || source === '' && (kind === 'drop' || effigies && kind === 'task' && task.category === 'Slayer' && task.record.Source === 'drop')) {
          if (effigies && !on(rules, 'Ancient Effigies', true)) return false;
          if (!satisfies(requirements)) return false;
        }
      }
      return true;
    }
    function materialize(task, multi = false) {
      // Completion remains personal prerequisite evidence; it cannot manufacture
      // supplies through a currently members-only activity.
      if (f2p && (task.record['Not F2P'] || membershipByTask.get(task).length
        || task.needs.some(([skill, level]) => typeof level === 'number' && level > f2pCap(skill)))) return false;
      if (unsupportedTasks.has(task)) return false;
      // A recorded purchase does not make future goods free or preserve an
      // inaccessible seller. Recheck payment/source capability on this adapter.
      if (task.dialogueSupply && check(task).length) return false;
      if (sourceLocationBlocker(task.sourceLocations, access)) return false;
      if (processingTasks.has(task) && !admitted.has(task.id) && !completedTask(task) && !(multi && multiAdmitted.has(task.id))) return false;
      let modes = publications.get(task);
      const previousPublication = modes?.get(multi);
      const accessSensitive = task.accessSensitiveMaterialize;
      if (previousPublication && (!accessSensitive || previousPublication.access === cachedAccess) && previousPublication.settled) return false;
      let changed = false;
      const own = obligation(task);
      const primary = !multi && !!primaryEligible(task);
      if (previousPublication && (!accessSensitive || previousPublication.access === cachedAccess) && previousPublication.own === own
        && previousPublication.primary === primary && sameTaskReads(previousPublication)) return false;
      const reads = publicationReads = new Map();
      const remember = () => {
        if (!modes) { modes = new Map(); publications.set(task, modes); }
        const settled = !accessSensitive && !(effectiveSlayerLock && isSlayerAssignmentTask(task)) && own && (multi || primary || !task.record.Primary) && reads.size === 0;
        modes.set(multi, { access: cachedAccess, own, primary, reads, settled });
        if (settled && !multi) settledNormal[task.order] = 1;
        publicationReads = undefined;
      };
      if (!fastStatus && own && !ownTaskKeys.has(task.key)) { ownTaskKeys.add(task.key); obligationCache.clear(); changed = true; }
      for (const output of array(task.record.Output)) for (const { name, ...evidence } of outputItems(task, output)) if (outputGate(name, task, 'task', evidence)) {
        if (!items.has(name)) { items.add(name); changed = true; }
        if (own && !ownItems.has(name)) { ownItems.add(name); changed = true; }
        changed = addSource(name, { kind: 'task', name: task.rawLabel, taskId: task.id, category: task.category, ...evidence,
          ...(task.dialogueSupply ? { dialogueSupply: structuredClone(task.dialogueSupply), balanceVerified: false, renewable: true } : {}),
          own, ...(multi ? { processingMode: 'multi', producerLevel: task.level } : {}), ...(task.record.Source ? { sourceKind: task.record.Source } : {}), primary: primary && (!Object.hasOwn(evidence, 'probability') || passesRateCutoff(evidence.probability, rules, 'primary')) }) || changed;
      }
      if (multi) { remember(); return changed; }
      for (const name of array(task.record['Output Object'])) if (typeof name === 'string') for (const object of code.objectsPlus?.[name] ?? [name]) {
        if (sourceMembershipBlocker('Object', object, f2p)) continue;
        if (access.backloggedSources?.objects?.[object]) continue;
        const previous = producedObjects.get(object), locations = [...new Set([...(previous?.locations ?? []), ...array(task.record.Chunks).filter(availableLocation)])];
        if (!previous || own && !previous.own || locations.length !== previous.locations.length) changed = true;
        producedObjects.set(object, { taskId: task.id, own: own || previous?.own === true, locations });
        if (proof) proof.producedObject(object, task, own);
      }
      for (const name of array(task.record.Reward)) if (typeof name === 'string' && outputGate(name, task, 'reward')) {
        if (!items.has(name)) { items.add(name); changed = true; }
        if (own && !ownItems.has(name)) { ownItems.add(name); changed = true; }
        changed = addSource(name, { kind: 'reward', name: task.rawLabel, taskId: task.id, own }) || changed;
      }
      remember();
      return changed;
    }
    function xpContributors(skill) {
      if (!caps[skill]) return [];
      const totals = new Map();
      const add = (task, amount) => {
        if (!task || !Number.isFinite(amount) || amount <= 0) return;
        totals.set(task, (totals.get(task) ?? 0) + amount);
      };
      for (const task of pointTasks) if (valid.has(task.key)) {
        const amount = task.record.XpReward?.[skill];
        if (typeof amount === 'number') add(task, amount);
      }
      for (const { category, rawLabel, allocation } of xpAllocations) {
        const key = keyOf(category, rawLabel);
        const task = byKey.get(key);
        if (valid.has(key) && !authoredXpTasks.has(task?.id) && Object.hasOwn(allocation, skill)) add(task, Number(allocation[skill]));
      }
      for (const task of pointTasks) if (valid.has(task.key) && authoredXpTasks.has(task.id)) {
        const allocation = xpChoiceAllocation(task, member.xpChoices[task.id]);
        if (Object.hasOwn(allocation, skill)) add(task, Number(allocation[skill]));
      }
      return [...totals.entries()].map(([task, amount]) => ({ task, amount }));
    }
    function proofEnvironment() {
      return { available: requirementNameAvailable, sources: sourceList, matches: matchesItemSources, get access() { return access; }, valid, levels, passive,
        observed: observedProgress, controls: playerControls, caps, anyAchievements, rules, ownLocation,
        ownBase: id => ownAccess.bases.has(id), ownClue: tier => (ownAccess.clues.get(tier) ?? 0) > 0,
        monsterGate: name => bossGateData.some(gate => gate.monsters?.includes(name)) ? 'boss-gates' : null,
        slayerMonsterLevel: name => Object.hasOwn(definitions.slayerMonsters ?? {}, name) ? Number(definitions.slayerMonsters[name]) : null,
        slayerGateInfo: task => {
          const gate = slayerGates.get(task);
          if (!gate) return null;
          return { gate, status: slayerGateStatus(task, gate),
            entranceTaskKey: gate.entrance ? slayerEntranceTasks.get(gate.entrance.questTask) : undefined };
        },
        xpContributors,
        // Usefulness waits are not compiled requirements; the proof reports them as a gap.
        usefulGate: task => ['balloon', 'attunement', 'nexus', 'cannon'].includes(usefulGates.get(task)) };
    }
    function updateSkills() {
      let changed = false;
      const seed = (skill, own = true, task, innate) => {
        if (!trained.has(skill)) { if (proof) proof.seed(skill, own, task, proofEnvironment(), innate); trained.add(skill); levels[skill] = caps[skill]; wakeList(skillWatchers, skill); changed = true; }
        if (own) ownTraining.add(skill);
        // Partner-training attribution is read only for skills without own
        // training, and ownTraining only grows during the pass.
        else if (!ownTraining.has(skill)) {
          const locations = task?.requirements.flatMap(requirement => (requirement.alternatives ?? [requirement.clean]).flatMap(name => {
            if (requirement.field === 'Chunks') return [name];
            if (requirement.field === 'Items') return sourceList(name).filter(source => !source.own).map(source => source.location).filter(Boolean);
            const kinds = requirement.field === 'Mix' ? ['NPC', 'Monster'] : [{ Objects: 'Object', NPCs: 'NPC', Monsters: 'Monster', Monster: 'Monster', Shops: 'Shop' }[requirement.field]];
            return kinds.flatMap(kind => [...(access.locations.get(`${kind}:${name}`) ?? [])]);
          })) ?? [];
          const names = state.members.filter(owner => owner.id !== memberId && owner.unlocked?.some(base => connections?.byChunk[base]?.connected && (!locations.length || locations.some(location => location.split('-')[0] === base)))).map(owner => owner.name || owner.id);
          trainingVia.set(skill, new Set([...(trainingVia.get(skill) ?? []), ...names]));
        }
      };
      for (const [skill, active] of Object.entries(playerControls.primaryOverrides)) if (active === true && caps[skill] && !ownTraining.has(skill)) seed(skill);
      if (access.monsters.size) {
        const ownMonster = ownAccess.monsters.size > 0;
        for (const skill of MONSTER_TRAINING) if (!ownTraining.has(skill)) seed(skill, ownMonster, undefined, { kind: 'monster' });
        if (!ownTraining.has('Ranged')) {
          const hasRanged = own => rangedAmmoEntries.some(entry =>
            (entry.noAmmo || entry.ammoItems.some(item => ordinaryItem(item, own)))
            && entry.weapons.some(([weapon, req]) => req <= passive.Ranged && ordinaryItem(weapon, own)));
          if (trained.has('Ranged') ? (ownMonster && hasRanged(true)) : hasRanged(false)) {
            seed('Ranged', ownMonster && hasRanged(true), undefined, { kind: 'ranged' });
          }
        }
      }
      if (!ownTraining.has('Prayer')) {
        if (trained.has('Prayer')) {
          if (boneItemsList.some(item => ordinaryItem(item, true))) seed('Prayer', true, undefined, { kind: 'prayer' });
        } else if (boneItemsList.some(item => ordinaryItem(item))) {
          seed('Prayer', boneItemsList.some(item => ordinaryItem(item, true)), undefined, { kind: 'prayer' });
        }
      }
      const smithingAllowed = on(rules, 'Smithing by Smelting', false) || access.objects.has('Anvil') || access.objects.has('Rusted anvil');
      for (let i = 0; i < primarySkillTasks.length; i++) {
        const task = primarySkillTasks[i];
        if (!valid.has(task.key) || !caps[task.category]) continue;
        const needSlayerRelease = effectiveSlayerLock && task.category === 'Slayer';
        if (ownTraining.has(task.category) && !needSlayerRelease) continue;
        if (f2p && (task.record['Not F2P'] || membershipByTask.get(task).length)) continue;
        if (task.category === 'Smithing' && !smithingAllowed) continue;
        if (!primaryEligible(task)) continue;
        if (task.level <= passive[task.category] || task.level <= passive[task.category] + boost(task.category, task)) {
          if (needSlayerRelease && !/Receive a slayer assignment from |Reaper assignment/i.test(task.rawLabel) && releaseSlayerLock({ kind: 'primary-method', taskId: task.id })) {
            changed = true;
            refreshSlayerLevel();
          }
          if (!ownTraining.has(task.category)) {
            seed(task.category, obligation(task) && task.itemRequirements.every(requirement => ownRequirement(requirement, task, new Set(), false)), task);
          }
        }
      }
      if (!ownTraining.has('Combat')) {
        const combatSkills = [...MONSTER_TRAINING, 'Ranged', 'Magic', 'Necromancy'];
        if (combatSkills.some(skill => trained.has(skill))) seed('Combat', combatSkills.some(skill => ownTraining.has(skill)), undefined, { kind: 'combat', skills: combatSkills });
      }
      return changed;
    }
    function updatePoints() {
      points = { QuestPointsNeeded: 0, KudosNeeded: 0, CombatScoreNeeded: 0, TotalLevelNeeded: Object.entries(levels).filter(([skill]) => skill !== 'Combat').reduce((sum, [, level]) => sum + level, 0), TotalVirtualLevelNeeded: Object.entries(levels).filter(([skill]) => skill !== 'Combat').reduce((sum, [skill, level]) => sum + (trained.has(skill) && !f2p ? 120 : level), 0) };
      const xp = {};
      for (const task of pointTasks) if (valid.has(task.key)) {
        points.QuestPointsNeeded += Number(task.record.QuestPoints ?? 0);
        points.KudosNeeded += Number(task.record.Kudos ?? 0);
        points.CombatScoreNeeded += Number(task.record.CombatScore ?? 0);
        for (const [skill, amount] of Object.entries(task.record.XpReward ?? {})) if (typeof amount === 'number') xp[skill] = (xp[skill] ?? 0) + amount;
      }
      for (const { category, rawLabel, allocation } of xpAllocations) {
        const task = byKey.get(keyOf(category, rawLabel));
        if (valid.has(keyOf(category, rawLabel)) && !authoredXpTasks.has(task?.id)) for (const [skill, amount] of Object.entries(allocation)) if (caps[skill] && Number.isFinite(Number(amount))) xp[skill] = (xp[skill] ?? 0) + Number(amount);
      }
      for (const task of pointTasks) if (valid.has(task.key) && authoredXpTasks.has(task.id)) {
        for (const [skill, amount] of Object.entries(xpChoiceAllocation(task, member.xpChoices[task.id]))) if (caps[skill]) xp[skill] = (xp[skill] ?? 0) + amount;
      }
      let changed = false;
      for (const [skill, amount] of Object.entries(xp)) if (caps[skill]) {
        const next = Math.min(caps[skill], experienceLevel(amount));
        if (next > passive[skill]) { passive[skill] = next; if (!trained.has(skill)) { levels[skill] = next; wakeList(skillWatchers, skill); } changed = true; }
      }
      return changed;
    }
    const cloneBackloggedSources = map => {
      if (!map || typeof map !== 'object') return map;
      const out = {};
      for (const kind in map) {
        if (!Object.hasOwn(map, kind)) continue;
        const bucket = map[kind];
        out[kind] = bucket && typeof bucket === 'object' ? { ...bucket } : bucket;
      }
      return out;
    };
    const serializeAccess = value => ({ bases: [...value.bases], sections: [...value.sections], components: [...value.components], compatibilitySections: [...value.compatibilitySections], areas: [...value.areas], blockedAreas: [...value.blockedAreas], objects: [...value.objects], npcs: [...value.npcs], monsters: [...value.monsters], shops: [...value.shops], spawns: Object.fromEntries(value.spawns), questSteps: Object.fromEntries(value.questSteps), clues: Object.fromEntries(value.clues), locations: Object.fromEntries(value.locations), diagnostics: value.diagnostics, possibleAreas: [...value.possibleAreas], entranceSources: Object.fromEntries(value.entranceSources), backloggedSources: cloneBackloggedSources(value.backloggedSources) });
    const processingAccess = () => {
      if (!on(rules, 'Boosting', false) || !processingBoostFields.length) return emptyProcessingAccess;
      // Preserve the full serializer's behavior for custom non-array fields.
      if (processingBoostFields.some(field => !processingSetFields.has(field) || !(access[field] instanceof Set))) return serializeAccess(access);
      return Object.fromEntries(processingBoostFields.map(field => [field, [...access[field]]]));
    };
    let processing, setWinners;
    while (true) {
      let changed = true;
      const roundStart = counters.passes;
      while (changed && counters.passes - roundStart < compiled.length + 2) {
        if (proof && (proof.expired() || howRequest.cancelled?.())) {
          const error = new Error('Proof replay budget exceeded.');
          error.proof = proof.finish(howRequest.taskId, { tasks: [] }, howRequest.context); throw error;
        }
        if (cancelled?.()) throw createEvaluationCancelledError();
        counters.passes++; changed = false;
        memo?.nextPass();
        obligationCache.clear();
        refreshAccess(producedObjects.size > 0); counters.accessPasses++;
        if (refreshBossGates(gateItem)) changed = true;
        const bossMutated = restrictGatedBosses(access);
        if (access !== ownAccess) restrictGatedBosses(ownAccess);
        const priorLock = effectiveSlayerLock;
        releaseForTargets(access);
        if (priorLock && !effectiveSlayerLock) { changed = true; refreshSlayerLevel(); }
        const slayerBoost = boostingEnabled ? (monster => boost('Slayer', { record: {}, rawLabel: `Kill X ~|${monster}|~` })) : undefined;
        const slayerMutated = restrictSlayerMonsters(access, levels.Slayer, slayerBoost);
        if (access !== ownAccess) restrictSlayerMonsters(ownAccess, levels.Slayer, slayerBoost);
        let producedKey = '';
        for (const [name, source] of producedObjects) {
          access.objects.add(name); access.locations.set(`Object:${name}`, new Set(source.locations));
          if (definitions.objectItems?.[name]) producedKey += `${name}:${source.locations.join(',')}\0`;
          if (source.own) { ownAccess.objects.add(name); ownAccess.locations.set(`Object:${name}`, new Set(source.locations.filter(ownLocation))); }
        }
        syncSpatialWatchers();
        const slayerKey = !slayerMutated ? 'none' : boostingEnabled ? null : `${levels.Slayer}:${unlockedSlayerCap}`;
        base = collectSources(slayerMutated, slayerKey, bossMutated ? bossRestrictionSig() : '', producedKey);
        if (!baseUnchanged) {
          const baseOwnership = computeBaseOwnership();
          const baseFlags = baseOwnership?.flags ?? null;
          const baseOwnCounts = baseOwnership?.ownCounts ?? null;
          const sameOwn = cachedAccess.own === lastMergedOwnAccess && previousBaseOwnObjects === lastMergedOwnObjects;
          let yieldingProducedSig = '';
          for (const [objName, source] of producedObjects) {
            if (definitions.objectItems?.[objName]) yieldingProducedSig += `${objName}:${source.locations.join(',')}\0`;
          }
          const sameProduced = yieldingProducedSig === lastMergedProducedSig;
          const monotoneAccess = access.spawns.size >= lastMergedSpawns && access.shops.size >= lastMergedShops
            && access.monsters.size >= lastMergedMonsters && access.objects.size >= lastMergedObjects
            && ownAccess.sections.size >= lastMergedOwnSections;
          const canSkipUnchanged = !proof && sameProduced && monotoneAccess;
          for (const name of base.items) if (!items.has(name)) { items.add(name); wakeList(itemWatchers, name); changed = true; }
          for (const [name, list] of base.sources) {
            if (canSkipUnchanged && list.length === lastMergedBaseLen.get(name)) {
              if (sameOwn || lastMergedAllOwn.get(name) === true) continue;
              const ownCount = baseOwnCounts ? baseOwnCounts.get(name) : list.length;
              if (ownCount === lastMergedOwnCount.get(name)) continue;
            }
            const saved = baseFlags?.get(name);
            let ownCount = 0;
            for (let i = 0; i < list.length; i++) {
              const src = list[i];
              const own = saved ? saved[i] : true;
              if (own) ownCount++;
              if (!proof && (mergedBaseTrue.has(src) || (!own && mergedBaseFalse.has(src)))) continue;
              addSource(name, src, own, undefined, true);
              if (!proof) {
                if (own) mergedBaseTrue.add(src);
                else mergedBaseFalse.add(src);
              }
            }
            lastMergedBaseLen.set(name, list.length);
            lastMergedOwnCount.set(name, ownCount);
            if (ownCount === list.length) lastMergedAllOwn.set(name, true);
            else lastMergedAllOwn.delete(name);
          }
          lastMergedOwnAccess = cachedAccess.own;
          lastMergedOwnObjects = previousBaseOwnObjects;
          lastMergedProducedSig = yieldingProducedSig;
          lastMergedSpawns = access.spawns.size;
          lastMergedShops = access.shops.size;
          lastMergedMonsters = access.monsters.size;
          lastMergedObjects = access.objects.size;
          lastMergedOwnSections = ownAccess.sections.size;
        }
        changed = updateSkills() || changed;
        changed = updatePoints() || changed;
        if (uniqueTaskKeys && validRowsDirty) { validRows.sort((a, b) => a.order - b.order); validRowsDirty = false; }
        for (const task of uniqueTaskKeys ? validRows : compiled) if (!settledNormal[task.order] && (uniqueTaskKeys || valid.has(task.key)) && (task.hasOutputs || (!fastStatus && !ownTaskKeys.has(task.key)))) changed = materialize(task) || changed;
        counters.checks += blockedCheckCount;
        if (seedStatus) {
          // Seeded validity: no discovery scan.
        } else if (useWatchers) {
          counters.checks += parkedChecks;
          counters.dependencyChecks += parkedDepChecks;
          inScanLoop = true;
          for (let w = 0; w < activeMask.length; w++) {
            if ((w & 7) === 0 && cancelled?.()) throw createEvaluationCancelledError();
            let word = activeMask[w];
            while (word !== 0) {
              const bit = 31 - Math.clz32(word & -word);
              const order = (w << 5) + bit;
              currentScanOrder = order;
              const task = compiled[order];
              if (check(task).length === 0) {
                admitTask(task); changed = true;
                materialize(task);
              } else {
                parkFailedTask(task);
              }
              word = activeMask[w] & (~0 << (bit + 1));
              if (bit === 31) break;
            }
          }
          inScanLoop = false;
          currentScanOrder = -1;
        } else {
          for (const task of checkableTasks) if ((!discoveryTasks || discoveryTasks.has(task)) && !valid.has(task.key) && (!processingTasks.has(task) || admitted.has(task.id)) && check(task).length === 0) {
            admitTask(task); changed = true;
            materialize(task);
          }
        }
        for (const task of multiRows) if (!valid.has(task.key) && check(task).length === 0) changed = materialize(task, true) || changed;
        if (discoveryExpanded) { changed = true; discoveryExpanded = false; }
      }
      updatePoints();
      setWinners = new Map();
      for (let i = 0; i < setTasks.length; i++) {
        const task = setTasks[i];
        if (!valid.has(task.key) || !obligation(task)) continue;
        const previous = setWinners.get(task.record.Set);
        if (!previous || Number(task.record.Priority ?? Infinity) < Number(previous.record.Priority ?? Infinity)) setWinners.set(task.record.Set, task);
      }
      const hasSeededProcessingBoost = () => {
        if (!boostingEnabled) return false;
        for (let i = 0; i < processingBoostEntries.length; i++) {
          const [name, field] = processingBoostEntries[i];
          if (field === 'items') {
            if (items.has(name) && !sourceList(name).some(s => s.processingMode !== 'multi' && s.kind !== 'task' && s.kind !== 'reward')) return true;
          } else if (access[field]?.has(name)) {
            return true;
          }
        }
        return false;
      };
      const buildClosureInvariant = (candidateRows, proc) => {
        if (Object.keys(proc.sourceExclusions).length > 0 || hasSeededProcessingBoost()) return null;
        const parts = [];
        const winners = [...setWinners.entries()].map(([setName, task]) => `${setName}=${task.key}`).sort();
        parts.push(winners.join('|'));
        const skillSig = [];
        for (const skill of processingSkills) if (skillCaps[skill]) skillSig.push(`${skill}:${passive[skill]}:${trained.has(skill) ? 1 : 0}`);
        parts.push(skillSig.join('|'));
        parts.push((proc.conditionalTaskIds ?? []).join(','));
        parts.push((proc.groupMembers ?? []).join('|'));
        const avail = [];
        for (let i = 0; i < candidateRows.length; i++) {
          const row = candidateRows[i];
          if (row.status === 'available' && !row.personalCompleted && recipeIds.has(row.id)) {
            avail.push(`${row.id}:${proc.effectiveLevels[row.id] ?? row.level}:${row.processingPrimary ? 1 : 0}`);
          }
        }
        parts.push(avail.join(','));
        return parts.join('\n');
      };
      if (projectOnly) {
        if (expectedClosure) {
          const noOutclassed = setWinners.size === expectedClosure.setWinners.length
            && expectedClosure.setWinners.every(([setName, winnerKey]) => setWinners.get(setName)?.key === winnerKey);
          if (!noOutclassed || hasSeededProcessingBoost()) {
            if (projectionFast) { obligationCache.release(); ownRootProofs.clear(); }
            return { speculativeMiss: true };
          }
          const checksBeforeSelection = counters.checks, dependenciesBeforeSelection = counters.dependencyChecks;
          const processingRows = [];
          for (const task of processingRowsForDiscovery) {
            const personalCompleted = completedTask(task);
            if (uniqueTaskKeys && staticBlocked.has(task) && !personalCompleted) continue;
            const blocked = valid.has(task.key) ? membershipByTask.get(task).length > 0 || f2p && task.record['Not F2P']
              : check(task).length > 0;
            const winner = setWinners.get(task.record.Set);
            const unavailable = blocked || task.category === 'Extra' && winner && winner.key !== task.key && valid.has(task.key);
            if (unavailable && !personalCompleted
              && !(valid.has(task.key) && ['Nonskill', 'Farming'].includes(task.category))) continue;
            processingRows.push({ id: task.id, category: task.category, rawLabel: task.rawLabel, level: task.level, record: task.record,
              personalCompleted, processingPrimary: !unavailable && !!primaryEligible(task, true), status: unavailable ? 'blocked' : 'available' });
          }
          const specProcessing = selectProcessingSources(processingRows, [...items].map(name => ({ name, sources: sourceList(name) })),
            Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, { passiveLevel: passive[skill], primary: trained.has(skill),
              manualPrimary: playerControls.primaryOverrides[skill] === true }])), rules, definitions,
            processingAccess(), ordinaryProcessingInput);
          counters.checks = checksBeforeSelection;
          counters.dependencyChecks = dependenciesBeforeSelection;
          const specAdmitted = new Set(specProcessing.eligibleTaskIds.filter(id => recipeIds.has(id)));
          const specMulti = new Set(specProcessing.multiTaskIds.filter(id => recipeIds.has(id)));
          const specInvariant = buildClosureInvariant(processingRows, specProcessing);
          const exactMatch = specInvariant !== null && specInvariant === expectedClosure.invariant
            && specAdmitted.size === expectedClosure.admitted.size
            && specMulti.size === expectedClosure.multiAdmitted.size
            && [...expectedClosure.admitted].every(id => specAdmitted.has(id))
            && [...expectedClosure.multiAdmitted].every(id => specMulti.has(id));
          if (!exactMatch) {
            const groupWinnersPreserved = expectedClosure.groupWinners === null
              ? specProcessing.groupWinners === null
              : Array.isArray(expectedClosure.groupWinners) && Array.isArray(specProcessing.groupWinners) && (() => {
                  const nextWinners = new Map();
                  for (let i = 0; i < specProcessing.groupWinners.length; i++) {
                    const entry = specProcessing.groupWinners[i];
                    nextWinners.set(entry[0], entry);
                  }
                  return expectedClosure.groupWinners.every(([groupKey, winnerId, oldLevel]) => {
                    const next = nextWinners.get(groupKey);
                    return next && next[1] === winnerId && next[2] >= oldLevel;
                  });
                })();
            const monotoneOk = groupWinnersPreserved
              && Object.keys(specProcessing.sourceExclusions).length === 0
              && specMulti.size === expectedClosure.multiAdmitted.size
              && [...expectedClosure.multiAdmitted].every(id => specMulti.has(id))
              && specAdmitted.size >= expectedClosure.admitted.size
              && [...expectedClosure.admitted].every(id => specAdmitted.has(id));
            if (monotoneOk && specAdmitted.size === expectedClosure.admitted.size) {
              // Seeded admitted recipes are a proven subset of lfp(F_new) and
              // form a fixed point of F_new, so they equal lfp(F_new).
              expectedClosure.monotoneExact = true;
            } else if (monotoneOk && specAdmitted.size > expectedClosure.admitted.size) {
              // Pure monotone growth from a verified least fixed point: resume
              // this generator in discovery mode instead of restarting from empty.
              const continuation = yield { monotoneGrowth: true, processing: specProcessing };
              if (!continuation) break;
              projectOnly = false;
              expectedClosure = null;
              admitted = continuation.admitted;
              if (useWatchers) for (const task of processingTasks) {
                if (admitted.has(task.id) && !parkedState[task.order] && isTaskEligible(task)) setActive(task.order);
              }
              continue;
            } else {
              if (projectionFast) { obligationCache.release(); ownRootProofs.clear(); }
              return { speculativeMiss: true };
            }
          }
        }
        break;
      }
      // Frontier discovery needs availability and declared recipe facts, not the
      // expensive public explanations, source provenance and equipment result.
      // Suspend here so only the stable replay builds that final projection.
      const checksBeforeSelection = counters.checks, dependenciesBeforeSelection = counters.dependencyChecks;
      const processingRows = [];
      for (const task of replay.fullDiscovery ? compiled : discoveryRows) {
        const blocked = valid.has(task.key) ? membershipByTask.get(task).length > 0 || f2p && task.record['Not F2P']
          : check(task).length > 0;
        const winner = setWinners.get(task.record.Set);
        const unavailable = blocked || task.category === 'Extra' && winner && winner.key !== task.key && valid.has(task.key);
        const personalCompleted = completedTask(task);
        if (!replay.fullDiscovery && unavailable && !personalCompleted
          && !(valid.has(task.key) && ['Nonskill', 'Farming'].includes(task.category))) continue;
        processingRows.push({ id: task.id, category: task.category, rawLabel: task.rawLabel, level: task.level, record: task.record,
          personalCompleted, processingPrimary: !unavailable && !!primaryEligible(task, true), status: unavailable ? 'blocked' : 'available' });
      }
      processing = selectProcessingSources(processingRows, [...items].map(name => ({ name, sources: sourceList(name) })),
        Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, { passiveLevel: passive[skill], primary: trained.has(skill),
          manualPrimary: playerControls.primaryOverrides[skill] === true }])), rules, definitions,
        processingAccess(), ordinaryProcessingInput);
      // Public counters describe the final capability/explanation pass, as before.
      counters.checks = checksBeforeSelection;
      counters.dependencyChecks = dependenciesBeforeSelection;
      const continuation = yield processing;
      if (!continuation) break;
      admitted = continuation.admitted;
      if (useWatchers) for (const task of processingTasks) {
        if (admitted.has(task.id) && !parkedState[task.order] && isTaskEligible(task)) setActive(task.order);
      }
    }
    if (seedStatus && producedObjects.size) {
      for (const name of producedObjects.keys()) if (playSourceLocationObjects.has(name)) {
        if (projectionFast) { obligationCache.release(); ownRootProofs.clear(); }
        return { fastPlayDeclined: 'produced-object-location' };
      }
    }
    let disconnectedDetail;
    function disconnectedExplanationValue() {
      return disconnectedDetail ??= [...new Map(Object.values(connections?.byChunk ?? {}).filter(entry => !entry.connected).map(entry => [entry.ownerId, entry])).values()]
        .map(entry => ` ${entry.ownerName}'s chunks are not connected for ${member.name || memberId}: ${entry.reason}.`).join('');
    }
    memo?.root('disconnectedDetail', disconnectedExplanationValue);
    function disconnectedExplanation() {
      memo?.depend('disconnectedDetail');
      return disconnectedExplanationValue();
    }
    const hideSkills = !on(rules, 'Skills', true), hideQuests = !on(rules, 'Quests', true),
      hideDiaries = !on(rules, 'Achievement', true), wholeQuests = on(rules, 'Show Quest Tasks Complete', false),
      smithingPrimary = on(rules, 'Smithing by Smelting', false) || access.objects.has('Anvil') || access.objects.has('Rusted anvil');
    // How consumes only the subject's status after the complete capability
    // replay. Other rows' display/source projections cannot change its proof.
    let nonOwnItems;
    const getNonOwnItems = () => {
      if (!nonOwnItems) {
        nonOwnItems = new Set();
        for (const [name, list] of sources) {
          for (let i = 0; i < list.length; i++) if (list[i].own !== true) { nonOwnItems.add(name); break; }
        }
      }
      return nonOwnItems;
    };
    const emptyFilters = [];
    const singleFilterCache = new Map();
    const canonicalFilter = reason => {
      let arr = singleFilterCache.get(reason);
      if (!arr) { arr = [reason]; singleFilterCache.set(reason, arr); }
      return arr;
    };
    const projectedItemSources = new Map();
    const projectedSpatialSources = new Map();
    const projectTaskSources = task => {
      const taskSources = [];
      let singleItemProjected = null;
      for (let r = 0; r < task.requirements.length; r++) {
        const requirement = task.requirements[r];
        const names = requirement.alternatives ?? [requirement.clean];
        for (let n = 0; n < names.length; n++) {
          const name = names[n];
          if (!(name === 'Monster[+]' ? access.monsters.size > 0 : requirementNameAvailable(requirement.field, name, task))) continue;
          if (requirement.field === 'Items') {
            let projected = projectedItemSources.get(name);
            if (!projected) {
              const rawSources = sourceList(name);
              projected = new Array(rawSources.length);
              for (let i = 0; i < rawSources.length; i++) {
                const source = rawSources[i];
                projected[i] = { ...typeof source === 'object' ? source : { name: source }, item: name };
              }
              projectedItemSources.set(name, projected);
            }
            if (singleItemProjected === null && taskSources.length === 0) {
              singleItemProjected = projected;
            } else {
              if (singleItemProjected !== null) {
                for (let i = 0; i < singleItemProjected.length; i++) taskSources.push(singleItemProjected[i]);
                singleItemProjected = null;
              }
              for (let i = 0; i < projected.length; i++) taskSources.push(projected[i]);
            }
          } else {
            if (singleItemProjected !== null) {
              for (let i = 0; i < singleItemProjected.length; i++) taskSources.push(singleItemProjected[i]);
              singleItemProjected = null;
            }
            if (!task.sourceLocations.length) {
              const spatialKey = `${requirement.field}\0${name}`;
              let projected = projectedSpatialSources.get(spatialKey);
              if (!projected) {
                projected = { kind: requirement.field.toLowerCase(), name,
                  locations: [...(access.locations.get(`${requirement.field === 'Objects' ? 'Object' : requirement.field === 'NPCs' ? 'NPC' : requirement.field === 'Monsters' ? 'Monster' : 'Shop'}:${name}`) ?? [])] };
                projectedSpatialSources.set(spatialKey, projected);
              }
              taskSources.push(projected);
            } else taskSources.push({ kind: requirement.field.toLowerCase(), name,
              locations: [...(access.locations.get(`${requirement.field === 'Objects' ? 'Object' : requirement.field === 'NPCs' ? 'NPC' : requirement.field === 'Monsters' ? 'Monster' : 'Shop'}:${name}`) ?? [])]
                .filter(location => task.sourceLocations.filter(selector => selector.field === requirement.field && selector.name === name)
                  .every(selector => selector.locations.includes(location))) });
          }
        }
      }
      return singleItemProjected !== null ? singleItemProjected : taskSources;
    };
    // Final-closure fingerprint retained with a closure seed. A later warm start
    // is accepted only when its speculative pass reproduces this fingerprint.
    const closureInvariantOf = rows => {
      if (Object.keys(processing.sourceExclusions).length > 0) return null;
      if (boostingEnabled) {
        for (const skill of processingSkills) {
          for (const source of Object.keys(code.boostItems?.[skill] ?? {})) {
            const [name, field = 'items'] = source.split('~');
            if (field === 'items') {
              if (items.has(name) && !sourceList(name).some(s => s.processingMode !== 'multi' && s.kind !== 'task' && s.kind !== 'reward')) return null;
            } else if (access[field]?.has(name)) {
              return null;
            }
          }
        }
      }
      const winners = [...setWinners.entries()].map(([setName, task]) => `${setName}=${task.key}`).sort();
      const skillSig = [];
      for (const skill of processingSkills) if (skillCaps[skill]) skillSig.push(`${skill}:${passive[skill]}:${trained.has(skill) ? 1 : 0}`);
      const avail = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (row.status === 'available' && !row.personalCompleted && recipeIds.has(row.id)) {
          avail.push(`${row.id}:${processing.effectiveLevels[row.id] ?? row.level}:${row.processingPrimary ? 1 : 0}`);
        }
      }
      return [winners.join('|'), skillSig.join('|'), (processing.conditionalTaskIds ?? []).join(','),
        (processing.groupMembers ?? []).join('|'), avail.join(',')].join('\n');
    };
    if (transportBaseline && !proof) {
      if (projectionFast) { obligationCache.release(); ownRootProofs.clear(); }
      const baselineAccess = { bases: [...access.bases], sections: [...access.sections], components: [...access.components] };
      const itemsList = [...items].sort().map(name => ({ name, sources: sourceList(name) }));
      const processingRows = new Array(compiled.length);
      for (let i = 0; i < compiled.length; i++) {
        const task = compiled[i];
        const isValid = valid.has(task.key);
        const blocked = isValid ? (membershipByTask.get(task).length > 0 || f2p && task.record['Not F2P'])
          : (staticBlocked.has(task) && !task.manualChecks.length ? true : check(task, false, true).length > 0);
        // Seeded validity must be closed: discovery would admit any in-scope
        // invalid row that passes check in the converged state.
        if (seededBaseline && !blocked && isTaskEligible(task)) return { fastPlayDeclined: 'seed-incomplete' };
        const winner = task.record.Set ? setWinners.get(task.record.Set) : undefined;
        const unavailable = blocked || task.category === 'Extra' && winner && winner.key !== task.key && isValid;
        const personalDone = recordedCompleted.has(task.id);
        processingRows[i] = { id: task.id, category: task.category, rawLabel: task.rawLabel, level: task.level, record: task.record,
          personalCompleted: personalDone, processingPrimary: (!unavailable || personalDone) && !!task.record.Primary && !!primaryEligible(task, true), status: unavailable ? 'blocked' : 'available' };
      }
      if (replay) replay.baselineSkills = { levels, passive, trained };
      processing = selectProcessingSources(processingRows, itemsList,
        Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, { passiveLevel: passive[skill], primary: trained.has(skill),
          manualPrimary: playerControls.primaryOverrides[skill] === true }])), rules, definitions, processingAccess(), ordinaryProcessingInput);
      const needed = new Set(), queue = [];
      const enqueue = id => { if (id && !needed.has(id) && byId.has(id)) { needed.add(id); queue.push(byId.get(id)); } };
      for (let i = 0; i < itemsList.length; i++) {
        const srcs = itemsList[i].sources;
        for (let j = 0; j < srcs.length; j++) if (srcs[j].kind === 'task') enqueue(srcs[j].taskId);
      }
      const producerRows = [];
      for (let i = 0; i < queue.length; i++) {
        const task = queue[i];
        const taskSources = projectTaskSources(task);
        for (let j = 0; j < taskSources.length; j++) if (taskSources[j].kind === 'task') enqueue(taskSources[j].taskId);
        producerRows.push({ id: task.id, category: task.category, record: task.record, sources: taskSources });
      }
      const baselineResult = {
        tasks: producerRows,
        access: baselineAccess,
        items: itemsList,
        training: Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, { level: levels[skill] }])),
        diagnostics: [],
        metrics: { ...counters, elapsedMs: performance.now() - started },
      };
      Object.defineProperty(baselineResult, 'processing', { value: processing });
      // Transport baselines warm-start from their own closure seeds (a key
      // namespace separate from ordinary evaluations), with the same proof.
      resultClosureMeta.set(baselineResult, { setWinners, invariant: closureInvariantOf(processingRows), groupWinners: processing.groupWinners });
      return baselineResult;
    }
    const proofSubject = howRequest?.closure && compiled.find(task => task.id === howRequest.taskId);
    const rosterSize = state.members.length;
    const sharedAccessEnabled = rosterSize > 1 && state.rules?.['access.shared'] !== false;
    const sharedOwner = rosterSize === 2 ? "your partner's" : "another group member's";
    const outsideSharedReason = rosterSize === 2
      ? "Outside your own chunks — only reachable through your partner's map, so it isn't required."
      : "Outside your own chunks — only reachable through another group member's map, so it isn't required.";
    const hasPartnerTraining = trained.size > ownTraining.size;
    // Play fast path: rows hidden from this member's play view keep only the
    // fields the worker's collection, equipment, presentation and map stages
    // read. Their status comes from validity and the solver's availability bit.
    const fastRows = !!fastPlay && !proofSubject;
    const ruleHidden = task => caps[task.category] && hideSkills || task.category === 'Quest'
      && (hideQuests || wholeQuests && task.record.QuestPoints === undefined && !task.record.ManualShow) || task.category === 'Diary' && hideDiaries;
    const fastEmptyList = Object.freeze([]);
    const hasZeroSkillCap = Object.values(caps).some(value => !value);
    const hasMultiSources = multiAdmitted.size > 0;
    const mayRejectItemSourcePolicy = task => {
      if (hasMultiSources) return true;
      const record = task.record;
      if (record.NonShop || record.AllowedSources || (record.Source && array(record.Output).length === 0)) return true;
      return !wieldCraftedEnabled && !record['Not Equip'] && (
        MONSTER_TRAINING.has(task.category) || task.category === 'Ranged' || task.category === 'Summoning' || task.category === 'Necromancy'
        || task.category === 'Prayer' || Boolean(record.Category?.includes('BIS Skilling'))
      );
    };
    function hasEarlyBlocker(task) {
      if (task.record.UnlocksArea && access.blockedAreas?.has(task.rawLabel)) return true;
      if (!staticBlocked.has(task)) return false;
      if (!task.manualChecks.length) return true;
      const record = task.record;
      return task.unknown.length > 0 || Boolean(record.Categories) || Boolean(record.OutputVar)
        || task.invalidRequirements.length > 0 || task.invalidDependencies.length > 0
        || task.invalidCompletedDependencies.length > 0 || task.unsupportedCompletedDependencies.length > 0
        || (f2p && Boolean(record['Not F2P'])) || (f2p && task.membershipBlockers.length > 0)
        || (Boolean(record['Not Skiller']) && on(rules, 'Skiller', false))
        || task.tags.some(tag => !PRESENTATION_RULES.has(tag) && !MAYBE_PRIMARY.has(tag) && !on(rules, tag))
        || (task.level > 1 && task.tags.includes('InsidePOH Primary') && !on(rules, 'InsidePOH', true))
        || Boolean(member.taskStatus?.[task.id]?.backlogged);
    }
    function hasLocalSourcePolicyRejection(task) {
      if (!task.itemRequirements.length || !mayRejectItemSourcePolicy(task) || hasEarlyBlocker(task)) return false;
      const record = task.record;
      for (let r = 0; r < task.itemRequirements.length; r++) {
        const requirement = task.itemRequirements[r];
        if (requirement.alias && !requirement.alternatives) continue;
        const names = requirement.alternatives ?? [requirement.clean];
        let present = false;
        for (let i = 0; i < names.length; i++) if (items.has(names[i])) { present = true; break; }
        if (!present || requirementAvailable(requirement, task)) continue;
        for (let i = 0; i < names.length; i++) {
          const name = names[i];
          if (!items.has(name)) continue;
          const supplies = sourceList(name);
          if (!supplies.length || !supplies.some(ownSource)) continue;
          const conditions = [];
          if (!matchesItemSources(supplies, record, task.category, name, conditions) && conditions.length) return true;
        }
      }
      return false;
    }
    const hasUncappedNeed = task => {
      if (!hasZeroSkillCap) return false;
      for (let i = 0; i < task.needs.length; i++) if (!caps[task.needs[i][0]]) return true;
      return false;
    };
    // Both fast row kinds share one shape. Two literals, rather than a
    // conditional spread, keep the key order and skip per-row transitions.
    const fastRow = (task, obligation, excludedRecipe, primaryMethod, status, blockers, sources, hidden, hiddenReasons) => {
      const record = task.record;
      return excludedRecipe
        ? { id: task.id, label: task.label, rawLabel: task.rawLabel, category: task.category, obligation, level: task.level, primary: !!record.Primary,
          sourceEligible: false, primaryMethod, status, blockers, sources, explanation: '', personalCompleted: recordedCompleted.has(task.id),
          challengeSatisfied: challengeSatisfied(task.id), hidden, hiddenReasons, wiki: task.wiki, baseQuest: record.BaseQuest, record }
        : { id: task.id, label: task.label, rawLabel: task.rawLabel, category: task.category, obligation, level: task.level, primary: !!record.Primary,
          primaryMethod, status, blockers, sources, explanation: '', personalCompleted: recordedCompleted.has(task.id),
          challengeSatisfied: challengeSatisfied(task.id), hidden, hiddenReasons, wiki: task.wiki, baseQuest: record.BaseQuest, record };
    };
    function fastVisibleRow(task) {
      const record = task.record, isValid = valid.has(task.key);
      const firstOnly = !playUnsupportedTasks.has(task) && !hasUncappedNeed(task) && usefulGates.get(task) !== 'furniture';
      const blockers = isValid ? membershipByTask.get(task).slice() : check(task, true, firstOnly);
      if (isValid && f2p && record['Not F2P']) blockers.push(canonicalBlocker('membership', 'This activity requires membership.'));
      const winner = record.Set ? setWinners.get(record.Set) : undefined;
      if (isValid && task.category === 'Extra' && winner && winner.key !== task.key) blockers.push(canonicalBlocker('outclassed', `${winner.label} is the preferred reachable task in ${record.Set}.`));
      const isProcessing = processingTasks.has(task);
      const sourceEligible = !isProcessing || admitted.has(task.id) || completedTask(task);
      const excludedRecipe = !sourceEligible && !blockers.length;
      const procPrimary = !!primaryEligible(task, true);
      let status = 'available';
      if (blockers.length) {
        status = 'blocked';
        for (let i = 0; i < blockers.length; i++) if (blockers[i].kind === 'unsupported') { status = 'unsupported'; break; }
      }
      const rowSources = projectTaskSources(task);
      const row = fastRow(task, true, excludedRecipe, (blockers.length > 0 || sourceEligible) && procPrimary && (task.category !== 'Smithing' || smithingPrimary),
        status, blockers, rowSources, false, emptyFilters);
      if (task.questDependencyTaskIds) row.dependencyTaskIds = task.questDependencyTaskIds.slice();
      if (isProcessing) Object.defineProperty(row, 'processingPrimary', { value: procPrimary });
      return row;
    }
    function fastHiddenRow(task) {
      const own = obligation(task);
      if (own && !ruleHidden(task)) return fastVisibleRow(task);
      if (playSpecialistTasks.has(task)) return null;
      const record = task.record, isValid = valid.has(task.key);
      let blockers;
      if (isValid) {
        blockers = membershipByTask.get(task).slice();
        if (f2p && record['Not F2P']) blockers.push(canonicalBlocker('membership', 'This activity requires membership.'));
        const winner = record.Set ? setWinners.get(record.Set) : undefined;
        if (task.category === 'Extra' && winner && winner.key !== task.key) blockers.push(canonicalBlocker('outclassed', `${winner.label} is the preferred reachable task in ${record.Set}.`));
      } else if (fastStatus[task.order] & ST.AVAILABLE) blockers = fastEmptyList;
      else if (playUnsupportedTasks.has(task) || hasUncappedNeed(task)) blockers = check(task, true);
      const status = !blockers ? 'blocked' : !blockers.length ? 'available' : blockers.some(blocker => blocker.kind === 'unsupported') ? 'unsupported' : 'blocked';
      const localPolicyRejected = !own && !isValid && status !== 'available' && hasLocalSourcePolicyRejection(task);
      const primaryReason = !own ? (localPolicyRejected ? 'Local supplies do not meet this task’s source conditions.' : status !== 'available' || !sharedAccessEnabled ? 'Outside your unlocked chunks.' : outsideSharedReason) : null;
      const skillHidden = caps[task.category] && hideSkills;
      const questHidden = task.category === 'Quest' && hideQuests;
      const wholeQuestHidden = task.category === 'Quest' && wholeQuests && record.QuestPoints === undefined && !record.ManualShow;
      const diaryHidden = task.category === 'Diary' && hideDiaries;
      let hiddenReasons;
      if (primaryReason && !skillHidden && !questHidden && !wholeQuestHidden && !diaryHidden) {
        hiddenReasons = canonicalFilter(primaryReason);
      } else {
        const filters = [];
        if (primaryReason) filters.push(primaryReason);
        if (skillHidden) filters.push('Skills are hidden by the task rule.');
        if (questHidden) filters.push('Quests are hidden by the task rule.');
        if (wholeQuestHidden) filters.push('Quest tasks are configured to show whole completion tasks.');
        if (diaryHidden) filters.push('Achievement tasks are hidden by the task rule.');
        hiddenReasons = filters.length === 1 ? canonicalFilter(filters[0]) : filters;
      }
      const isProcessing = processingTasks.has(task);
      const sourceEligible = !isProcessing || admitted.has(task.id) || completedTask(task);
      const excludedRecipe = !sourceEligible && status === 'available';
      const procPrimary = !!primaryEligible(task, true);
      const row = fastRow(task, own, excludedRecipe, (status !== 'available' || sourceEligible) && procPrimary && (task.category !== 'Smithing' || smithingPrimary),
        status, blockers ?? fastEmptyList, fastEmptyList, true, hiddenReasons);
      if (localPolicyRejected) row.sourcePolicyRejections = [{ local: true }];
      if (task.questDependencyTaskIds) row.dependencyTaskIds = task.questDependencyTaskIds.slice();
      if (isProcessing) Object.defineProperty(row, 'processingPrimary', { value: procPrimary });
      return row;
    }
    let rowIndex = 0;
    const rows = (proofSubject ? [proofSubject] : compiled).map(task => {
      if (fastRows) {
        if ((rowIndex++ & 255) === 0 && cancelled?.()) throw createEvaluationCancelledError();
        const row = fastHiddenRow(task); if (row) return row;
      } else if ((rowIndex++ & 255) === 0 && cancelled?.()) throw createEvaluationCancelledError();
      const blockers = valid.has(task.key) ? membershipByTask.get(task).slice() : check(task, true);
      const isValid = valid.has(task.key);
      const record = task.record;
      if (isValid && f2p && record['Not F2P']) blockers.push(canonicalBlocker('membership', 'This activity requires membership.'));
      const winner = record.Set ? setWinners.get(record.Set) : undefined;
      if (isValid && task.category === 'Extra' && winner && winner.key !== task.key) blockers.push(canonicalBlocker('outclassed', `${winner.label} is the preferred reachable task in ${record.Set}.`));
      // Processing rules may exclude a recipe's outputs from closure while the
      // recipe itself is doable. Capture the requested activity without admitting
      // it as a supplier, training seed or prerequisite for another task.
      if (proof && task.id === howRequest.taskId && blockers.length === 0) proof.task(task, proofEnvironment());
      const taskSources = projectTaskSources(task);
      let sourcePolicyRejections;
      if (blockers.length && task.itemRequirements.length && blockers.some(blocker => blocker.kind === 'items')) {
        for (const requirement of task.itemRequirements) {
          if (requirementAvailable(requirement, task)) continue;
          for (const name of requirement.alternatives ?? [requirement.clean]) {
            const supplies = sourceList(name), conditions = [];
            if (!items.has(name) || !supplies.length || matchesItemSources(supplies, record, task.category, name, conditions) || !conditions.length) continue;
            const local = supplies.some(ownSource);
            (sourcePolicyRejections ??= []).push({ item: name, local, conditions,
              detail: `${plainLabel(name)} is available${local ? ' locally' : ''}, but its sources do not meet this task’s conditions: ${conditions.map(condition => condition.detail).join('; ')}.` });
          }
        }
      }
      const filters = [];
      const own = obligation(task);
      if (!own) {
        const sharedReachable = blockers.length === 0 && sharedAccessEnabled;
        filters.push(sourcePolicyRejections?.some(reason => reason.local)
          ? 'Local supplies do not meet this task’s source conditions.'
          : !sharedReachable ? 'Outside your unlocked chunks.' : outsideSharedReason);
      }
      if (caps[task.category] && hideSkills) filters.push('Skills are hidden by the task rule.');
      if (task.category === 'Quest') {
        if (hideQuests) filters.push('Quests are hidden by the task rule.');
        if (wholeQuests && record.QuestPoints === undefined && !record.ManualShow) filters.push('Quest tasks are configured to show whole completion tasks.');
      } else if (task.category === 'Diary' && hideDiaries) {
        filters.push('Achievement tasks are hidden by the task rule.');
      }
      let partnerTraining, partnerSupplies, partnerItemNeeds;
      if (hasPartnerTraining) for (const [skill, level] of task.presentationNeeds) if (level > passive[skill] && trained.has(skill) && !ownTraining.has(skill)) {
        (partnerTraining ??= []).push(`${skill} training available via ${[...(trainingVia.get(skill) ?? [])].join(' and ')}'s connected chunks.`);
      }
      const nonOwnSet = task.itemRequirements.length ? getNonOwnItems() : null;
      if (nonOwnSet?.size && task.itemRequirements.length) for (const requirement of task.itemRequirements) {
        const names = requirement.alternatives ?? [requirement.clean];
        let maybeNonOwn = false;
        for (let i = 0; i < names.length; i++) if (nonOwnSet.has(names[i])) { maybeNonOwn = true; break; }
        if (!maybeNonOwn) continue;
        if (!ownRequirement(requirement, task, undefined, false) && requirementAvailable(requirement, task)) {
          (partnerSupplies ??= []).push(`${requirement.displayLabel} comes from ${sharedOwner} connected chunks.`);
          // Share the proof already used above. An alias counts distinct choices,
          // never units; consumers need not recalculate task source policies.
          const needed = names.filter(name => hasItem(name, record, task.category) && !hasItem(name, record, task.category, true));
          (partnerItemNeeds ??= []).push({ requirement: requirement.displayLabel, count: requirement.count,
            ownCount: names.filter(name => hasItem(name, record, task.category, true)).length,
            items: needed, sources: Object.fromEntries(needed.map(name => [name, sourceList(name)
              .filter(source => source.own === false && source.processingMode !== 'multi' && matchesItemSources([source], record, task.category, name))])) });
        }
      }
      let explanation = blockers.length
        ? (blockers.length === 1 ? blockers[0].detail : blockers.map(value => value.detail).join(' '))
        : taskSources.length ? 'You can reach the required locations, item sources, prerequisite tasks and training methods.'
          : completed.has(task.id) ? 'You recorded completing this task in-game.' : 'All listed requirements are met.';
      const sourceEligible = !processingTasks.has(task) || admitted.has(task.id) || completedTask(task);
      const excludedRecipe = !sourceEligible && !blockers.length;
      if (partnerTraining) explanation += ` ${partnerTraining.join(' ')}`;
      if (partnerSupplies) explanation += ` ${partnerSupplies.join(' ')}`;
      if (excludedRecipe) explanation += ' You can make this recipe, but your processing rules exclude its products from available supplies and training.';
      const procPrimary = !!primaryEligible(task, true);
      let status = 'available';
      if (blockers.length) {
        status = 'blocked';
        for (let i = 0; i < blockers.length; i++) if (blockers[i].kind === 'unsupported') { status = 'unsupported'; break; }
      }
      const hiddenReasons = filters.length === 0 ? emptyFilters : filters.length === 1 ? canonicalFilter(filters[0]) : filters;
      const row = { id: task.id, label: task.label, rawLabel: task.rawLabel, category: task.category, obligation: own, level: task.level, primary: !!record.Primary, ...(excludedRecipe ? { sourceEligible: false } : {}), primaryMethod: (blockers.length > 0 || sourceEligible) && procPrimary && (task.category !== 'Smithing' || smithingPrimary), status, blockers, sources: taskSources, explanation, personalCompleted: recordedCompleted.has(task.id), challengeSatisfied: challengeSatisfied(task.id), hidden: filters.length > 0, hiddenReasons, wiki: task.wiki, baseQuest: record.BaseQuest, record };
      if (sourcePolicyRejections) {
        row.sourcePolicyRejections = sourcePolicyRejections;
        row.explanation += ` ${sourcePolicyRejections.map(reason => reason.detail).join(' ')}`;
      }
      if (slayerGates.has(task)) row.slayerUnlockGate = slayerGateStatus(task, slayerGates.get(task));
      if (task.dialogueSupply) {
        row.dialogueSupply = structuredClone(task.dialogueSupply);
        row.explanation += ` Payment: ${dialoguePaymentText(task.dialogueSupply)}. ${dialogueSupplyNote}`;
      }
      const rewards = projectionFast
        ? task.finiteRewards.length ? finiteRewardPreview(task.finiteRewards,
          { status: row.status, personalCompleted: row.personalCompleted, taskId: task.id }) : []
        : finiteRewardPreview(task.finiteRewards, { ...row, taskId: task.id });
      if (rewards.length) {
        row.finiteRewards = rewards;
        row.explanation += ` One-time completion reward: ${rewards.map(reward => `${reward.quantity} ${reward.item}`).join(', ')}. Held quantities are not tracked.`;
      }
      if (partnerItemNeeds) row.partnerItemNeeds = partnerItemNeeds;
      // Direct same-quest prerequisites retain supply evidence when the whole
      // completion row hides its steps. Alternative branches stay unexpanded.
      if (task.questDependencyTaskIds) row.dependencyTaskIds = task.questDependencyTaskIds.slice();
      Object.defineProperty(row, 'processingPrimary', { value: procPrimary });
      return row;
    });
    if (proofSubject && projectionFast) { obligationCache.release(); ownRootProofs.clear(); }
    if (proofSubject) return { howProof: proof.finish(howRequest.taskId, { tasks: rows }, howRequest.context) };
    const equipment = [];
    const houseStorage = evaluateHouseStorage({ rules, f2p, rows, items, sourceList, access, ownAccess, levels, caps, member, completed, challengeSatisfied, rosterSize: state.members.length });
    rows.push(...houseStorage.tasks);
    for (let i = 0; i < equipmentEntries.length; i++) {
      const entry = equipmentEntries[i];
      const name = entry.name;
      if (!items.has(name) || (f2p && (entry.members || itemMembershipBlocker(name, f2p, definitions)))) continue;
      const itemSources = sourceList(name);
      let hasAllowed = false, hasOwnAllowed = false;
      for (let j = 0; j < itemSources.length; j++) {
        const source = itemSources[j];
        if (source.processingMode === 'multi') continue;
        if (!wieldCraftedEnabled && sourceType(source) === 'task' && PROCESSING.has(source.category)) continue;
        hasAllowed = true;
        if (source.own === true) { hasOwnAllowed = true; break; }
      }
      if (!hasAllowed) continue;
      const reqs = entry.reqEntries;
      let reqOk = true;
      for (let j = 0; j < reqs.length; j++) {
        const [skill, level] = reqs[j];
        if ((levels[skill] ?? 1) < level || (f2p && level > f2pCap(skill))) { reqOk = false; break; }
      }
      if (!reqOk) continue;
      equipment.push({ name, obligation: hasOwnAllowed, slot: entry.slot, class: entry.cls, tier: entry.tier, armour: entry.armour, prayer: entry.prayer, damage: entry.damage, accuracy: entry.accuracy, sources: itemSources });
    }
    equipment.sort((a, b) => b.tier - a.tier || b.armour - a.armour || b.damage - a.damage || a.name.localeCompare(b.name));
    const diagnostics = [...compileDiagnostics, ...ruleDiagnostics, ...(access.diagnostics ?? []), ...(base.diagnostics ?? []), ...membershipDiagnostics];
    for (const rule of UNSUPPORTED_RULES) if (on(rules, rule, false)) diagnostics.push({ kind: 'unsupported-rule', rule, detail: `${rule} has no exact implementation.` });
    let unsupported = 0, availableCount = 0;
    for (let i = 0; i < rows.length; i++) {
      const st = rows[i].status;
      if (st === 'unsupported') unsupported++;
      else if (st === 'available' && rows[i].obligation) availableCount++;
    }
    const ownItemOrigins = ownItemQueries.filter(name => ownItemOrigin(name, null, new Set()));
    // The remaining builders make no obligation queries. Drop scratch before
    // serialization and warning-graph construction rather than awaiting GC.
    if (projectionFast) { obligationCache.release(); ownRootProofs.clear(); }
    const serializedAccess = serializeAccess(access);
    const sortedItemRows = [...items].sort().map(name => ({ name, sources: sourceList(name) }));
    processing = selectProcessingSources(rows, sortedItemRows,
      Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, { passiveLevel: passive[skill], primary: trained.has(skill),
        manualPrimary: playerControls.primaryOverrides[skill] === true }])), rules, definitions, serializedAccess, ordinaryProcessingInput);
    for (const row of rows) if (row.sourceEligible === false && processing.sourceExclusions[row.id]) {
      row.sourceExclusion = processing.sourceExclusions[row.id];
      row.explanation = row.explanation.replace('You can make this recipe, but your processing rules exclude its products from available supplies and training.', row.sourceExclusion.detail);
    }
    const result = { tasks: rows, houseStorage: { ...houseStorage, tasks: undefined }, playerControls, effectiveSlayerLock, slayerLockRelease, bossGates, access: serializedAccess, obligationAccess: serializeAccess(ownAccess), ownItems: [...ownItems].sort(), ownItemOrigins, partnerConnections: connections ?? { regions: [], byChunk: {} }, items: sortedItemRows, equipment, training: Object.fromEntries(Object.keys(skillCaps).map(skill => [skill, { level: levels[skill], cap: caps[skill], primary: trained.has(skill), passiveLevel: passive[skill], viaPartners: ownTraining.has(skill) ? [] : [...(trainingVia.get(skill) ?? [])], primaryOverride: playerControls.primaryOverrides[skill] ?? null, manualPrimary: playerControls.primaryOverrides[skill] === true, passiveOverride: playerControls.passiveLevels[skill] ?? null, maxOverride: playerControls.maxLevels[skill] ?? null, observedLevel: observedProgress[skill]?.level ?? null, observedXp: observedProgress[skill]?.xp ?? null, observedSource: observedProgress[skill]?.source ?? null, observedFetchedAt: observedProgress[skill]?.fetchedAt ?? null, observedRunescapeName: observedProgress[skill]?.runescapeName ?? null, observedCapabilityLevel: observedProgress[skill] ? Math.min(observedProgress[skill].level, caps[skill]) : null }])), points, metrics: { ...counters, elapsedMs: performance.now() - started, catalogueCount: compiled.length, availableCount, unsupportedCount: unsupported }, diagnostics, coverage: { declaredTasks: compiled.length, supportedTasks: compiled.length - unsupported, unsupportedTasks: unsupported, supportedFields: [...KNOWN].filter(field => !['Categories', 'OutputVar'].includes(field)), unsupportedFields: ['Categories', 'OutputVar'], unsupportedRules: UNSUPPORTED_RULES, limitations: ['Some original highest-level task links and Best in Slot comparisons are still incomplete.', 'Some optional XP choices and special item sources are still incomplete. Tasks with unsupported requirements or unidentified sources are excluded.'] } };
    // Unknown-drop warnings only extend explanations, which the play view omits.
    if (!fastPlay) addUnknownDropWarnings(rows, unknownDropContext(result, definitions, (source, row, name) => matchesSingleItemSource(source, row.record, row.category, name), rules, { itemPolicy: warningItemPolicy }), rules);
    if (proof) Object.defineProperty(result, 'howProof', { value: proof.finish(howRequest.taskId, result, howRequest.context) });
    Object.defineProperty(result, 'processing', { value: processing });
    result.finiteRewards = rows.flatMap(row => row.finiteRewards ?? []);
    replay.finalizations++;
    Object.defineProperties(result.metrics, { processingAccessEvaluations: { value: replay.accessEvaluations },
      processingBaseCollections: { value: replay.baseCollections }, processingFinalizations: { value: replay.finalizations },
      processingIncrementalPasses: { value: replay.incrementalPasses }, processingFallbacks: { value: replay.fullDiscovery ? 1 : 0 },
      processingRawAccessEvaluations: { value: replay.rawAccessEvaluations } });
    const closureInvariant = closureInvariantOf(rows);
    resultClosureMeta.set(result, { setWinners, invariant: closureInvariant, groupWinners: processing.groupWinners });
    return result;
  }
  const resultClosureMeta = new WeakMap();
  const dependencyBases = new Map();
  function forgetDependencyBase(key) {
    const bytes = dependencyBases.get(key);
    dependencyBases.delete(key);
    if (bytes) eligibilityBudget.forget(bytes);
  }
  function storeDependencyBase(baseKey, unlocked, entries, preserve = [], seq) {
    const bytes = serialize({ unlocked, entries });
    forgetDependencyBase(baseKey);
    if (dependencyBases.size >= 2) forgetDependencyBase(dependencyBases.keys().next().value);
    if (eligibilityBudget.admit(bytes, () => forgetDependencyBase(baseKey), { cost: bytes.buffer.byteLength + 128 + 2 * baseKey.length, preserve, seq })) {
      dependencyBases.set(baseKey, bytes);
    }
  }
  // A calculator may serialize the finished memo after its reply. Pending bases
  // are uncharged request scratch: every dependency-base read settles them
  // first, in completion order, so reuse sees the synchronous sequence. Reserving
  // a numeric admission sequence at finish() preserves logical LRU order across
  // proofs, snapshots and multiple variants without retaining strong references.
  // Release discards pending bases uncharged. A base that cannot be stored only
  // forfeits reuse; failures still report through the bookkeeping queue.
  const pendingDependencyBases = [];
  function settleDependencyBases() {
    let failure;
    while (pendingDependencyBases.length) {
      const { baseKey, unlocked, entries, queuedAt } = pendingDependencyBases.shift();
      const preserve = queuedAt !== undefined && typeof eligibilityBudget.tokensAdmittedAfter === 'function'
        ? eligibilityBudget.tokensAdmittedAfter(queuedAt) : [];
      try { storeDependencyBase(baseKey, unlocked, entries, preserve, queuedAt); } catch (error) { failure ??= error; }
    }
    return failure;
  }
  const settleDeferredDependencyBases = () => { const failure = settleDependencyBases(); if (failure) throw failure; };
  const closureSeeds = new Map();
  function forgetClosureSeed(key, token) {
    const list = closureSeeds.get(key);
    if (!list) return;
    const index = list.findIndex(entry => entry.bytes === token);
    if (index === -1) return;
    list.splice(index, 1);
    if (!list.length) closureSeeds.delete(key);
    eligibilityBudget.forget(token);
  }
  function clearClosureSeeds() {
    for (const [key, list] of [...closureSeeds]) {
      for (const entry of [...list]) forgetClosureSeed(key, entry.bytes);
    }
  }
  function findClosureSeed(key, state) {
    const list = closureSeeds.get(key);
    if (!list?.length) return null;
    const currentSets = state.members.map(owner => owner.unlocked.length > 8 ? new Set(owner.unlocked) : null);
    let best = null, bestCount = -1;
    for (let i = 0; i < list.length; i++) {
      const entry = list[i];
      if (entry.unlocked.length !== state.members.length) continue;
      let ok = true, count = 0;
      for (let m = 0; m < entry.unlocked.length; m++) {
        const sub = entry.unlocked[m], sup = state.members[m].unlocked, supSet = currentSets[m];
        if (sub.length > sup.length) { ok = false; break; }
        for (let j = 0; j < sub.length; j++) {
          if (supSet ? !supSet.has(sub[j]) : !sup.includes(sub[j])) { ok = false; break; }
        }
        if (!ok) break;
        count += sub.length;
      }
      if (ok && count > bestCount) { best = entry; bestCount = count; }
    }
    if (!best) return null;
    eligibilityBudget.touch(best.bytes);
    return deserialize(best.bytes);
  }
  function storeClosureSeed(key, state, admitted, multiAdmitted, meta) {
    if (!eligibilityBudget || eligibilityBudget.byteLimit === 0 || !meta?.invariant || (admitted.size === 0 && multiAdmitted.size === 0)) return;
    const unlocked = state.members.map(owner => [...new Set(owner.unlocked)]);
    const signature = unlocked.map(list => list.join(',')).join('|');
    const list = closureSeeds.get(key) ?? [];
    const existing = list.find(entry => entry.signature === signature);
    if (existing) { eligibilityBudget.touch(existing.bytes); return; }
    const payload = {
      admitted: [...admitted],
      multiAdmitted: [...multiAdmitted],
      setWinners: meta.setWinners ? [...meta.setWinners].map(([setName, task]) => [setName, task.key]) : [],
      invariant: meta.invariant,
      groupWinners: meta.groupWinners ?? null,
    };
    const bytes = serialize(payload);
    const cost = bytes.buffer.byteLength + 128 + 2 * (key.length + signature.length);
    if (list.length >= 4) {
      // Keep the smallest-chunk-count baseline seed so repeated sibling unlock
      // previews (each +1 chunk) never evict their shared subset baseline.
      let evictIndex = 0, minChunks = Infinity;
      for (let i = 0; i < list.length; i++) {
        const total = list[i].unlocked.reduce((sum, chunks) => sum + chunks.length, 0);
        if (total < minChunks) minChunks = total;
      }
      for (let i = 0; i < list.length; i++) {
        const total = list[i].unlocked.reduce((sum, chunks) => sum + chunks.length, 0);
        if (total > minChunks) { evictIndex = i; break; }
      }
      forgetClosureSeed(key, list[evictIndex].bytes);
    }
    if (!closureSeeds.has(key) && closureSeeds.size >= 8) {
      const oldestKey = closureSeeds.keys().next().value;
      const oldestList = closureSeeds.get(oldestKey);
      if (oldestList) for (const item of [...oldestList]) forgetClosureSeed(oldestKey, item.bytes);
    }
    if (!eligibilityBudget.admit(bytes, () => forgetClosureSeed(key, bytes), { cost })) return;
    const target = closureSeeds.get(key) ?? [];
    target.push({ bytes, unlocked, signature });
    closureSeeds.set(key, target);
  }
  // WASM closure solver (app/tasks/cold-solver). Loaded from the pack cache,
  // or compiled when RS3_WASM_SOLVER=1, on worker preparation or the first
  // in-scope evaluation, and memoized for this variant. It only proposes the
  // admitted and Multi Step recipe sets; computeEligibility accepts them when
  // the ordinary final pass reproduces them, otherwise JS discovery runs.
  let coldSolver = null, coldSolverStatus = coldSolverAdmission ? 'idle' : 'unavailable', coldSolverCheckedAt = -Infinity;
  const coldSolverCounts = { proposed: 0, accepted: 0, rejected: 0, outOfScope: 0, failed: 0, playAccepted: 0, playDeclined: 0, playDeclineReason: null,
    baselineProposed: 0, baselineAccepted: 0, baselineRejected: 0, baselineOutOfScope: 0, baselineFailed: 0,
    baselineSeeded: 0, baselineSeedDeclined: 0, baselineSeedDeclineReason: null };
  let coldSolverPackKeyResolved = false, coldSolverPackKeyValue = null;
  function coldSolverPackKey() {
    if (!coldSolverPack) return null;
    if (!coldSolverPackKeyResolved) {
      coldSolverPackKeyResolved = true;
      coldSolverPackKeyValue = coldSolverPack.key ?? packCacheKey(coldSolverPack.cache.namespace, coldSolverPack.variant);
    }
    return coldSolverPackKeyValue;
  }
  const coldSolverRoots = () => ({ definitions, accessIndex, compiled, byKey, byId, usefulGates, nexusDestinations, slayerGates, slayerEntranceTasks,
    outputGates, processingTasks, processingRowsForDiscovery, primarySkillTasks, pointTasks, unsupportedTasks, producers, skillCaps, f2pCap, plainLabel });
  function releaseColdSolver(reason) {
    if (!coldSolver) return false;
    coldSolver.release(); coldSolver = null; coldSolverStatus = `refused:${reason}`;
    return true;
  }
  const coldSolverFailed = error => {
    // Compilation and cached packs are deterministic for these inputs: do not retry them.
    coldSolver = null; coldSolverStatus = `failed:${String(error?.message ?? error).slice(0, 200)}`; coldSolverAdmission.open = false;
  };
  function cachedColdSolverPack() {
    const key = coldSolverPackKey();
    if (!key) return;
    const started = performance.now();
    let entry;
    try { const bytes = coldSolverPack.cache.get(key); if (bytes) entry = decodePackEntry(key, bytes); }
    catch { /* An unavailable or corrupt cache entry is a miss. */ }
    return entry ? { entry, cacheMs: performance.now() - started } : undefined;
  }
  function storeColdSolverPack(entry) {
    const key = coldSolverPackKey();
    if (!key) return;
    try { return coldSolverPack.cache.put(key, encodePackEntry(key, entry)); }
    catch { /* Optional persistence. */ }
  }
  // compile: RS3_WASM_SOLVER=1 compiles a missing pack here; cached mode only
  // loads one and otherwise reports 'missing' (rechecked below).
  function loadColdSolver(compile) {
    const cached = cachedColdSolverPack();
    if (!cached && !compile) { coldSolverStatus = 'missing'; coldSolverCheckedAt = performance.now(); return; }
    prepareEvaluation();
    // A variant set already over its cap is refused before the compile or load.
    if (!coldSolverAdmission.admit()) { coldSolverStatus = 'refused:memory-cap'; return; }
    const roots = coldSolverRoots();
    let module;
    try { module = solverModule(); } catch (error) { coldSolverFailed(error); return; }
    let solver;
    if (cached) {
      try { solver = openColdSolver(cached.entry, roots, { module, source: 'cache', cacheMs: cached.cacheMs }); }
      catch {
        // A rejected cached entry (corrupt inner pack or catalogue mismatch)
        // is a retryable miss in cached mode so background publication can
        // replace it and this worker can pick it up on a later recheck.
        if (!compile) { coldSolverStatus = 'missing'; coldSolverCheckedAt = performance.now(); return; }
      }
    }
    if (!solver) {
      coldSolverStatus = 'compiling'; coldSolverAdmission.compiles++;
      try {
        const entry = compileColdSolverPack(roots, { skillCaps, f2pCap });
        storeColdSolverPack(entry);
        solver = openColdSolver(entry, roots, { module });
      } catch (error) { coldSolverFailed(error); return; }
    }
    if (!coldSolverAdmission.admit(solver.retentionRoots())) { solver.release(); coldSolverStatus = 'refused:memory-cap'; return; }
    coldSolver = solver; coldSolverStatus = 'ready';
  }
  // A cached-mode miss is rechecked at most every COLD_SOLVER_RECHECK_MS, so a
  // pack the scheduler publishes later is picked up without a restart.
  function ensureColdSolver(mode) {
    if (coldSolverStatus === 'idle' || coldSolverStatus === 'missing'
      && (mode === 'force' || performance.now() - coldSolverCheckedAt >= COLD_SOLVER_RECHECK_MS)) loadColdSolver(mode === 'force');
  }
  const packMatchesCatalogue = entry => entry.taskIds.length === compiled.length && compiled.every((task, t) => task.id === entry.taskIds[t]);
  function validCachedPack(module) {
    const cached = cachedColdSolverPack();
    return cached && packMatchesCatalogue(cached.entry) && validatePackBinary(cached.entry, compiled.length, { module }) ? cached : undefined;
  }
  function coldSolverPackMissing() {
    if (!coldSolverAdmission || !coldSolverPackKey() || wasmSolverMode() !== 'cached' || !coldSolverAdmission.open) return false;
    if (coldSolver) return false;
    let module;
    try { module = solverModule(); } catch { return false; }
    return !validCachedPack(module);
  }
  function publishColdSolverPack() {
    if (!coldSolverAdmission || !coldSolverPackKey()) return { published: false, reason: 'unavailable' };
    let module;
    try { module = solverModule(); } catch { return { published: false, reason: 'unavailable' }; }
    if (validCachedPack(module)) return { published: false, reason: 'cached' };
    prepareEvaluation();
    if (!accessIndex?.world?.cacheWalking || !accessIndex?.retained) return { published: false, reason: 'unsupported-dataset' };
    if (!coldSolverAdmission.admit()) return { published: false, reason: 'memory-cap' };
    coldSolverAdmission.compiles++;
    const entry = compileColdSolverPack(coldSolverRoots(), { skillCaps, f2pCap });
    const stored = storeColdSolverPack(entry);
    if (stored) coldSolverCheckedAt = -Infinity;
    return { published: !!stored, reason: stored ? 'compiled' : 'store-refused', packMs: entry.packMs, packBytes: entry.bytes.length, gates: entry.gates };
  }
  function proposeClosure(state, memberId, options) {
    const mode = wasmSolverMode();
    // A transport baseline (deriveAutomaticTransport) only borrows a solver an
    // ordinary evaluation or prepare() already loaded: it never compiles or
    // loads a pack, and it keeps its own counters.
    const baseline = options?.[TRANSPORT_BASELINE] === true;
    if (!coldSolverAdmission || options?.howRequest || !recipeIds.size || mode === 'off'
      || mode === 'cached' && !coldSolverPack && !coldSolver || baseline && !coldSolver) return null;
    prepareEvaluation();
    if (precompileScopeProblems(definitions, accessIndex, state, memberId).length) { coldSolverCounts[baseline ? 'baselineOutOfScope' : 'outOfScope']++; return null; }
    if (!baseline) ensureColdSolver(mode);
    if (!coldSolver) return null;
    if (coldSolver.scopeProblems(state, memberId).length) { coldSolverCounts[baseline ? 'baselineOutOfScope' : 'outOfScope']++; return null; }
    const started = performance.now();
    let solved;
    try { solved = coldSolver.solve(state, memberId); }
    catch (error) {
      coldSolverCounts[baseline ? 'baselineFailed' : 'failed']++; coldSolverAdmission.open = false;
      releaseColdSolver(`trap:${String(error?.message ?? error).slice(0, 200)}`);
      return null;
    }
    // Cycle, bounded-pass and full-discovery restarts (including on automatic
    // transport baselines) publish JS-specific diagnostics and metrics; keep JS discovery.
    // A NoXp duplicate-output exclusion in the final selection is rejected early
    // when task IDs are unique; repeated PickerIds defer to the JS final pass
    // because selectProcessingSources compares canonical task IDs.
    const { stats } = solved;
    if (stats.cycle || stats.limit || stats.restarts || (stats.noxpDup && !coldSolver.hasDuplicateTaskIds)) { coldSolverCounts[baseline ? 'baselineRejected' : 'rejected']++; return null; }
    coldSolverCounts[baseline ? 'baselineProposed' : 'proposed']++;
    return { baseline, admitted: new Set([...solved.admitted].filter(id => recipeIds.has(id))), multiAdmitted: new Set([...solved.multiAdmitted].filter(id => recipeIds.has(id))),
      status: solved.status, taskIds: solved.taskIds, views: solved.views, duplicateTaskIds: coldSolver.hasDuplicateTaskIds, stats, solveMs: performance.now() - started };
  }
  const sameIds = (left, right) => left.size === right.size && [...left].every(id => right.has(id));
  // Availability must match exactly. Obligation is not part of the proposal;
  // its mismatches are only counted (metrics.coldSolver.obligationMismatches).
  // Compare the compiled prefix in catalogue order so rows that share a PickerId
  // are checked pairwise and generated suffix rows (e.g. house storage) stay allowed.
  function proposalTasksMatch(rows, status, taskIds) {
    if (rows.length < taskIds.length) return null;
    let obligationMismatches = 0;
    for (let t = 0; t < taskIds.length; t++) {
      const row = rows[t];
      if (!row || row.id !== taskIds[t] || (row.status === 'available') !== ((status[t] & ST.AVAILABLE) !== 0)) return null;
      if (row.obligation !== ((status[t] & ST.OBL) !== 0)) obligationMismatches++;
    }
    return { obligationMismatches };
  }
  const customTaskId = id => typeof id === 'string' && (id.startsWith('custom:') || id.startsWith('rs3:task:custom:'));
  // Play fast path (evaluate option playFastPath): the solver's converged
  // validity, obligation and availability seed one projection pass that keeps
  // only the play view's fields (evaluatePass fastPlay). Nothing proves the
  // proposal by JS discovery, so the result is marked metrics.playOnly and is
  // never retained or reused as a full result. Returns null to fall back.
  function evaluatePlayFastPath(state, memberId, options, proposal, membership, started) {
    const decline = reason => { coldSolverCounts.playDeclined++; coldSolverCounts.playDeclineReason = reason; return null; };
    if (!uniqueTaskKeys || proposal.duplicateTaskIds) return decline('duplicate-ids');
    if (proposal.status.length !== compiled.length || proposal.taskIds.some((id, t) => compiled[t].id !== id)) return decline('catalogue');
    if (state.tasks?.some(task => customTaskId(task?.id))) return decline('custom-tasks');
    const replay = { dependencyMemo: undefined, access: [], rawAccess: new Map(), transportMemo: {}, surfaceEligibility: new WeakMap(), spatialFailures: new WeakMap(), base: new Map(), baseOwnership: new WeakMap(), expansions: new Map(), entitySources: new Map(), accessEvaluations: 0, rawAccessEvaluations: 0, baseCollections: 0,
      incrementalPasses: 0, finalizations: 0, membership, fastPlay: { status: proposal.status } };
    const result = evaluatePass(state, memberId, options, proposal.admitted, proposal.multiAdmitted, replay, true).next().value;
    if (result.fastPlayDeclined) return decline(result.fastPlayDeclined);
    // The projection's own selection and skill state must reproduce the solver's.
    const { processing } = result;
    const finalAdmitted = new Set(processing.eligibleTaskIds.filter(id => recipeIds.has(id)));
    const finalMulti = new Set(processing.multiTaskIds.filter(id => recipeIds.has(id)));
    if (!sameIds(finalAdmitted, proposal.admitted) || !sameIds(finalMulti, proposal.multiAdmitted)) return decline('selection');
    if (Object.keys(processing.sourceExclusions ?? {}).length) return decline('source-exclusions');
    const { views } = proposal;
    if (views && !views.skills.every((skill, s) => {
      const training = result.training[skill];
      return training && training.level === views.levels[s] && training.passiveLevel === views.passive[s] && training.primary === (views.trained[s] !== 0);
    })) return decline('skills');
    coldSolverCounts.playAccepted++;
    Object.defineProperty(result.metrics, 'processingPasses', { value: 1, configurable: true });
    Object.defineProperty(result.metrics, 'playOnly', { value: true, configurable: true });
    Object.defineProperty(result.metrics, 'coldSolver', { value: { solveMs: proposal.solveMs, ...proposal.stats, playFastPath: true }, configurable: true });
    Object.defineProperty(result.metrics, 'unlockCalculation', { value: { path: 'full', reason: 'play-fast-path', reusedChecks: 0, calculatedChecks: 0 } });
    result.metrics.elapsedMs = performance.now() - started;
    result.diagnostics.push(...processing.diagnostics);
    return result;
  }
  function computeEligibility(state, memberId, options) {
    if (options?.cancelled?.()) throw createEvaluationCancelledError();
    const started = performance.now();
    prepareEvaluation();
    // Immutable replay caches are confined to one evaluation. Ordinary growth
    // resumes discovery; full, retracted and mode-changing closures start fresh.
    const ownershipShape = state.members.every(owner => Array.isArray(owner.unlocked));
    const reuse = incrementalUnlocks && ownershipShape && options?.reuseEligibility !== false && !options?.howRequest && !options?.[TRANSPORT_BASELINE] && eligibilityBudget?.byteLimit > 0;
    const baseKey = reuse ? eligibilityInputKey({ ...state, members: state.members.map(owner => ({ ...owner, unlocked: [] })) }, memberId, options, ownedCatalogueSemantics) : undefined;
    let seed, retainedBase, reason = incrementalUnlocks && !ownershipShape ? 'unsupported-ownership' : reuse ? 'missing-base' : 'disabled-or-proof';
    if (reuse) {
      const failure = settleDependencyBases();
      if (failure && deferBookkeeping) deferBookkeeping(() => { throw failure; });
      retainedBase = dependencyBases.get(baseKey);
    }
    if (retainedBase) {
      const base = deserialize(retainedBase);
      const additions = state.members.some((owner, i) => owner.unlocked.length > base.unlocked[i].length);
      if (additions && state.members.every((owner, i) => base.unlocked[i].every((chunk, j) => owner.unlocked[j] === chunk))) {
        seed = base.entries; reason = 'ownership-addition'; eligibilityBudget.touch(retainedBase);
      } else reason = 'not-an-unlock';
    }
    const dependencyMemo = reuse ? createDependencyMemo(seed) : undefined;
    const finish = (result, memo = dependencyMemo) => {
      Object.defineProperty(result.metrics, 'unlockCalculation', { value: {
        path: seed ? 'incremental' : 'full', reason, reusedChecks: memo?.hits ?? 0, calculatedChecks: memo?.misses ?? 0,
      } });
      if (memo) {
        // Capture the finished inputs now; only serialization and admission wait.
        const unlocked = state.members.map(owner => [...owner.unlocked]), entries = memo.export();
        if (deferBookkeeping) {
          pendingDependencyBases.push({ baseKey, unlocked, entries, queuedAt: eligibilityBudget.reserveSequence?.() });
          deferBookkeeping(settleDeferredDependencyBases);
        } else storeDependencyBase(baseKey, unlocked, entries);
      }
      return result;
    };
    const replay = { dependencyMemo, access: [], rawAccess: new Map(), transportMemo: {}, surfaceEligibility: new WeakMap(), spatialFailures: new WeakMap(), base: new Map(), baseOwnership: new WeakMap(), expansions: new Map(), entitySources: new Map(), accessEvaluations: 0, rawAccessEvaluations: 0, baseCollections: 0,
      incrementalPasses: 0, finalizations: 0 };
    const memberItems = new Map(), memberSources = new Map(), accessSources = new Map();
    replay.membership = {
      accessSource(kind, name, location, f2p) {
        if (!f2p) return null;
        let names = accessSources.get(kind);
        if (!names) accessSources.set(kind, names = new Map());
        if (!names.has(name)) names.set(name, locationSensitiveMembership.has(`${kind}\u0000${name}`) ? new Map()
          : membershipSourceBlocker(kind, name, undefined, f2p) ?? evaluateSourceMembership(kind, name, f2p));
        const locations = names.get(name);
        if (!(locations instanceof Map)) return locations;
        if (!locations.has(location)) locations.set(location,
          membershipSourceBlocker(kind, name, location, f2p) ?? evaluateSourceMembership(kind, name, f2p));
        return locations.get(location);
      },
      item(name, f2p, definitions) {
        if (!f2p) return null;
        let cache = memberItems.get(definitions);
        if (!cache) { cache = new Map(); memberItems.set(definitions, cache); }
        if (!cache.has(name)) cache.set(name, evaluateItemMembership(name, f2p, definitions));
        return cache.get(name);
      },
      source(kind, name, f2p, category) {
        if (!f2p) return null;
        // Task membership is already prepared once per invocation; its unique
        // catalogue labels cannot benefit from a second lookup cache.
        if (kind === 'Task') return evaluateSourceMembership(kind, name, f2p, category);
        let categories = memberSources.get(kind);
        if (!categories) { categories = new Map(); memberSources.set(kind, categories); }
        let names = categories.get(category);
        if (!names) { names = new Map(); categories.set(category, names); }
        if (!names.has(name)) names.set(name, evaluateSourceMembership(kind, name, f2p, category));
        return names.get(name);
      },
    };
    // A verified list snapshot already found this stable processing closure.
    // Replay the same fresh final pass, including all proof admission ordering.
    if (options?.howRequest?.closure) {
      const closure = options.howRequest.closure;
      return evaluatePass(state, memberId, options, new Set(closure.eligibleTaskIds.filter(id => recipeIds.has(id))),
        new Set(closure.multiTaskIds.filter(id => recipeIds.has(id))), replay, true).next().value;
    }
    let admitted = new Set(), multiAdmitted = new Set(), result;
    // deriveAutomaticTransport evaluates its transport-off baseline again after
    // every roll (its content key includes ownership). That fixpoint is the
    // same monotone closure, so it reuses the verified warm start below; its
    // seeds live under their own key prefix and never seed an ordinary result.
    const transportBaseline = options?.[TRANSPORT_BASELINE] === true;
    const canSeedClosure = !options?.howRequest && (transportBaseline || options?.reuseEligibility !== false) && !dependencyMemo && ownershipShape && recipeIds.size > 0 && eligibilityBudget?.byteLimit > 0;
    const seedKey = canSeedClosure ? (transportBaseline ? 'transport-baseline\u0000' : '') + eligibilityInputKey({ ...state, members: state.members.map(owner => ({ ...owner, unlocked: [] })) }, memberId, undefined, ownedCatalogueSemantics) : undefined;
    const seen = new Map();
    let evaluation, processing, retainedClosure = false;
    const proposal = proposeClosure(state, memberId, options);
    if (proposal?.baseline) {
      // A transport baseline publishes only its compact final projection
      // (producer rows, access, items, training, processing), which is the
      // same final pass JS discovery runs on its converged sets. Accept the
      // solver's sets only when that pass reproduces them with no source
      // exclusions and the solver's converged skill levels, passive levels
      // and primary flags; otherwise discover in JS.
      //
      // The pass first seeds task validity from the solver's ST.VALID bits
      // (replay.seedValid), as the play fast path does, so it skips the
      // discovery scan. It keeps JS obligation and rows, and declines unless
      // the seed is closed: no in-scope invalid row may pass check in the
      // converged state (evaluatePass, transport baseline projection). A
      // declined or mismatched seed reruns the unseeded pass below.
      const baselineReplay = extra => ({ dependencyMemo: undefined, access: [], rawAccess: new Map(), transportMemo: {}, surfaceEligibility: new WeakMap(), spatialFailures: new WeakMap(), base: new Map(), baseOwnership: new WeakMap(), expansions: new Map(), entitySources: new Map(), accessEvaluations: 0, rawAccessEvaluations: 0, baseCollections: 0,
        incrementalPasses: 0, finalizations: 0, membership: replay.membership, ...extra });
      const { views } = proposal;
      const reproduces = (proposed, skills) => {
        const finalAdmitted = new Set(proposed.processing.eligibleTaskIds.filter(id => recipeIds.has(id)));
        const finalMulti = new Set(proposed.processing.multiTaskIds.filter(id => recipeIds.has(id)));
        return sameIds(finalAdmitted, proposal.admitted) && sameIds(finalMulti, proposal.multiAdmitted)
          && Object.keys(proposed.processing.sourceExclusions ?? {}).length === 0
          && views && skills && views.skills.every((skill, s) => skills.levels[skill] === views.levels[s]
            && skills.passive[skill] === views.passive[s] && skills.trained.has(skill) === (views.trained[s] !== 0));
      };
      const accept = (proposed, seeded) => {
        coldSolverCounts.baselineAccepted++;
        if (seeded) coldSolverCounts.baselineSeeded++;
        Object.defineProperty(proposed.metrics, 'processingPasses', { value: 1, configurable: true });
        Object.defineProperty(proposed.metrics, 'coldSolver', { value: { solveMs: proposal.solveMs, ...proposal.stats, transportBaseline: true, ...seeded ? { seededValidity: true } : {} }, configurable: true });
        proposed.metrics.elapsedMs = performance.now() - started;
        proposed.diagnostics.push(...proposed.processing.diagnostics);
        return finish(proposed);
      };
      const seedDecline = !uniqueTaskKeys || proposal.duplicateTaskIds ? 'duplicate-ids'
        : proposal.status.length !== compiled.length || proposal.taskIds.some((id, t) => compiled[t].id !== id) ? 'catalogue'
          : state.tasks?.some(task => customTaskId(task?.id)) ? 'custom-tasks' : null;
      let declined = seedDecline;
      if (!declined) {
        const seededReplay = baselineReplay({ seedValid: proposal.status });
        const seeded = evaluatePass(state, memberId, options, proposal.admitted, proposal.multiAdmitted, seededReplay, true).next().value;
        if (seeded.fastPlayDeclined) declined = seeded.fastPlayDeclined;
        else if (reproduces(seeded, seededReplay.baselineSkills)) return accept(seeded, true);
        else declined = 'selection';
      }
      coldSolverCounts.baselineSeedDeclined++; coldSolverCounts.baselineSeedDeclineReason = declined;
      const unseededReplay = baselineReplay();
      const proposed = evaluatePass(state, memberId, options, proposal.admitted, proposal.multiAdmitted, unseededReplay, true).next().value;
      if (reproduces(proposed, unseededReplay.baselineSkills)) return accept(proposed, false);
      coldSolverCounts.baselineRejected++;
    } else if (proposal) {
      if (options?.playFastPath === true) {
        const fast = evaluatePlayFastPath(state, memberId, options, proposal, replay.membership, started);
        if (fast) return fast;
      }
      // Run the speculative final pass with isolated replay counters and an
      // isolated dependency memo so a rejected proposal cannot contaminate
      // JS fallback metrics or incremental unlock counts.
      const specDependencyMemo = reuse ? createDependencyMemo(seed) : undefined;
      const specReplay = { dependencyMemo: specDependencyMemo, access: [], rawAccess: new Map(), transportMemo: {}, surfaceEligibility: new WeakMap(), spatialFailures: new WeakMap(), base: new Map(), baseOwnership: new WeakMap(), expansions: new Map(), entitySources: new Map(), accessEvaluations: 0, rawAccessEvaluations: 0, baseCollections: 0,
        incrementalPasses: 0, finalizations: 0, membership: replay.membership };
      const proposed = evaluatePass(state, memberId, options, proposal.admitted, proposal.multiAdmitted, specReplay, true).next().value;
      const finalAdmitted = new Set(proposed.processing.eligibleTaskIds.filter(id => recipeIds.has(id)));
      const finalMulti = new Set(proposed.processing.multiTaskIds.filter(id => recipeIds.has(id)));
      // Reject any proposal where a NoXp duplicate-output exclusion fired: a
      // non-monotone exclusion can mask a cyclic/different empty-start closure
      // even when the duplicate source is produced transitively by another task.
      const matched = sameIds(finalAdmitted, proposal.admitted) && sameIds(finalMulti, proposal.multiAdmitted)
        && proposalTasksMatch(proposed.tasks, proposal.status, proposal.taskIds);
      if (matched && Object.keys(proposed.processing.sourceExclusions ?? {}).length === 0) {
        coldSolverCounts.accepted++;
        Object.defineProperty(proposed.metrics, 'processingPasses', { value: 1, configurable: true });
        Object.defineProperty(proposed.metrics, 'coldSolver', { value: { solveMs: proposal.solveMs, ...proposal.stats, ...matched }, configurable: true });
        proposed.metrics.elapsedMs = performance.now() - started;
        proposed.diagnostics.push(...proposed.processing.diagnostics);
        if (canSeedClosure) storeClosureSeed(seedKey, state, finalAdmitted, finalMulti, resultClosureMeta.get(proposed));
        return finish(proposed, specDependencyMemo);
      }
      // Not a verified fixpoint matching empty-start discovery: discard it and discover in JS.
      coldSolverCounts.rejected++;
    }
    if (canSeedClosure) {
      const closureSeed = findClosureSeed(seedKey, state);
      if (closureSeed) {
        const seededAdmitted = new Set(closureSeed.admitted.filter(id => recipeIds.has(id)));
        const seededMulti = new Set(closureSeed.multiAdmitted.filter(id => recipeIds.has(id)));
        const expectedClosure = { admitted: seededAdmitted, multiAdmitted: seededMulti, setWinners: closureSeed.setWinners,
          invariant: closureSeed.invariant, groupWinners: closureSeed.groupWinners ?? null, monotoneExact: false };
        const speculative = evaluatePass(state, memberId, options, seededAdmitted, seededMulti, replay, true, expectedClosure);
        const specResult = speculative.next().value;
        if (specResult.monotoneGrowth) {
          admitted = seededAdmitted;
          multiAdmitted = seededMulti;
          evaluation = speculative;
          processing = specResult.processing;
          retainedClosure = true;
        } else if (!specResult.speculativeMiss) {
          const specAdmitted = new Set(specResult.processing.eligibleTaskIds.filter(id => recipeIds.has(id)));
          const specMulti = new Set(specResult.processing.multiTaskIds.filter(id => recipeIds.has(id)));
          const specMeta = resultClosureMeta.get(specResult);
          const exactMatch = (expectedClosure.monotoneExact || (specMeta?.invariant && specMeta.invariant === closureSeed.invariant))
            && specAdmitted.size === seededAdmitted.size
            && specMulti.size === seededMulti.size
            && [...seededAdmitted].every(id => specAdmitted.has(id))
            && [...seededMulti].every(id => specMulti.has(id));
          if (exactMatch) {
            Object.defineProperty(specResult.metrics, 'processingPasses', { value: 1, configurable: true });
            specResult.metrics.elapsedMs = performance.now() - started;
            specResult.diagnostics.push(...specResult.processing.diagnostics);
            storeClosureSeed(seedKey, state, specAdmitted, specMulti, specMeta);
            return finish(specResult);
          }
        }
      }
    }
    if (!evaluation) {
      evaluation = evaluatePass(state, memberId, options, admitted, multiAdmitted, replay);
      processing = evaluation.next().value;
    }
    function restartFullDiscovery() {
      replay.fullDiscovery = true;
      admitted = new Set(); multiAdmitted = new Set(); seen.clear();
      retainedClosure = false;
      evaluation = evaluatePass(state, memberId, options, admitted, multiAdmitted, replay);
      processing = evaluation.next().value;
    }
    for (let pass = 0; pass <= recipeIds.size + 2; pass++) {
      if (options?.cancelled?.()) throw createEvaluationCancelledError();
      const next = new Set(processing.eligibleTaskIds.filter(id => recipeIds.has(id)));
      const nextMulti = new Set(processing.multiTaskIds.filter(id => recipeIds.has(id)));
      const signature = JSON.stringify([[...next].sort(), [...nextMulti].sort()]);
      if (next.size === admitted.size && [...next].every(id => admitted.has(id)) && nextMulti.size === multiAdmitted.size && [...nextMulti].every(id => multiAdmitted.has(id))) {
        if (!replay.fullDiscovery || retainedClosure) {
          // Discovery can retain monotone facts, but public source ordering,
          // partner training and Slayer release provenance follow a fresh pass.
          evaluation = evaluatePass(state, memberId, options, admitted, multiAdmitted, replay, true);
        }
        result = evaluation.next().value;
        const finalAdmitted = new Set(result.processing.eligibleTaskIds.filter(id => recipeIds.has(id)));
        const finalMulti = new Set(result.processing.multiTaskIds.filter(id => recipeIds.has(id)));
        if (!replay.fullDiscovery && (finalAdmitted.size !== admitted.size || [...finalAdmitted].some(id => !admitted.has(id))
          || finalMulti.size !== multiAdmitted.size || [...finalMulti].some(id => !multiAdmitted.has(id)))) {
          // A custom graph may invalidate the narrower monotone discovery.
          // Restart with the original full staged closure and an independent
          // bounded cycle search; only immutable replay memo entries survive.
          restartFullDiscovery();
          pass = -1;
          continue;
        }
        Object.defineProperty(result.metrics, 'processingPasses', { value: pass + 1, configurable: true });
        result.metrics.elapsedMs = performance.now() - started;
        result.diagnostics.push(...result.processing.diagnostics);
        if (canSeedClosure) storeClosureSeed(seedKey, state, finalAdmitted, finalMulti, resultClosureMeta.get(result));
        return finish(result);
      }
      if (seen.has(signature)) {
        if (!replay.fullDiscovery) {
          restartFullDiscovery();
          pass = -1;
          continue;
        }
        // Circular competing recipes must not manufacture their own source.
        // Retain only admissions shared by the cycle and replay once, failing
        // closed for the disputed sources while preserving independent roots.
        const cycle = [...seen.values()].slice(seen.get(signature).index).map(entry => entry.ids);
        const common = new Set([...next].filter(id => cycle.every(ids => ids.has(id))));
        const finalEvaluation = evaluatePass(state, memberId, options, common, new Set(), replay, true);
        result = finalEvaluation.next().value;
        result.diagnostics.push({ kind: 'processing-source-cycle', detail: 'Competing circular recipes did not stabilize; disputed output sources were excluded.' });
        Object.defineProperty(result.metrics, 'processingPasses', { value: pass + 2 });
        result.metrics.elapsedMs = performance.now() - started;
        result.diagnostics.push(...result.processing.diagnostics);
        return finish(result);
      }
      if (pass === recipeIds.size + 2 && !replay.fullDiscovery) {
        restartFullDiscovery();
        pass = -1;
        continue;
      }
      seen.set(signature, { index: seen.size, ids: next });
      const grows = !replay.fullDiscovery && [...admitted].every(id => next.has(id)) && nextMulti.size === multiAdmitted.size
        && [...nextMulti].every(id => multiAdmitted.has(id));
      admitted = next;
      multiAdmitted = nextMulti;
      if (grows) {
        replay.incrementalPasses++;
        retainedClosure = true;
        processing = evaluation.next({ admitted }).value;
      } else {
        evaluation = evaluatePass(state, memberId, options, admitted, multiAdmitted, replay);
        retainedClosure = false;
        processing = evaluation.next().value;
      }
    }
    // Each ordinary source chain converges within its recipe count. A custom
    // oscillating catalogue cannot silently publish a speculative last pass.
    const finalEvaluation = evaluatePass(state, memberId, options, new Set(), new Set(), replay, true);
    result = finalEvaluation.next().value;
    result.diagnostics.push({ kind: 'processing-source-limit', detail: 'Processing source selection exceeded its bounded passes; recipe outputs were excluded.' });
    result.metrics.elapsedMs = performance.now() - started;
    return finish(result);
  }
  // Dataset-bound engines serve shared workers; injected definitions retain
  // the existing small-cache default for direct callers.
  const eligibilityCache = createEligibilityCache({ limit: dataset ? 64 : 2, budget: eligibilityBudget, ownedCatalogueSemantics, deferBookkeeping });
  const computeProfiledEligibility = PROFILE_ENABLED ? (...args) => profile.span('eligibility', () => computeEligibility(...args)) : computeEligibility;
  const howInputs = new WeakMap();
  const projectedState = state => ({ ...state, members: state.members.map(owner => projectMemberTaskFacts(state, owner, catalogue)) });
  function seedClosureFromResult(state, memberId, result) {
    if (!eligibilityBudget || eligibilityBudget.byteLimit === 0 || !recipeIds.size) return;
    if (!state.members.every(owner => Array.isArray(owner.unlocked))) return;
    const proc = result.processing;
    if (!proc || Object.keys(proc.sourceExclusions ?? {}).length > 0) return;
    const member = state.members.find(value => value.id === memberId);
    if (!member) return;
    const legacyMap = state.legacy?.maps?.[member.sourceMapId] ?? {};
    const rules = resolveTaskRules(!hasGameplayMigration(state, member) ? legacyMap.rules : {}, state.taskRules, member.taskRules);
    for (const { ruleId } of taskRuleDiagnostics(rules, { memberId })) {
      if (Object.hasOwn(taskRuleCutoffDefaults, ruleId)) rules[ruleId] = taskRuleCutoffDefaults[ruleId];
      else delete rules[ruleId];
    }
    rules.F2P = state.rules?.['content.f2p'] ?? true;
    if (on(rules, 'Boosting', false) && processingBoostEntries?.length) {
      const itemsByName = new Map(result.items.map(row => [row.name, row.sources]));
      for (let i = 0; i < processingBoostEntries.length; i++) {
        const [name, field] = processingBoostEntries[i];
        if (field === 'items') {
          const sources = itemsByName.get(name);
          if (sources && !sources.some(s => s.processingMode !== 'multi' && s.kind !== 'task' && s.kind !== 'reward')) return;
        } else if (Array.isArray(result.access?.[field]) && result.access[field].includes(name)) return;
      }
    }
    const admitted = new Set((proc.eligibleTaskIds ?? []).filter(id => recipeIds.has(id)));
    const multiAdmitted = new Set((proc.multiTaskIds ?? []).filter(id => recipeIds.has(id)));
    if (admitted.size === 0 && multiAdmitted.size === 0) return;
    const seedKey = eligibilityInputKey({ ...state, members: state.members.map(owner => ({ ...owner, unlocked: [] })) }, memberId, undefined, ownedCatalogueSemantics);
    const unlocked = state.members.map(owner => [...new Set(owner.unlocked)]);
    const signature = unlocked.map(list => list.join(',')).join('|');
    if (closureSeeds.get(seedKey)?.some(entry => entry.signature === signature)) return;
    const setWinners = new Map();
    for (let i = 0; i < setTasks.length; i++) {
      const task = setTasks[i], row = result.tasks[task.order];
      if (!row || row.id !== task.id || !row.obligation) continue;
      if (row.status !== 'available' && !row.blockers?.every(b => b.kind === 'outclassed')) continue;
      const previous = setWinners.get(task.record.Set);
      if (!previous || Number(task.record.Priority ?? Infinity) < Number(previous.record.Priority ?? Infinity)) setWinners.set(task.record.Set, task);
    }
    const winners = [...setWinners.entries()].map(([setName, task]) => `${setName}=${task.key}`).sort();
    const skillSig = [];
    const trainingInput = {};
    for (const skill of Object.keys(skillCaps)) {
      const training = result.training?.[skill];
      if (!training) return;
      trainingInput[skill] = { passiveLevel: training.passiveLevel, primary: training.primary, manualPrimary: training.manualPrimary === true };
      if (processingSkills.has(skill) && skillCaps[skill]) skillSig.push(`${skill}:${training.passiveLevel}:${training.primary ? 1 : 0}`);
    }
    // Eligibility cache serialization drops non-enumerable closure metadata on
    // result.processing; recompute those exact fields once when seeding.
    const metaProc = proc.groupWinners !== undefined ? proc
      : selectProcessingSources(result.tasks, result.items, trainingInput, rules, definitions, result.access);
    if (Object.keys(metaProc.sourceExclusions ?? {}).length > 0) return;
    const avail = [];
    for (let i = 0; i < result.tasks.length; i++) {
      const row = result.tasks[i];
      if (row.status === 'available' && !row.personalCompleted && recipeIds.has(row.id)) {
        avail.push(`${row.id}:${metaProc.effectiveLevels?.[row.id] ?? row.level}:${row.processingPrimary ? 1 : 0}`);
      }
    }
    const invariant = [winners.join('|'), skillSig.join('|'), (metaProc.conditionalTaskIds ?? []).join(','),
      (metaProc.groupMembers ?? []).join('|'), avail.join(',')].join('\n');
    storeClosureSeed(seedKey, state, admitted, multiAdmitted, { setWinners, invariant, groupWinners: metaProc.groupWinners });
  }
  function evaluate(state, memberId, options) {
    state = projectedState(state);
    const isBaseline = options?.[TRANSPORT_BASELINE] === true;
    const result = isBaseline
      ? computeProfiledEligibility(state, memberId, options)
      : eligibilityCache.evaluate(state, memberId, options, () => computeProfiledEligibility(state, memberId, options));
    if (wasmSolverMode() === 'off' && Object.hasOwn(result.metrics, 'coldSolver')) delete result.metrics.coldSolver;
    // A play-only or transport-baseline result is never a How baseline.
    if (result.metrics.processingFallbacks === 0 && !result.metrics.playOnly && !isBaseline) {
      howInputs.set(result.processing, eligibilityInputKey(state, memberId, undefined, ownedCatalogueSemantics));
      if (result.metrics.eligibilityCacheHit === true && !incrementalUnlocks) {
        prepareEvaluation();
        seedClosureFromResult(state, memberId, result);
      }
    }
    return result;
  }
  function how(state, memberId, taskId, { limits, context, cancelled, baseline, budgetMs } = {}) {
    // budgetMs is a trusted operator/test override of the whole request's wall
    // clock (eligibility capture plus replay); caller limits stay capped at 25 s.
    state = { ...state, members: state.members.map(owner => projectMemberTaskFacts(state, owner, catalogue)) };
    const inputKey = eligibilityInputKey(state, memberId, undefined, ownedCatalogueSemantics);
    const closure = baseline?.processing && howInputs.get(baseline.processing) === inputKey ? baseline.processing : undefined;
    const budget = Number.isFinite(budgetMs) && budgetMs >= 0 ? budgetMs : Math.min(25000, limits?.replayMs ?? 20000);
    const howRequest = { taskId, limits, cancelled, closure, deadline: performance.now() + budget, context: { datasetDigest: dataset?.digest ?? 'injected', capabilityInputKey: inputKey, ...context } };
    try { return computeEligibility(state, memberId, { reuseEligibility: false, howRequest }).howProof; }
    catch (error) { if (error.proof) return error.proof; throw error; }
  }
  // Startup preparation also loads (or, with RS3_WASM_SOLVER=1, compiles) the
  // closure pack, so the first roll does not pay for it.
  function prepare() {
    prepareEvaluation();
    const mode = wasmSolverMode();
    if (coldSolverAdmission && mode !== 'off' && (mode === 'force' || coldSolverPack)) ensureColdSolver(mode);
  }
  return Object.freeze({ catalogue, prepare, evaluate, how, coldSolverPackMissing, publishColdSolverPack, coldSolverStatus: () => coldSolverStatus,
    accessIndex: () => accessIndex,
    retentionVersion: () => `${evaluationPrepared}:${!!accessIndex}:${accessRetentionVersion(definitions)}`,
    retentionState: () => {
      const access = accessRetentionState(definitions);
      return { structural: `${evaluationPrepared}:${!!accessIndex}:${access.ready}:${coldSolverStatus}`, parsedRatesBytes: access.parsedRatesBytes, coldSolverBytes: coldSolver?.memoryBytes() ?? 0 };
    },
    coldSolverState: () => ({ status: coldSolverStatus, ...coldSolverCounts, timings: coldSolver?.timings ?? null }),
    releaseColdSolver,
    retentionRoots: () => [definitions, accessBranches, accessIndex, entrances, compiled, byKey, byId, compileDiagnostics,
      usefulGates, nexusDestinations, slayerGates, slayerEntranceTasks, catalogue, processingSetFields, emptyProcessingAccess,
      outputGates, producers, declaredOutputRoots, processingTasks, recipeIds, processingBoostFields,
      processingRowsForDiscovery, capabilitySeeds, primarySkillTasks, pointTasks, setTasks, tasksById, equipmentEntries, rangedAmmoEntries, boneItemsList, slayerMonsterLevels, processingBoostEntries, unsupportedTasks, playUnsupportedTasks, playSpecialistTasks, playSourceLocationObjects, accessRetentionRoots(definitions),
      ...(coldSolver ? coldSolver.retentionRoots() : [])],
    release() { pendingDependencyBases.length = 0; eligibilityCache.clear(); clearClosureSeeds(); for (const key of dependencyBases.keys()) forgetDependencyBase(key); releaseAccessRetention(definitions); releaseColdSolver('released'); },
    eligibilityProofKey: (state, memberId, options) => eligibilityInputKey(projectedState(state), memberId, options, ownedCatalogueSemantics),
    exportEligibilityProof: (key, maxBytes) => eligibilityCache.exportProof(key, maxBytes),
    exportEligibilityProofChunk: (key, maxBytes, offset, proofId) => eligibilityCache.exportProofChunk(key, maxBytes, offset, proofId),
    beginEligibilityImport: (key, proof) => eligibilityCache.beginImport(key, proof),
    importEligibilityProof: (key, proof) => eligibilityCache.importProof(key, proof) });
}
