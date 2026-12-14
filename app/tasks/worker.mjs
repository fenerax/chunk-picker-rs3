const PROFILE_ENABLED = process.env.RS3_PROFILE === '1';
import { assertWorkerHeapLimit } from './worker-limits.mjs';
if (workerData.enforceMemoryLimit) assertWorkerHeapLimit();
const profile = PROFILE_ENABLED ? await import('../profile-spans.mjs') : undefined;
import { createWorkerCacheBudget, trackSnapshotCore } from './snapshot-cache.mjs';
import { createSerializedSnapshotCache } from './serialized-snapshot-cache.mjs';
import { createSnapshotHotSet } from './snapshot-hot-set.mjs';
import { createDeferredBookkeeping } from './deferred-bookkeeping.mjs';
import { createStaticStateResolver } from './static-state-transfer.mjs';
import { createHowCache } from './how-cache.mjs';
import { taskWhyDisplay, createTaskWhyIndex } from './task-why-display.mjs';
import { startupPhase } from '../startup-timing.mjs';
import { prepareWorkerDefinitions } from '../dataset-pipeline.mjs';
import { selectedDataset } from '../dataset-runtime.mjs';
import { parentPort, workerData } from 'node:worker_threads';
import { createTaskEngine, taskId, plainLabel } from './engine.mjs';
import { legacyTaskId, resolveIdentity } from './identity.mjs';
import { applySkillGuideTasks } from '../data/skill-guides.mjs';
import { prepareChunkPredictionState, predictChunkFromPreparedState, predictChunkFromValidatedState } from '../core/planning.mjs';
import { hasResidentIdentities } from '../core/resident-copy.mjs';
import { identityEntries, identityValue } from './identity-dictionary.mjs';
import { createRuleRegistry, createRollPoolCache, evaluateRollPool, partnerConnections } from '../core/rules.mjs';
import { buildWorld } from '../data/world.mjs';
import { configureAutomaticTransport } from '../core/automatic-transport.mjs';
import { SANDBOX_FORMAT, normalizeSandboxRequest, sandboxTaskCatalogue, applySandboxChanges, sandboxDelta, compactSandboxPrediction } from '../sandbox.mjs';
import { selectPresentedTasks, buildEquipmentCatalogue } from './presentation.mjs';
import { evaluateEquipment, buildCurrentBiS } from './equipment.mjs';
import { buildActivityInfo } from './activity.mjs';
import { createCollectionEngine, selectCollectionGoals } from './collection.mjs';
import { estimateChunk } from './time-estimates.mjs';
import { resolveDeathSettings } from '../core/death-settings.mjs';
import { decodeLegacyText, hasGameplayMigration } from './migration.mjs';
import { projectPlayResult, projectPlayTask, projectBiSResult, PLAY_VIEW, BIS_VIEW } from '../play-view.mjs';
import { projectDuoSidebarResult } from '../duo-play-view.mjs';
import { buildTaskCatalogue, encodePlayV2JSON } from '../play-v2.mjs';
import { PLAY_V2_FIELDS, PLAY_V2_DIGEST } from '../play-v2-fields.mjs';
import { gzipJSONObjectPrefix } from './gzip-prefix.mjs';
import { chunkPlanningLookup, chunkPlanningLookupSteps } from './chunk-planning-index.mjs';
import { projectMapTaskLocations } from './map-task-locations.mjs';
import { createTaskReuseFingerprint, createRollPoolTaskFingerprint } from './unlock-reuse.mjs';
import { STATE_SNAPSHOT_LIMIT } from './state-transfer.mjs';
import { createStateSnapshotCache, stateInputRetentionLedger } from './retained-data.mjs';
import { serviceMemoryBudget, boundedMemoryOption } from '../service-memory-budget.mjs';
import { analyzeAreaCheck, normalizeAreaCheckRequest } from './area-check.mjs';
import { serialize } from 'node:v8';
import { createWarmResults, warmResultNamespace } from './warm-results.mjs';
import { createWarmStore, WARM_COLD_SOLVER_LIMITS, COLD_SOLVER_STORE } from './warm-store.mjs';
import { wasmSolverMode } from './cold-solver/solver.mjs';
import { COLD_SOLVER_REARM_COOLDOWN_MS } from './cold-solver/pack-publication.mjs';
import path from 'node:path';
import { eligibilityTransferList, releaseEligibilityChunk } from './eligibility-transfer.mjs';
import { preparedCollectionKey, decodePreparedCollection, encodePreparedCollection, readPreparedCollectionFile } from './prepared-collection.mjs';
import { OWNED_CALCULATOR_TRANSPORT, createOwnedCalculatorReceiver } from './owned-transport.mjs';
import { applyOwnedCatalogueRows } from './owned-catalogue-view.mjs';

const profileBodyStarted = PROFILE_ENABLED ? profile.now() : 0;
startupPhase('worker:modules');
// Definitions compile once in this isolated worker. Evaluation never runs on
// the HTTP/save event loop and receives a structured-cloned state snapshot.
if (workerData.datasetDigest && workerData.datasetDigest !== selectedDataset.digest) throw new Error('Worker dataset digest mismatch.');
// Same conservative namespace as durable calculator results: dataset, complete
// semantic worker inputs, runtime and all application sources.
const proofNamespace = warmResultNamespace(workerData);
// Both stores share one root, so a persistent lock failure is reported once.
const warmLockWarnings = { warned: false };
const warmResults = createWarmResults(workerData, { namespace: proofNamespace, lockWarnings: warmLockWarnings });
// Compiled closure-solver packs share the warm store and its namespace: a pack
// is reused only for identical semantic worker inputs, sources and runtime.
const coldSolverStore = wasmSolverMode() !== 'off' && typeof workerData.warmStoreDirectory === 'string' && proofNamespace
  ? createWarmStore(path.join(workerData.warmStoreDirectory, COLD_SOLVER_STORE), WARM_COLD_SOLVER_LIMITS, { lockWarnings: warmLockWarnings }) : undefined;
const coldSolverCache = coldSolverStore && { namespace: proofNamespace,
  get: key => coldSolverStore.get(key), put: (key, bytes) => coldSolverStore.put(key, bytes) };
const collectPreparedCollection = workerData.collectPreparedCollection || !!workerData.preparedCollectionFile;
const preparationKey = collectPreparedCollection || workerData.preparedCollection ? preparedCollectionKey(workerData) : undefined;
let collectionEntry = workerData.preparedCollection, collectionFile = workerData.preparedCollectionFile;
delete workerData.preparedCollection; delete workerData.preparedCollectionFile;
const definitions = prepareWorkerDefinitions(takeDefinitions(), selectedDataset, workerData.preparedDatasetStages, workerData.datasetOptions);
// Parse once and drop the transfer input. A process worker owns the only other
// copy of those bytes, which would otherwise stay resident for its lifetime.
function takeDefinitions() {
  const raw = workerData.definitionBytes === undefined ? workerData.definitions
    : JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(workerData.definitionBytes));
  delete workerData.definitionBytes; delete workerData.definitions;
  return raw;
}
const mapLocationResults = new WeakMap();
function mapLocationsFor(result) {
  let locations = mapLocationResults.get(result);
  if (!locations) {
    locations = projectMapTaskLocations(definitions, result, workerData.world);
    mapLocationResults.set(result, locations);
  }
  return locations;
}
function mapPlayResult(result, refreshComplete = true) {
  const locations = mapLocationsFor(result);
  // A queued admission measures the final graph, including these locations.
  if (refreshComplete) completeCache.refreshResult(result);
  sandboxCache.refreshResult(result);
  return { ...projectPlayResult(result), taskLocations: locations };
}
const compileStarted = performance.now();
const memoryBudget = workerData.memoryBudget ?? serviceMemoryBudget();
const snapshotBudget = createWorkerCacheBudget(boundedMemoryOption(process.env.RS3_CALCULATOR_CACHE_BYTES,
  memoryBudget.enforced ? memoryBudget.workerBytes : null) ?? memoryBudget.workerBytes);
const inputByteCeiling = memoryBudget.stateBytes === null ? null : Math.floor(memoryBudget.stateBytes / 2);
// Cache admissions a finished request queues behind its reply. See
// deferred-bookkeeping.mjs; cache readers and ledger probes drain it first.
// A command reply is usually followed at once by its roll-pool jobs, which
// read none of those caches. The check-phase run therefore waits a short grace
// period, re-armed after each roll-pool or rule-preparation reply, and never
// longer than BOOKKEEPING_MAX_DELAY_MS in total. The queue stays bounded by
// its limit, and every cache reader still drains it synchronously first.
const BOOKKEEPING_GRACE_MS = 25, BOOKKEEPING_MAX_DELAY_MS = 750;
let bookkeepingRun, bookkeepingTimer, bookkeepingDeadline = 0, bookkeepingNotified = false, reportBookkeeping = false;
// Keep the scheduler/pool informed while deferred bookkeeping is queued or
// draining so optional resident reads never enter a slot mid-drain and trip
// the 25 ms resident-cancelled-grace watchdog. Enabled only for callers that
// opt into progress/control messages (the scheduler/pool), never direct-worker
// callers expecting one reply per request.
function reportBookkeepingState(pending) {
  if (!reportBookkeeping) return;
  const next = !!pending;
  if (next === bookkeepingNotified) return;
  bookkeepingNotified = next;
  parentPort.postMessage({ type: 'bookkeeping-state', pending: next });
}
function runBookkeepingNow() {
  clearTimeout(bookkeepingTimer);
  const run = bookkeepingRun;
  bookkeepingRun = bookkeepingTimer = undefined;
  bookkeepingDeadline = 0;
  if (!run) return;
  reportBookkeepingState(true);
  try { run(); }
  finally { reportBookkeepingState(bookkeeping.pending); }
}
function armBookkeeping() {
  if (!bookkeepingRun) return;
  const remaining = bookkeepingDeadline - performance.now();
  if (remaining <= 0) { runBookkeepingNow(); return; }
  clearTimeout(bookkeepingTimer);
  bookkeepingTimer = setTimeout(runBookkeepingNow, Math.min(BOOKKEEPING_GRACE_MS, remaining));
  bookkeepingTimer.unref?.();
}
const rawBookkeeping = createDeferredBookkeeping({ limit: 8, schedule: run => setImmediate(() => {
  bookkeepingRun = run; bookkeepingDeadline = performance.now() + BOOKKEEPING_MAX_DELAY_MS;
  armBookkeeping();
}) });
const bookkeeping = {
  get pending() { return rawBookkeeping.pending; },
  get failures() { return rawBookkeeping.failures; },
  get lastError() { return rawBookkeeping.lastError; },
  defer(job) { rawBookkeeping.defer(job); reportBookkeepingState(true); },
  drain() {
    try { return rawBookkeeping.drain(); }
    finally { reportBookkeepingState(rawBookkeeping.pending); }
  },
};
const engineOptions = { eligibilityBudget: snapshotBudget, dataset: selectedDataset, ...workerData.datasetOptions,
  variantByteLimit: boundedMemoryOption(process.env.RS3_ENGINE_VARIANT_BYTES ?? workerData.datasetOptions?.variantByteLimit, memoryBudget.engineBytes),
  skillGuideCatalogue: workerData.skillGuideCatalogue, ownedCatalogueSemantics: workerData.ownedCatalogueSemantics === true,
  deferBookkeeping: job => bookkeeping.defer(job), ...(coldSolverCache ? { coldSolverCache } : {}) };
const engine = createTaskEngine(definitions, engineOptions);
const howCache = createHowCache();
// Structured cloning removes the world's non-enumerable definitions/provider.
// Worker roll predictions use the same compiled baseline as task evaluation.
if (workerData.world) configureAutomaticTransport(workerData.world, { definitions, engine });
const ordinaryTaskIds = new Set(engine.catalogue.map(row => row.id));
// Register every reviewed identity without eagerly compiling an enabled engine.
// Saved completion is valid while task switches still default off.
const guideDefinitions = applySkillGuideTasks(definitions, { catalogue: workerData.skillGuideCatalogue });
const generatedTaskCatalogue = Object.entries(guideDefinitions.challenges).flatMap(([category, entries]) =>
  Object.entries(entries).flatMap(([rawLabel, record]) => {
    const id = taskId(category, rawLabel, record);
    return ordinaryTaskIds.has(id) ? [] : [{ id, label: plainLabel(rawLabel), category, rawLabel,
      kind: 'task', aliases: [legacyTaskId(category, rawLabel)] }];
  }));
let collectionPreparation, collectionEngine;
function getCollectionEngine() {
  if (!collectionEngine) {
    const prepared = decodePreparedCollection(collectionEntry ?? readPreparedCollectionFile(collectionFile, preparationKey), preparationKey);
    collectionEntry = undefined; collectionFile = undefined;
    collectionEngine = createCollectionEngine(definitions, { dataset: selectedDataset, prepared,
      onPrepared: !prepared && collectPreparedCollection
        ? value => { collectionPreparation = value; } : undefined });
  }
  return collectionEngine;
}
const registry = createRuleRegistry(workerData.extraRules ?? []);
const equipmentCatalogue = buildEquipmentCatalogue(definitions), equipmentNames = Object.keys(definitions.equipment ?? {});
const equipmentById = new Map(equipmentCatalogue.map((row, index) => [row.id, equipmentNames[index]]));
const houseStorageCatalogue = engine.catalogue.filter(row => row.kind === 'house-storage').map(({ slotId, ...identity }) => identity);
let derivedIds, sandboxCatalogue;
const getDerivedIds = () => derivedIds ??= new Set([...equipmentCatalogue, ...getCollectionEngine().catalogue, ...houseStorageCatalogue, ...generatedTaskCatalogue].map(row => row.id));
const getSandboxCatalogue = () => sandboxCatalogue ??= [...engine.catalogue, ...equipmentCatalogue, ...getCollectionEngine().catalogue, ...houseStorageCatalogue, ...generatedTaskCatalogue];
const readyCatalogueRows = () => [...engine.catalogue.filter(row => row.kind !== 'house-storage'), ...equipmentCatalogue];
// Compact play-v2 task lists: the same static catalogue the HTTP thread serves
// (built from the ready catalogue rows and NeverShow facts), indexed here so
// replies carry compact bytes encoded from the projected objects. It is built
// once per worker, in idle time after a play reply; until then replies carry
// play-v1 only and HTTP serves those. Every compact buffer is tagged with this
// catalogue digest, so HTTP never pairs it with a different catalogue.
let playV2Catalogue, playV2CatalogueQueued = false;
const PLAY_V2_ENVELOPE_BYTES = 256;
// Inline command replies wait at most 8 s from admission for their task list.
// The scheduler sends the earliest waiting reply's wall-clock deadline as
// playV2Deadline; compact work stops once less than PLAY_V2_RESERVE_MS remains
// before it, so a play-v1 list never waits behind it and HTTP serves play-v1.
// A request that has run PLAY_V2_LATE_MS in this worker also skips it: that
// covers waiters that joined after dispatch, whose deadline was never sent.
const envMs = (name, fallback) => { const n = Number(process.env[name]); return Number.isFinite(n) && n >= 0 ? n : fallback; };
const PLAY_V2_LATE_MS = envMs('RS3_PLAY_V2_LATE_MS', 6000), PLAY_V2_RESERVE_MS = 1000;
// How's wall-clock budget covers its eligibility capture as well as replay, so
// an exact-output comparison on a loaded runner can exhaust it. Tests that
// compare proofs widen it explicitly; production keeps the engine default.
const HOW_BUDGET_MS = envMs('RS3_HOW_BUDGET_MS', undefined);
const playV2Budget = (timingMs, started, deadline) => ({ timingMs, started, deadline: Number.isFinite(deadline) ? deadline : undefined });
const playV2Open = budget => performance.now() - budget.started <= PLAY_V2_LATE_MS
  && (budget.deadline === undefined || Date.now() + PLAY_V2_RESERVE_MS < budget.deadline);
// The compact catalogue is indexed once per worker: in an idle turn after
// ready or a play reply, or synchronously by the first encode that finds it
// missing, so no reply is retained play-v1-only because it won that race.
function playV2CatalogueIndex(timingMs) {
  if (playV2Catalogue === undefined && workerData.playV2 === true) {
    timed(timingMs, 'playV2CatalogueMs', () => {
      try {
        const datasetDigest = workerData.datasetDigest ?? selectedDataset.digest;
        const built = buildTaskCatalogue(readyCatalogueRows(), { datasetDigest,
          neverShow: task => !!definitions.challenges?.[task.category]?.[task.rawLabel]?.NeverShow });
        playV2Catalogue = { catalogueDigest: built.catalogueDigest, index: built.index };
        // A scheduler retains these exact bytes and serves them from HTTP, so
        // neither the HTTP thread nor a woken worker rebuilds the catalogue.
        if (workerData.publishTaskCatalogue === true) {
          const bytes = new SharedArrayBuffer(built.bytes.length); Buffer.from(bytes).set(built.bytes);
          parentPort.postMessage({ type: 'task-catalogue', datasetDigest, catalogueDigest: built.catalogueDigest, bytes });
        }
      } catch { playV2Catalogue = null; }
    });
  }
  return playV2Catalogue;
}
function queuePlayV2Catalogue() {
  if (playV2Catalogue !== undefined || playV2CatalogueQueued || workerData.playV2 !== true) return;
  playV2CatalogueQueued = true;
  setImmediate(() => playV2CatalogueIndex());
}
/** Digest-tagged compact twins for projected play-v1 values. `projections`
 * maps a play-v1 field (playJSON, duoJSON, duoSidebarJSON) to [value, bytes];
 * a value already encoded for another field shares its compact buffer. With
 * `gzip`, each kept twin also carries a prepared gzip prefix and trailer
 * metadata, so the parent's unlock cache never compresses it on its thread;
 * a twin whose prefix the deadline skips is dropped. */
function playV2Projections(projections, budget, { gzip = false } = {}) {
  const { timingMs } = budget;
  if (!playV2Open(budget) || !playV2CatalogueIndex(timingMs) || !playV2Open(budget)) return {};
  const out = {}, encoded = new Map();
  for (const [key, [value, plain]] of Object.entries(projections)) {
    if (!value || !(plain instanceof SharedArrayBuffer)) continue;
    if (!encoded.has(value) && !playV2Open(budget)) continue;
    if (!encoded.has(value)) encoded.set(value, timed(timingMs, 'playV2EncodeMs', () => {
      try {
        // A compact form is carried unless it outgrows its play-v1 twin by more
        // than its fixed envelope (format and catalogue digest): tiny lists stay
        // consistently compact, and a pathological encoding falls back.
        const bytes = encodePlayV2JSON(value, playV2Catalogue.index, plain.byteLength + PLAY_V2_ENVELOPE_BYTES);
        if (!bytes) return undefined;
        const shared = new SharedArrayBuffer(bytes.length); Buffer.from(shared).set(bytes);
        return shared;
      } catch { return undefined; }
    }));
    const shared = encoded.get(value);
    if (shared) out[PLAY_V2_FIELDS[key]] = shared;
  }
  if (gzip) {
    const prefixes = {}, metadata = {}, prepared = new Map();
    for (const [key, shared] of Object.entries(out)) {
      if (!prepared.has(shared)) prepared.set(shared, playV2Open(budget) ? timed(timingMs, 'playV2GzipMs', () => {
        try {
          const made = gzipJSONObjectPrefix(Buffer.from(shared));
          if (!made) return undefined;
          const buffer = new SharedArrayBuffer(made.prefix.length); Buffer.from(buffer).set(made.prefix);
          return { buffer, metadata: made.metadata };
        } catch { return undefined; }
      }) : undefined);
      const made = prepared.get(shared);
      if (made) { prefixes[key] = made.buffer; metadata[key] = { ...made.metadata }; } else delete out[key];
    }
    if (!Object.keys(out).length) return {};
    return { ...out, [PLAY_V2_DIGEST]: playV2Catalogue.catalogueDigest, gzipJSONPrefixes: prefixes, gzipJSONPrefixMetadata: metadata };
  }
  return Object.keys(out).length ? { ...out, [PLAY_V2_DIGEST]: playV2Catalogue.catalogueDigest } : {};
}
// A warm reply stored before this worker's catalogue was built (or under
// another catalogue) gains current compact twins here, off the HTTP thread.
function withPlayV2(value, budget, options) {
  const { timingMs } = budget;
  if (!value || !(value.playJSON instanceof SharedArrayBuffer) || value.cancelled || !playV2Open(budget)
    || !playV2CatalogueIndex(timingMs) || value[PLAY_V2_DIGEST] === playV2Catalogue.catalogueDigest
    || !playV2Open(budget)) return value;
  const parsed = new Map(), projections = {};
  for (const key of Object.keys(PLAY_V2_FIELDS)) {
    const plain = value[key];
    if (!(plain instanceof SharedArrayBuffer)) continue;
    if (!parsed.has(plain)) {
      if (!playV2Open(budget)) return value;
      parsed.set(plain, timed(timingMs, 'playV2ParseMs', () => {
        try { return JSON.parse(Buffer.from(plain).toString('utf8')); } catch { return undefined; }
      }));
    }
    projections[key] = [parsed.get(plain), plain];
  }
  const twins = playV2Projections(projections, budget, options);
  if (!Object.keys(twins).length) return value;
  const out = { ...value };
  for (const key of [...Object.values(PLAY_V2_FIELDS), PLAY_V2_DIGEST]) delete out[key];
  // Prepared prefixes of the replaced twins go with them; play-v1 ones stay.
  for (const field of ['gzipJSONPrefixes', 'gzipJSONPrefixMetadata']) if (out[field]) {
    const kept = Object.fromEntries(Object.entries(out[field]).filter(([key]) => !Object.values(PLAY_V2_FIELDS).includes(key)));
    if (Object.keys(kept).length) out[field] = kept; else delete out[field];
  }
  if (twins.gzipJSONPrefixes) {
    twins.gzipJSONPrefixes = { ...out.gzipJSONPrefixes, ...twins.gzipJSONPrefixes };
    twins.gzipJSONPrefixMetadata = { ...out.gzipJSONPrefixMetadata, ...twins.gzipJSONPrefixMetadata };
  }
  return { ...out, ...twins };
}
const sandboxTaskIndexes = new WeakMap();
const progressRequests = new WeakMap();
const coldSolverHitRequests = new WeakSet();
// Cached-mode variants whose pack lookup missed and were reported to the
// scheduler (cold-solver/pack-publication.mjs), mapped to the last report
// timestamp. A variant that loads its pack leaves the map immediately; one
// that stays missing (for example, published and evicted before this lane
// loaded it) may report again at most once per cooldown interval.
const rawMissingReportCooldownMs = process.env.RS3_COLD_SOLVER_REARM_COOLDOWN_MS?.trim();
const parsedMissingReportCooldownMs = rawMissingReportCooldownMs ? Number(rawMissingReportCooldownMs) : NaN;
const COLD_SOLVER_MISSING_REPORT_COOLDOWN_MS = Number.isSafeInteger(parsedMissingReportCooldownMs) && parsedMissingReportCooldownMs >= 0
  ? parsedMissingReportCooldownMs
  : COLD_SOLVER_REARM_COOLDOWN_MS;
const reportedMissingColdSolverPacks = new Map();
function reportMissingColdSolverPacks(id) {
  let missing;
  try { missing = engine.coldSolverMissingVariants?.() ?? []; } catch { return; }
  if (reportedMissingColdSolverPacks.size) {
    const resident = engine.coldSolverState?.().variants ?? {};
    for (const key of reportedMissingColdSolverPacks.keys()) if (resident[key]?.status === 'ready') reportedMissingColdSolverPacks.delete(key);
  }
  const now = performance.now();
  for (const key of missing) {
    const lastReportedAt = reportedMissingColdSolverPacks.get(key);
    if (lastReportedAt !== undefined && now - lastReportedAt < COLD_SOLVER_MISSING_REPORT_COOLDOWN_MS) continue;
    reportedMissingColdSolverPacks.set(key, now);
    parentPort.postMessage({ id, type: 'progress', coldSolverPack: 'missing', coldSolverVariant: key });
  }
}
const cancelledRequests = new WeakMap();
// Keep this head byte-identical: scripts/perf/unlock-calc.mjs patches it for heap sampling.
function timed(timingMs, stage, operation) {
  const started = performance.now();
  try { return PROFILE_ENABLED ? profile.span(stage, operation) : operation(); }
  finally {
    if (timingMs) timingMs[stage] = (timingMs[stage] ?? 0) + performance.now() - started;
    const progress = progressRequests.get(timingMs), time = performance.now();
    if (progress && time - progress.at >= 1000) {
      progress.at = time; parentPort.postMessage({ type: 'progress', id: progress.id });
    }
  }
}
function eligibilityOptions(state, memberId, pickerId = 'legacy-shared') {
  const member = state.members.find(owner => owner.id === memberId);
  const savedIds = [...new Set([...Object.keys(member?.taskStatus ?? {}), ...member?.completedTasks ?? []])];
  return { ownItemQueries: savedIds.filter(id => equipmentById.has(id)).map(id => equipmentById.get(id)), eligibilityScope: pickerId };
}
function evaluateCore(state, memberId, timingMs, cacheSizing = false, pickerId, playFastPath = false) {
  const collectionEngine = getCollectionEngine();
  const member = state.members.find(owner => owner.id === memberId), savedIds = [...new Set([...Object.keys(member?.taskStatus ?? {}), ...member?.completedTasks ?? []])];
  // A compact play reply may take the engine's play-only fast path (see
  // docs/cold-solver.md). Its result is never a baseline for other callers.
  const baseOptions = eligibilityOptions(state, memberId, pickerId);
  const cancelled = timingMs ? cancelledRequests.get(timingMs) : undefined;
  const options = { ...baseOptions, ...(playFastPath ? { playFastPath: true } : {}), ...(cancelled ? { cancelled } : {}) };
  const evaluate = () => engine.evaluate(state, memberId, options);
  const result = timed(timingMs, 'engineMs', () => cacheSizing ? snapshotBudget.measureResult(evaluate) : evaluate());
  // Count only a fresh solver acceptance; an eligibility-cache replay did not run it.
  if (timingMs && result.metrics?.coldSolver && result.metrics?.eligibilityCacheHit !== true) coldSolverHitRequests.add(timingMs);
  if (cacheSizing) trackSnapshotCore(result);
  const collection = timed(timingMs, 'collectionMs', () => collectionEngine.evaluate(state, memberId, result, { obligationQueries: savedIds }));
  result.tasks.push(...collection.tasks);
  result.collectionPlanning = { completionGroups: collection.completionGroups, obligationIds: collection.obligationIds, diagnostics: collection.diagnostics, coverage: collection.coverage };
  result.diagnostics.push(...collection.diagnostics);
  if (workerData.ownedCatalogueSemantics && hasResidentIdentities(state)) result.tasks = applyOwnedCatalogueRows(result.tasks, state);
  return result;
}
const viewContexts = new WeakMap();
function compactViewIdentityRegistry(state) {
  const registry = state.identityRegistry;
  const entries = {}, aliases = {}, savedAliases = registry.savedAliases ? {} : undefined;
  const ids = new Set();
  for (const member of state.members ?? []) {
    for (const id of member.completedTasks ?? []) if (typeof id === 'string') ids.add(id);
    for (const id of Object.keys(member.taskStatus ?? {})) ids.add(id);
    for (const groups of Object.values(member.taskAlternatives ?? {})) {
      for (const id of Object.values(groups ?? {})) if (typeof id === 'string') ids.add(id);
    }
  }
  const addEntry = id => {
    if (typeof id !== 'string' || Object.hasOwn(entries, id)) return;
    const entry = identityValue(registry.entries, id);
    if (entry !== undefined) entries[id] = entry;
  };
  for (const id of ids) {
    const saved = identityValue(registry.aliases, id);
    if (saved !== undefined) aliases[id] = saved;
    const savedAlt = savedAliases ? identityValue(registry.savedAliases, id) : undefined;
    if (savedAlt !== undefined) savedAliases[id] = savedAlt;
    addEntry(id);
    if (typeof saved === 'string') addEntry(saved);
    else if (Array.isArray(saved)) for (const target of saved) addEntry(target);
    if (typeof savedAlt === 'string') addEntry(savedAlt);
    else if (Array.isArray(savedAlt)) for (const target of savedAlt) addEntry(target);
    for (const candidate of resolveIdentity(id, registry).candidates) addEntry(candidate);
  }
  return { schemaVersion: registry.schemaVersion ?? 1, entries, aliases, ...(savedAliases ? { savedAliases } : {}) };
}
// Deferred views (Current BiS and Activity Info) never read the full 24k-row
// state.tasks catalogue or unreferenced identity aliases. Retain only the slice
// they consume so full-data snapshots stay within the hot-graph heap budget.
function viewContextState(state) {
  return {
    rules: state.rules,
    taskRules: state.taskRules,
    members: state.members,
    ...(state.legacy !== undefined ? { legacy: state.legacy } : {}),
    ...(state.identityRegistry ? { identityRegistry: compactViewIdentityRegistry(state) } : {}),
  };
}
function computeCurrentBiS(result, timingMs) {
  const context = viewContexts.get(result);
  if (!context) return result.currentBiS;
  const { equipment, state, memberId } = context;
  const personalResult = { ...result, equipment: result.equipment.filter(row => row.obligation !== false) };
  return timingMs
    ? timed(timingMs, 'currentBiSMs', () => buildCurrentBiS(result, equipment, state, memberId, definitions, personalResult))
    : buildCurrentBiS(result, equipment, state, memberId, definitions, personalResult);
}
function appendCurrentBiS(result, timingMs) {
  const context = viewContexts.get(result);
  if (!context || result.currentBiS) return result;
  result.currentBiS = computeCurrentBiS(result, timingMs);
  if (result.activityInfo) viewContexts.delete(result);
  return result;
}
function appendActivityInfo(result, timingMs) {
  const context = viewContexts.get(result);
  if (!context || result.activityInfo) return result;
  const { state, memberId } = context;
  result.activityInfo = timed(timingMs, 'activityMs', () => buildActivityInfo(result, state, memberId, definitions));
  if (result.currentBiS) viewContexts.delete(result);
  return result;
}
function appendViews(result, timingMs) {
  appendCurrentBiS(result, timingMs);
  appendActivityInfo(result, timingMs);
  return result;
}
function evaluateFull(state, memberId, { includeViews = true, timingMs, cacheSizing = false, pickerId, playFastPath = false } = {}) {
  const result = evaluateCore(state, memberId, timingMs, cacheSizing, pickerId, playFastPath);
  const compactEquipment = Boolean(result.metrics?.playOnly && !includeViews);
  const equipment = timed(timingMs, 'equipmentMs', () => evaluateEquipment(result, state, memberId, definitions, compactEquipment ? { compact: true } : undefined));
  const member = state.members.find(owner => owner.id === memberId);
  const legacyRules = hasGameplayMigration(state, member) ? {} : Object.fromEntries(Object.entries(state.legacy?.maps?.[member.sourceMapId]?.rules ?? {}).map(([key, value]) => [decodeLegacyText(key), value]));
  const equipmentRules = { ...legacyRules, ...state.taskRules, ...member.taskRules };
  let dutyEquipment = equipment;
  if ([false, 'false', 0].includes(equipmentRules['Show Best in Slot Tasks'])) {
    // The global display switch hides goals; it does not waive their grind.
    // Only reveal it for duty selection, retaining BIS and all actual gates.
    const dutyState = { ...state, members: state.members.map(owner => owner.id === memberId
      ? { ...owner, taskRules: { ...owner.taskRules, 'Show Best in Slot Tasks': true } } : owner) };
    dutyEquipment = timed(timingMs, 'equipmentMs', () => evaluateEquipment(result, dutyState, memberId, definitions, compactEquipment ? { compact: true } : undefined));
  }
  const displayTasks = workerData.ownedCatalogueSemantics && hasResidentIdentities(state) ? applyOwnedCatalogueRows([...result.tasks, ...equipment.tasks], state) : [...result.tasks, ...equipment.tasks];
  result.presentation = timed(timingMs, 'presentationMs', () => selectCollectionGoals(selectPresentedTasks({ ...result, tasks: displayTasks }, state, memberId, definitions), state, memberId, { adopt: true }));
  result.presentation.alternatives = { ...result.presentation.alternatives, ...equipment.alternatives };
  const visibleEquipmentIds = new Set(equipment.catalogue.map(task => task.id));
  const hiddenDuties = dutyEquipment.catalogue.filter(task => !visibleEquipmentIds.has(task.id)).map(task => ({ ...task,
    hidden: true, hiddenReasons: [...(task.hiddenReasons ?? []), 'Hidden by the Show Best in Slot Tasks display setting.'] }));
  // First position, last row per ID, as a Map built from the joined lists.
  const merged = new Map();
  for (const rows of [result.tasks, equipment.catalogue, hiddenDuties]) for (const task of rows) merged.set(task.id, task);
  result.tasks = [...merged.values()];
  // Saved checks/backlogs remain facts, but a missing known derived row
  // must not be resurrected by the browser's unresolved-import fallback.
  const savedIds = new Set([...Object.keys(member.taskStatus ?? {}), ...member.completedTasks ?? []]);
  if (savedIds.size) {
    const ownSaved = new Set(result.collectionPlanning.obligationIds), ownItems = new Set(result.ownItemOrigins);
    const derived = getDerivedIds();
    for (const task of state.tasks) {
      if (!savedIds.has(task.id) || !derived.has(task.id) || merged.has(task.id)) continue;
      const own = ownSaved.has(task.id) || ownItems.has(equipmentById.get(task.id));
      const detail = own ? 'The defining source is on this member’s own map; current requirements, rules or backlog prevent an active goal.' : 'No defining source on this member’s own reachable map.';
      result.tasks.push({ ...task, obligation: own, hidden: !own, hiddenReasons: own ? [] : ['Outside your own reachable map.'], status: 'blocked', explanation: detail, blockers: [{ kind: 'access', detail }], sources: [] });
    }
  }
  result.equipmentPlanning = { obligationIds: dutyEquipment.tasks.map(task => task.id), loadouts: equipment.loadouts, recommendations: equipment.recommendations, specialist: equipment.specialist, diagnostics: equipment.diagnostics, coverage: equipment.coverage };
  if (workerData.ownedCatalogueSemantics && hasResidentIdentities(state)) {
    result.tasks = applyOwnedCatalogueRows(result.tasks, state);
    const retired = new Set(state.provenance?.ownedCatalogue?.retiredIds ?? []);
    result.equipmentPlanning.obligationIds = result.equipmentPlanning.obligationIds.filter(id => !retired.has(id));
    result.collectionPlanning.obligationIds = result.collectionPlanning.obligationIds.filter(id => !retired.has(id));
  }
  if (!result.metrics.playOnly || includeViews) viewContexts.set(result, { equipment, state: viewContextState(state), memberId });
  if (includeViews === 'bis') appendCurrentBiS(result, timingMs);
  else if (includeViews) appendViews(result, timingMs);
  let availableCount = 0;
  for (const task of result.tasks) if (task.status === 'available' && task.obligation !== false) availableCount++;
  result.metrics.availableCount = availableCount;
  return result;
}

// One byte ledger spans both snapshot caches and all eligibility variants.
// A picker owns at most half; all shared eligibility proofs own at most a third.
// Remaining pressure evicts globally by recency. State transfer is independent.
function snapshotContext(result) {
  let context = viewContexts.get(result);
  if (hasResidentIdentities(context?.state)) {
    const state = context.state;
    // Deferred views must retain explicit, charged state too. Do not keep a
    // second memoized projection outside the snapshot's lifetime and budget.
    context = { ...context, state: { ...state, identityRegistry: { ...state.identityRegistry,
      entries: Object.fromEntries(identityEntries(state.identityRegistry.entries)),
      aliases: Object.fromEntries(identityEntries(state.identityRegistry.aliases)) } } };
    viewContexts.set(result, context);
  }
  return context;
}
const snapshotOptions = { hotSet: createSnapshotHotSet({ entryLimit: Number(process.env.RS3_CALCULATOR_HOT_SNAPSHOTS ?? 1) }),
  context: snapshotContext, locations: result => mapLocationResults.get(result),
  restoreContext: (result, value) => viewContexts.set(result, value),
  restoreLocations: (result, value) => mapLocationResults.set(result, value) };
const completeCache = createSerializedSnapshotCache(snapshotBudget, snapshotOptions);
const snapshots = completeCache.entries;
const evictedStateInputs = new Set();
const evictedOwnedBases = new Set();
const staticStates = createStaticStateResolver();
const stateSnapshots = createStateSnapshotCache({ maxEntries: STATE_SNAPSHOT_LIMIT,
  maxBytes: boundedMemoryOption(process.env.RS3_STATE_SNAPSHOT_BYTES, inputByteCeiling),
  onEvict: key => evictedStateInputs.add(key),
  isImmutableChild: value => staticStates.has(value) });
// Optional in-process observer, never sent through the calculator wire.
if (globalThis[Symbol.for('rs3.acceptance.probe')]) globalThis[Symbol.for('rs3.acceptance.probe')].ownerLedgers = () => {
  // Report settled residency: queued admissions are charged before reading.
  bookkeeping.drain();
  if (bookkeeping.failures) throw new Error('Deferred cache admission failed.', { cause: bookkeeping.lastError });
  if (stateSnapshots.size > STATE_SNAPSHOT_LIMIT) throw new Error('State snapshot entry cap exceeded.');
  return [
    { ...snapshotOptions.hotSet.retentionLedger(), id: 'hot-graph', scope: 'shared', includedInOtherCap: true, chargedBy: 'worker-cache', workload: { newEntriesPerCycle: 1 } },
    { ...snapshotBudget.retentionLedger(), id: 'worker-cache', scope: 'shared', workload: { newEntriesPerCycle: 1 } },
    { ...engine.retentionLedger(), id: 'engine', scope: 'shared', workload: { newEntriesPerCycle: 1, workingSetEntries: 8 } },
    { ...stateSnapshots.retentionLedger(), id: 'state-inputs', scope: 'shared', includedInOtherCap: true, chargedBy: 'state-input-budget', workload: { newEntriesPerCycle: 1 } },
    { ...receiveOwnedState.retentionLedger(), id: 'installed-bases', scope: 'shared', includedInOtherCap: true, chargedBy: 'state-input-budget', workload: { newEntriesPerCycle: 1 } },
    { ...stateInputRetentionLedger([stateSnapshots, receiveOwnedState]), id: 'state-input-budget', scope: 'shared', workload: { newEntriesPerCycle: 1 } },
  ];
};
const latestRevisions = new Map();
const pickerRevision = pickerId => latestRevisions.get(pickerId) ?? -1;
const pickerSnapshotKey = (pickerId, input) => JSON.stringify([pickerId, input]);
// The scheduler supplies the conservative task input fingerprint, which already
// excludes the revision: a display-only save keeps its baseline. Callers without
// one key the revision, and rules still separate states at an unchanged revision.
const calculationKey = (state, memberId, input) => [typeof input === 'string' ? null : state.revision, memberId, input ?? null, state.rules, state.taskRules,
  state.members.map(owner => [owner.id, owner.taskRules, state.legacy?.maps?.[owner.sourceMapId]?.rules])];
function snapshotFor(state, memberId, timingMs, input, includeViews = true, pickerId = 'legacy-shared', httpEvaluation = false, playFastPath = false, onBeforeAdmit) {
  const key = JSON.stringify(calculationKey(state, memberId, input));
  let snapshot = snapshots.get(key), hit = !!snapshot;
  // A play-only snapshot marker only records that this key was evaluated so
  // why-task upgrades it in place instead of reporting unavailable. Every
  // snapshotFor caller evaluates fresh (HTTP and warm caches own play bytes).
  if (snapshot?.playOnly) { snapshot = undefined; hit = false; }
  if (!snapshot) {
    const baseline = evaluateFull(state, memberId, { includeViews, timingMs, pickerId, playFastPath });
    snapshot = { baseline, includeViews: includeViews === true, estimates: new Map() };
    if (baseline.metrics.playOnly) snapshot.playOnly = true;
  }
  else if (includeViews === 'bis' && !snapshot.baseline.currentBiS) {
    appendCurrentBiS(snapshot.baseline, timingMs);
  }
  else if (includeViews === true && !snapshot.includeViews) {
    // Advisory lanes need the complete obligations, but not the separate BiS
    // and activity panels. A later full caller must receive both views.
    appendViews(snapshot.baseline, timingMs);
    snapshot.includeViews = true;
  }
  // Input-equivalent saves can reuse the baseline, but resident planning also
  // requires a snapshot used at this exact captured revision.
  snapshot.revision = state.revision;
  // An HTTP evaluation always needs these locations. Build them before the
  // first admission so a cold graph is not walked and encoded twice.
  if (httpEvaluation && !snapshot.playOnly) mapLocationsFor(snapshot.baseline);
  // A play-only baseline cannot serve full-baseline callers, and HTTP/warm
  // caches already retain its compact play bytes. Admit only a tiny marker so
  // why-task still upgrades this revision without walking or serializing a
  // multi-megabyte play-only graph on every roll.
  const admitted = snapshot.playOnly ? { playOnly: true, revision: snapshot.revision } : snapshot;
  // An HTTP evaluation ends with this snapshot, so its admission (heap walk or
  // serialize+encode) follows the reply. Until then the graph is the request's
  // uncharged working set, exactly as before set(); the next cache reader
  // drains it first, so it is never recomputed. Other kinds keep extending
  // and refreshing an admitted record, so they admit inline.
  if (httpEvaluation) bookkeeping.defer(() => { onBeforeAdmit?.(snapshot); completeCache.set(key, admitted, state, pickerId); });
  else completeCache.set(key, admitted, state, pickerId);
  return { snapshot, hit };
}
const taskReuseFingerprint = createTaskReuseFingerprint({ ownedCatalogueSemantics: workerData.ownedCatalogueSemantics === true });
const rollPoolTaskFingerprint = createRollPoolTaskFingerprint({ ownedCatalogueSemantics: workerData.ownedCatalogueSemantics === true });
// Rebuild native roll topology here; explicit worlds retain their supplied indexes.
const rollWorld = workerData.world?.neighbors ? workerData.world : buildWorld(definitions, engineOptions);
configureAutomaticTransport(rollWorld, { definitions, engine });
const rollPools = createRollPoolCache(rollWorld, registry, { inputKey: rollPoolTaskFingerprint });
function rollPoolFor(state, memberId, draft) {
  if (draft !== undefined) {
    let taskIndex = sandboxTaskIndexes.get(state);
    if (!taskIndex) { taskIndex = sandboxTaskCatalogue(state, getSandboxCatalogue()); sandboxTaskIndexes.set(state, taskIndex); }
    const normalized = normalizeSandboxRequest({ memberId, baseRevision: state.revision, ...draft },
      { state, world: rollWorld, catalogue: getSandboxCatalogue(), taskIndex });
    state = applySandboxChanges(state, memberId, normalized.changes, getSandboxCatalogue(), taskIndex);
  }
  const cached = rollPools.get(state, memberId);
  if (cached) return cached;
  const transportMemo = {};
  return rollPools.set(state, memberId, {
    pool: evaluateRollPool(rollWorld, state, memberId, registry, transportMemo),
    partnerConnections: partnerConnections(rollWorld, state, memberId, registry, transportMemo),
  });
}
// Only clients displaying the personal sidebar need the extra task projections.
// Keep the original direct-worker format and avoid building them for estimates.
const activeTaskPreviews = workerData.activeTaskPreviews === true;
function predictionFor(state, memberId, chunkId, snapshot, timingMs, source = state, pickerId, trustedState = false, includeActiveTasks = false) {
  let evaluations = 0;
  const planningEngine = { ...engine, evaluate: (input, member) => evaluations++ === 0 ? snapshot.baseline : evaluateFull(input, member, { includeViews: false, timingMs, pickerId }) };
  return timed(timingMs, 'predictionMs', () => {
    const options = { world: rollWorld, engine: planningEngine, registry, includeActiveTasks };
    if (trustedState) return predictChunkFromValidatedState(state, memberId, chunkId, options);
    // A cached sandbox draft keeps its prediction but not its state; the caller's state carries the revision.
    if (!snapshot.predictionState || snapshot.predictionRevision !== source.revision) {
      snapshot.predictionState = prepareChunkPredictionState(state, registry);
      snapshot.predictionRevision = source.revision;
      completeCache.refresh(snapshot); sandboxCache.refresh(snapshot);
    }
    return predictChunkFromPreparedState(snapshot.predictionState, memberId, chunkId, options);
  });
}
const noPlanningCheckpoint = () => {};
function* chunkPlanningRows(rows, checkpoint = noPlanningCheckpoint) {
  for (const { task, evidence } of rows) {
    checkpoint();
    const row = { task: { ...projectPlayTask(task, { retainHiddenDisplay: true }),
      ...(task.record?.ClueTier !== undefined ? { record: { ClueTier: task.record.ClueTier } } : {}) }, evidence,
      ...(activeTaskPreviews && task.record?.Chunks?.length ? { hasChunkRequirement: true } : {}) };
    checkpoint();
    yield row;
  }
}
function chunkPlanningResult(snapshot, lookup, chunkId, rows) {
  return { format: 'chunk-planning-v1', chunkId, rows, clueLocations: lookup.clueLocations, access: snapshot.baseline.access };
}
// One chunk's rows come straight from the full baseline. The complete
// full-world location index is never built, retained or charged here.
// Worker definitions, world and compiled task records never change for this
// isolate's lifetime, so the lookup may reuse its static maps across calls.
const PLANNING_LOOKUP = Object.freeze({ immutable: true });
function chunkPlanningFor(snapshot, chunkId) {
  const lookup = chunkPlanningLookup(definitions, snapshot.baseline, workerData.world, chunkId, PLANNING_LOOKUP);
  return chunkPlanningResult(snapshot, lookup, chunkId, [...chunkPlanningRows(lookup.rows)]);
}
async function residentChunkPlanningFor(state, memberId, chunkId, input, abandoned, pickerId) {
  if (abandoned() || state.revision < pickerRevision(pickerId)) return;
  // Only an already-decoded baseline is resident. A cold (wire-only) entry
  // would need a synchronous decode before any cancellation check, so it is a
  // miss, as is a play-only baseline or another revision: the ordinary lane
  // owns decoding, promotion and upgrades.
  const key = JSON.stringify(calculationKey(state, memberId, input)), snapshot = completeCache.getHot(key);
  if (!snapshot || snapshot.playOnly || snapshot.revision !== state.revision) return;
  const isCurrent = () => !abandoned() && state.revision >= pickerRevision(pickerId) && completeCache.isCurrent(key, snapshot);
  const checkpoint = () => {
    if (abandoned() || state.revision < pickerRevision(pickerId)) throw new Error('Resident planning cancelled.');
  };
  try {
    // The lookup retains nothing, so cancellation needs no rollback. Yield in
    // short slices so a queued interactive request can preempt this read.
    const steps = chunkPlanningLookupSteps(definitions, snapshot.baseline, workerData.world, chunkId, isCurrent, PLANNING_LOOKUP);
    let started = performance.now(), next;
    for (;;) {
      next = steps.next(); if (next.done) break;
      if (performance.now() - started >= 8) { await yieldToRequests(); checkpoint(); started = performance.now(); }
    }
    const lookup = next.value, rows = [];
    await yieldToRequests(); checkpoint();
    if (!isCurrent()) return;
    started = performance.now();
    for (const row of chunkPlanningRows(lookup.rows, checkpoint)) {
      rows.push(row);
      if (performance.now() - started >= 8) { await yieldToRequests(); checkpoint(); started = performance.now(); }
    }
    checkpoint();
    if (!isCurrent()) return;
    return chunkPlanningResult(snapshot, lookup, chunkId, rows);
  } catch (error) {
    if (abandoned() || !isCurrent()) return;
    throw error;
  }
}
const sandboxCache = createSerializedSnapshotCache(snapshotBudget, snapshotOptions);
const sandboxSnapshots = sandboxCache.entries;
function sandboxFor(state, memberId, draft, timingMs, input, pickerId = 'legacy-shared') {
  let taskIndex = sandboxTaskIndexes.get(state);
  if (!taskIndex) { taskIndex = sandboxTaskCatalogue(state, getSandboxCatalogue()); sandboxTaskIndexes.set(state, taskIndex); }
  const normalized = timed(timingMs, 'sandboxInputMs', () => normalizeSandboxRequest(
    { memberId, baseRevision: state.revision, ...draft }, { state, world: workerData.world, catalogue: getSandboxCatalogue(), taskIndex }));
  // A cached draft already owns its projection and delta. Do not rebuild a
  // current-state baseline merely to answer a hypothetical cache hit.
  const empty = !normalized.changes.unlockChunks.length && !normalized.changes.lockChunks.length
    && !normalized.changes.doneTasks.length && !normalized.changes.taskRules && !normalized.changes.members;
  const key = JSON.stringify([...calculationKey(state, memberId, input), normalized.changes]);
  let draftSnapshot = empty ? undefined : sandboxSnapshots.get(key);
  let snapshot, hit;
  if (empty || !draftSnapshot?.playResult || !draftSnapshot?.sandboxDelta) {
    ({ snapshot, hit } = snapshotFor(state, memberId, timingMs, input, false, pickerId));
    if (empty) draftSnapshot = snapshot;
  } else {
    snapshot = snapshots.get(JSON.stringify(calculationKey(state, memberId, input)));
    hit = Boolean(snapshot && !snapshot.playOnly);
  }
  const priorDraft = draftSnapshot, hypotheticalHit = !!draftSnapshot;
  const detailed = normalized.previewChunkId !== undefined || normalized.planningChunkId !== undefined;
  if (!draftSnapshot || detailed && !draftSnapshot.baseline) {
    const hypothetical = applySandboxChanges(state, memberId, normalized.changes, getSandboxCatalogue(), taskIndex);
    draftSnapshot = { ...draftSnapshot, whyIndex: undefined, state: hypothetical, baseline: evaluateFull(hypothetical, memberId, { includeViews: false, timingMs, cacheSizing: snapshotBudget.pickerOwners <= 1, pickerId }) };
  }
  // Build all optional fields off-ledger. A rejected candidate must leave the
  // prior draft and baseline intact, including when a cached draft grows.
  if (!empty) {
    draftSnapshot = { ...draftSnapshot };
    sandboxCache.stage(key, draftSnapshot, undefined, pickerId);
  }
  const hypothetical = empty ? state : draftSnapshot.state ?? (normalized.previewChunkId !== undefined && (!draftSnapshot.predictionState || draftSnapshot.predictionRevision !== state.revision)
    ? applySandboxChanges(state, memberId, normalized.changes, getSandboxCatalogue(), taskIndex) : undefined);
  const result = draftSnapshot.baseline;
  // Cached projections outlive display-only revisions; stamp the caller's.
  const output = { format: SANDBOX_FORMAT, memberId, stateRevision: state.revision, changes: normalized.changes,
    result: { ...draftSnapshot.playResult ??= timed(timingMs, 'sandboxProjectionMs', () => ({ ...mapPlayResult(result), memberId })), stateRevision: state.revision }, possibleCount: (result ?? draftSnapshot.playResult).metrics.availableCount,
    delta: draftSnapshot.sandboxDelta ??= timed(timingMs, 'sandboxDeltaMs', () => sandboxDelta(snapshot.baseline, result,
      { beforeState: state, afterState: hypothetical, memberId, registry })), cache: { baselineHit: hit, hypotheticalHit } };
  if (normalized.previewChunkId !== undefined) output.prediction = compactSandboxPrediction(
    predictionFor(hypothetical, memberId, normalized.previewChunkId, draftSnapshot, timingMs, state));
  if (normalized.planningChunkId !== undefined) output.planning = chunkPlanningFor(draftSnapshot, normalized.planningChunkId);
  if (!empty) {
    // Sandbox projections never request the deferred full-view panels. Their
    // source state can be rebuilt cheaply; prediction owns its charged clone.
    viewContexts.delete(draftSnapshot.baseline); draftSnapshot.state = undefined;
    // Shared workers keep ordinary drafts small so each picker has room for
    // its own prediction cache. A detailed draft still uses final preflight.
    // A draft that has served planning keeps its baseline for the next
    // planning request (planning retains no index of its own to mark it).
    if (normalized.planningChunkId !== undefined) draftSnapshot.usedPlanning = true;
    if (snapshotBudget.pickerOwners > 1 && !detailed && !draftSnapshot.predictionState && !draftSnapshot.usedPlanning) {
      draftSnapshot.baseline = undefined; draftSnapshot.whyIndex = undefined;
    }
    if (snapshot && !sandboxCache.fits(draftSnapshot, [snapshot])) {
      const cost = sandboxCache.measure(draftSnapshot), base = completeCache.measure(snapshot);
      const planning = completeCache.planningCharge(snapshot);
      // Trim only the optional current-state index, and only after proving the
      // final draft plus the preserved baseline fits the unchanged owner cap.
      if (planning && cost !== undefined && cost + base - planning <= snapshotBudget.ownerByteLimit) {
        snapshot.planningIndex = undefined; completeCache.refresh(snapshot);
      }
    }
    // A fitting detailed entry may replace the baseline; later draft hits do
    // not need it. Rejected candidates leave all existing entries untouched.
    const preserve = snapshot && (!detailed || sandboxCache.fits(draftSnapshot, [snapshot])) ? [snapshot] : [];
    if (!sandboxCache.set(key, draftSnapshot, undefined, pickerId, { preserve }) && !priorDraft) {
      const projection = { playResult: draftSnapshot.playResult, sandboxDelta: draftSnapshot.sandboxDelta };
      sandboxCache.set(key, projection, undefined, pickerId, { preserve: snapshot ? [snapshot] : [] });
    }
  } else completeCache.refresh(draftSnapshot);
  return output;
}
const yieldToRequests = () => new Promise(resolve => setImmediate(resolve));
async function deathEstimates(state, memberId, chunkIds, timingMs, request, input, pickerId = 'legacy-shared') {
  const { snapshot, hit } = snapshotFor(state, memberId, timingMs, input, false, pickerId);
  // A disconnect received during cold baseline work can stop before we pay
  // for the first candidate. Each later synchronous candidate is also bounded
  // by the scheduler's independent death-lane watchdog.
  await yieldToRequests();
  const estimates = [];
  let estimateHits = 0, estimatedCount = 0;
  // Death settings are member preferences, which task inputs exclude.
  const settings = JSON.stringify(resolveDeathSettings(state.members.find(owner => owner.id === memberId)));
  for (const chunkId of chunkIds) {
    if (request.cancelled || state.revision < request.latestRevision) break;
    const key = JSON.stringify([settings, chunkId]);
    if (snapshot.estimates.has(key)) estimateHits++;
    else {
      const prediction = predictionFor(state, memberId, chunkId, snapshot, timingMs);
      snapshot.estimates.set(key, timed(timingMs, 'deathMs', () => estimateChunk(state, memberId, chunkId, { prediction, baseline: snapshot.baseline })));
      estimatedCount++;
      completeCache.refresh(snapshot, true);
    }
    const estimate = snapshot.estimates.get(key);
    snapshot.estimates.delete(key); snapshot.estimates.set(key, estimate);
    while (snapshot.estimates.size > 256) snapshot.estimates.delete(snapshot.estimates.keys().next().value);
    estimates.push({ ...estimate, stateRevision: state.revision });
    // A large candidate pool must not delay a newer task/info request until the
    // entire batch finishes. New revisions cancel the remaining old candidates.
    await yieldToRequests();
  }
  completeCache.refresh(snapshot);
  return { memberId, stateRevision: state.revision, estimates,
    cancelled: request.cancelled || state.revision < request.latestRevision || estimates.length !== chunkIds.length,
    cache: { baselineHit: hit, estimateHits, estimatedCount, baselineEvaluations: hit ? 0 : 1, predictionEvaluations: estimatedCount } };
}

const requests = new Map();
const serializedStateSizes = new WeakMap();
function sharedJSON(value) {
  const bytes = Buffer.from(JSON.stringify(value));
  const shared = new SharedArrayBuffer(bytes.length);
  Buffer.from(shared).set(bytes);
  return shared;
}
// Wrapped by reassignment so the declaration above stays byte-identical for scripts/perf/unlock-calc.mjs.
if (PROFILE_ENABLED) { const raw = sharedJSON; sharedJSON = value => profile.span('worker.resultSerialization', () => raw(value)); }
const receiveOwnedState = createOwnedCalculatorReceiver(selectedDataset.digest, {
  maxEntries: memoryBudget.enforced ? 2 : null,
  maxBytes: boundedMemoryOption(process.env.RS3_STATE_SNAPSHOT_BYTES, inputByteCeiling),
  onEvict: key => evictedOwnedBases.add(key) });
// Resident inputs of one picker that may hold this revision's static fields.
function pickerStates(pickerId) {
  const prefix = `${JSON.stringify([pickerId]).slice(0, -1)},`;
  return stateSnapshots.entries().filter(([key]) => key.startsWith(prefix)).map(([, state]) => state);
}
function serializedState({ stateJSON, stateJSONBytes, stateRevision, stateMemberIds, snapshotKey, input, pickerId, stateSnapshotInput, stateStatic }) {
  if (typeof input !== 'string' || !Number.isSafeInteger(stateRevision) || stateRevision < 0
    || typeof snapshotKey !== 'string' || snapshotKey !== JSON.stringify([stateRevision, input])
    || !Number.isSafeInteger(stateJSONBytes) || stateJSONBytes < 1
    || !Array.isArray(stateMemberIds) || stateMemberIds.length < 1 || !stateMemberIds.every(id => typeof id === 'string' && id.length > 0)
    || new Set(stateMemberIds).size !== stateMemberIds.length
    || stateSnapshotInput !== undefined && (typeof stateSnapshotInput !== 'string' || !stateSnapshotInput || stateJSON !== undefined)
    || stateStatic !== undefined && stateJSON === undefined) throw new TypeError('Worker serialized state metadata is invalid.');
  let state, rebound = false;
  if (stateJSON !== undefined) {
    if (!(stateJSON instanceof SharedArrayBuffer) || stateJSON.byteLength !== stateJSONBytes) throw new TypeError('Worker serialized state bytes are invalid.');
    // Unchanged static fields resolve to this picker's resident values; any
    // miss or mismatch parses the complete bytes that always travel with them.
    const transfer = stateStatic === undefined ? undefined : staticStates.validate(stateStatic, stateJSONBytes);
    if (transfer) state = staticStates.resolve(transfer, pickerStates(pickerId));
    if (!state) {
      try { state = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(stateJSON)); }
      catch { throw new TypeError('Worker state JSON is invalid.'); }
      if (transfer && state && typeof state === 'object') staticStates.remember(state, transfer);
    }
  } else if (stateSnapshotInput !== undefined) {
    // Exact-revision alias (e.g. roll-pool reusing the stateJSON just parsed
    // for evaluate at the same revision): never rebind across revisions.
    const candidate = stateSnapshots.get(pickerSnapshotKey(pickerId, stateSnapshotInput));
    if (candidate && candidate.revision === stateRevision) state = candidate;
  } else {
    // A display-only save changes the bytes but not the task input, so only an
    // unchanged revision can still prove the referenced bytes are identical.
    state = stateSnapshots.get(pickerSnapshotKey(pickerId, input));
    if (state && state.revision !== stateRevision) { state = { ...state, revision: stateRevision }; rebound = true; }
  }
  if (!state) throw new RangeError('Worker state snapshot is missing; resend its full state.');
  if (state.schemaVersion !== 1 || state.revision !== stateRevision || !Array.isArray(state.tasks) || !Array.isArray(state.history)
    || !Array.isArray(state.members) || state.members.length !== stateMemberIds.length
    || state.members.some((member, index) => !member || member.id !== stateMemberIds[index])) throw new TypeError('Worker serialized state does not match its metadata.');
  if (stateJSON === undefined && !rebound && serializedStateSizes.get(state) !== stateJSONBytes) throw new TypeError('Worker serialized state bytes are invalid.');
  serializedStateSizes.set(state, stateJSONBytes);
  return state;
}
let flushingBookkeeping = false;
// Bounded retry set for deferred warm writes skipped by transient write-lock
// contention on the background timer; retried on explicit flush-bookkeeping
// and pruned immediately when a newer revision supersedes the picker.
const pendingWarmRetries = new Map();
function pruneWarmRetries(pickerId) {
  const latest = pickerRevision(pickerId);
  for (const [key, entry] of pendingWarmRetries) if (entry.pickerId === pickerId && entry.targetRevision < latest) pendingWarmRetries.delete(key);
}
function rememberWarmRetry(key, entry) {
  pendingWarmRetries.delete(key);
  pendingWarmRetries.set(key, entry);
  while (pendingWarmRetries.size > 4) pendingWarmRetries.delete(pendingWarmRetries.keys().next().value);
}
const handleMessage = async ({ id, pickerId = 'legacy-shared', type = 'evaluate', state, memberId, chunkId, draft, chunkIds = [], revision, input, snapshotKey, resultTransport, resultView = 'full', cancellation, predictionProgress = false, previewProgress = false,
  stateTransport, stateJSON, stateJSONBytes, stateRevision, stateMemberIds, duoProjection = false, duoSidebarProjection = false, stateSnapshotInput, reportProgress = false, residentOnly = false, seedEligibility = false, proof, ownedDocument, ownedBase, playV2Deadline, stateStatic, coldSolverVariant }) => {
  if (reportProgress) reportBookkeeping = true;
  if (type === 'eligibility-seed') {
    const reply = requests.get(id)?.pickerId === pickerId ? requests.get(id).seedReply : undefined;
    if (reply) reply(proof); else releaseEligibilityChunk({ type, proof });
    return;
  }
  if (type === 'cancel') { if (requests.get(id)?.pickerId === pickerId) requests.get(id).cancelled = true; return; }
  if (type === 'skip-partner') { if (requests.get(id)?.pickerId === pickerId) requests.get(id).skipPartner = true; return; }
  if (type === 'flush-bookkeeping') {
    flushingBookkeeping = true;
    try {
      bookkeeping.drain();
      for (const [key, entry] of [...pendingWarmRetries]) {
        pendingWarmRetries.delete(key);
        if (entry.targetRevision >= pickerRevision(entry.pickerId)) warmResults?.put(key, entry.reply, { retryMs: 500 });
      }
    } finally { flushingBookkeeping = false; }
    parentPort.postMessage({ id, type: 'bookkeeping-flushed' });
    return;
  }
  if (type === 'cold-solver-pack') {
    // Scheduler pack publication (cold-solver/pack-publication.mjs) runs in a
    // calculator of its own; lanes never receive this request.
    // The reply also carries the solver status (diagnostics and tests).
    let result, error;
    try { result = { ...engine.publishColdSolverPack(coldSolverVariant), state: engine.coldSolverState() }; }
    catch (failure) { error = { name: failure.name, message: String(failure.message).slice(0, 200) }; }
    parentPort.postMessage({ id, ...(error ? { error } : { result }) }); return;
  }
  if (type === 'supersede') { latestRevisions.set(pickerId, Math.max(pickerRevision(pickerId), revision)); pruneWarmRetries(pickerId); return; }
  if (type === 'eligibility-proof-export') {
    // A resident-only lookup never enters snapshotFor or computes a miss.
    let result;
    try {
      if (!(cancellation instanceof SharedArrayBuffer && Atomics.load(new Int32Array(cancellation), 0))
        && proofNamespace && chunkId?.namespace === proofNamespace && JSON.parse(chunkId.key)[0] === pickerId) {
        bookkeeping.drain();
        const proof = engine.exportEligibilityProofChunk(chunkId.key, chunkId.maxBytes, chunkId.offset, chunkId.proofId);
        if (proof) result = { namespace: proofNamespace, key: chunkId.key, proof };
      }
    } catch { /* Optional export miss. */ }
    const message = { id, result };
    parentPort.postMessage(message, eligibilityTransferList(message)); return;
  }
  // A cache reader first settles admissions queued behind earlier replies, so
  // it sees the residency and eviction order a synchronous set() would leave.
  // Roll pools and rule preparation read none of those caches and never wait.
  // A resident planning read is optional and must answer its cancellation
  // checks promptly, so it never settles queued admissions (native measurement
  // and serialization) itself. Pending work makes it a miss below instead.
  const residentPlanning = type === 'chunk-planning' && residentOnly;
  if (type !== 'roll-pool' && type !== 'prepare-rules' && !residentPlanning) bookkeeping.drain();
  const started = performance.now();
  // Fixed stage names and durations never expose personal state.
  const timingMs = { engineMs: 0, collectionMs: 0, equipmentMs: 0, presentationMs: 0, currentBiSMs: 0, activityMs: 0, predictionMs: 0, deathMs: 0, totalMs: 0 };
  if (reportProgress) progressRequests.set(timingMs, { id, at: started });
  const compactBudget = playV2Budget(timingMs, started, playV2Deadline);
  const request = { pickerId, cancelled: false, skipPartner: false, get latestRevision() { return pickerRevision(pickerId); } };
  const cancelFlag = () => cancellation instanceof SharedArrayBuffer ? Atomics.load(new Int32Array(cancellation), 0) : 0;
  const abandoned = () => request.cancelled || cancelFlag() === 1;
  const partnerSkipped = () => request.skipPartner || cancelFlag() === 2;
  if (cancellation instanceof SharedArrayBuffer) cancelledRequests.set(timingMs, abandoned);
  let eligibilitySeeded = false, coldSolverNotified = false, partnerWorkStarted = false;
  const notifyColdSolverHit = () => {
    if (!coldSolverNotified && reportProgress && coldSolverHitRequests.has(timingMs)) {
      coldSolverNotified = true;
      parentPort.postMessage({ id, type: 'progress', coldSolverHit: true });
    }
  };
  // Native Preview observes this control message; final result envelopes and
  // numeric stage durations keep the established calculator contract.
  const notifyPredictionMetadata = () => {
    if (eligibilitySeeded && type === 'predict' && (predictionProgress || seedEligibility)) parentPort.postMessage({ id, type: 'progress', eligibilitySeeded });
    notifyColdSolverHit();
  };
  requests.set(id, request);
  try {
    if (stateTransport === OWNED_CALCULATOR_TRANSPORT) {
      if (state !== undefined || stateJSON !== undefined || stateStatic !== undefined || pickerId === 'legacy-shared') throw new TypeError('Worker owned state transport is invalid.');
      state = receiveOwnedState({ document: ownedDocument, installation: ownedBase });
      if (ownedBase) parentPort.postMessage({ id, type: 'progress', ownedBaseInstalled: ownedDocument.storage.base.sha256 });
    } else if (stateTransport !== undefined || stateJSON !== undefined || stateStatic !== undefined) {
      if (stateTransport !== 'json-shared-v1' || !['evaluate', 'chunk-planning', 'sandbox', 'area-check', 'how-task', 'why-task', 'roll-pool'].includes(type) || state !== undefined) throw new TypeError('Worker state transport is invalid.');
      state = serializedState({ stateJSON, stateJSONBytes, stateRevision, stateMemberIds, snapshotKey, input, pickerId, stateSnapshotInput, stateStatic });
    }
    if (snapshotKey !== undefined && stateSnapshotInput === undefined) {
      if (typeof snapshotKey !== 'string') throw new TypeError('Worker snapshotKey must be a string.');
      // Scheduler keys are [captured revision, task input]: the LRU keys only the
      // input, and a reference rebinds the equivalent state to that revision.
      // Any other key stays opaque and matches exactly.
      let parsed;
      try { parsed = JSON.parse(snapshotKey); } catch {}
      const scheduled = Array.isArray(parsed) && parsed.length === 2 && Number.isSafeInteger(parsed[0]) && parsed[0] >= 0 && typeof parsed[1] === 'string';
      const snapshotInput = pickerSnapshotKey(pickerId, scheduled ? parsed[1] : snapshotKey), cached = state ? undefined : stateSnapshots.get(snapshotInput);
      state ??= cached && (!scheduled || cached.revision === parsed[0] ? cached : { ...cached, revision: parsed[0] });
      if (!state) throw new RangeError('Worker state snapshot is missing; resend its full state.');
      stateSnapshots.set(snapshotInput, state);
    }
    // Cache hints are private control metadata. A miss only resends input/base
    // bytes; it never changes a calculation or client reply.
    if (reportProgress && (evictedStateInputs.size || evictedOwnedBases.size)) parentPort.postMessage({ id, type: 'progress',
      evictedStateInputs: [...evictedStateInputs], evictedOwnedBases: [...evictedOwnedBases] });
    evictedStateInputs.clear(); evictedOwnedBases.clear();
    if (type !== 'roll-pool') { latestRevisions.set(pickerId, Math.max(pickerRevision(pickerId), state.revision)); pruneWarmRetries(pickerId); }
    // Calculation caches receive an opaque picker-scoped input. Legacy callers
    // keep their previous cache keys, including revision-only inputs.
    const rawInput = input;
    if (pickerId !== 'legacy-shared') input = JSON.stringify([pickerId, input ?? state.revision]);
    // Multi-member Previews persist only with a complete partner pair.
    const incompletePreviewPair = value => type === 'predict' && state.members.length > 1 && !value?.partnerUnlockReuse;
    const warmKey = warmResults?.key({ type, state, memberId, chunkId, draft, chunkIds, input, pickerId, resultTransport, resultView, duoProjection, duoSidebarProjection });
    let restored = warmResults?.get(warmKey);
    // An owner-only Preview (partner skipped) is never a complete pair; rebuild it.
    if (restored && incompletePreviewPair(restored)) restored = undefined;
    if (restored && !abandoned() && state.revision >= pickerRevision(pickerId)) {
      if (resultView === 'play-v1') restored = withPlayV2(restored, compactBudget);
      else for (const key of ['unlockReuse', 'partnerUnlockReuse']) if (restored[key]) restored = { ...restored, [key]: withPlayV2(restored[key], compactBudget, { gzip: true }) };
      timingMs.totalMs = performance.now() - started;
      if (type === 'predict' && predictionProgress) {
        if (previewProgress) {
          notifyPredictionMetadata();
          parentPort.postMessage({ id, type: 'prediction-prepared', result: restored.result, evaluationMs: timingMs.totalMs, timingMs });
        }
        if (restored.unlockReuse) parentPort.postMessage({ id, type: 'prediction-prepared', unlockReuse: restored.unlockReuse });
      }
      if (type === 'predict' && reportProgress) parentPort.postMessage({ id, type: 'progress', partnerSkipped: true });
      notifyPredictionMetadata();
      parentPort.postMessage({ id, ...restored, evaluationMs: timingMs.totalMs, timingMs });
      if (restored.playJSON || restored.unlockReuse) queuePlayV2Catalogue();
      return;
    }
    let result, unlockReuse, partnerUnlockReuse, setBisPlayResult;
    if (type === 'prepare-rules') {
      timed(timingMs, 'preparationMs', () => engine.prepare(state.rules));
      result = { prepared: true };
    } else if (type === 'roll-pool') result = timed(timingMs, 'rollPoolMs', () => rollPoolFor(state, memberId, draft ?? chunkId));
    else if (type === 'why-task') {
      if (typeof chunkId !== 'string' || !chunkId || chunkId.length > 512) throw new TypeError('Invalid Why task subject.');
      // A miss must not calculate a new full result. Let the caller use its
      // existing full-detail path. No new worker cache or snapshot is created.
      const key = JSON.stringify(calculationKey(state, memberId, input));
      let snapshot = snapshots.get(key);
      // Why evidence needs the full baseline. A play-only snapshot is upgraded
      // in place (same key, full evaluation); a missing one stays unavailable.
      if (snapshot?.playOnly) snapshot = snapshotFor(state, memberId, timingMs, input, false, pickerId).snapshot;
      if (snapshot?.baseline && snapshot.whyIndex === undefined) {
        snapshot.whyIndex = createTaskWhyIndex(snapshot.baseline, { cancelled: abandoned }) ?? false;
        // The complete native index graph (including conservative duplicate row
        // charges) joins this picker's existing snapshot owner before reuse.
        if (!completeCache.set(key, snapshot, state, pickerId)) {
          snapshot.whyIndex = false;
          completeCache.set(key, snapshot, state, pickerId);
        }
      }
      result = taskWhyDisplay(snapshot?.baseline, chunkId, memberId, state.revision, { index: snapshot?.whyIndex ?? false }) ?? { unavailable: true };
    }
    else if (type === 'how-task') {
      if (typeof chunkId !== 'string' || !chunkId || chunkId.length > 512) throw new TypeError('Invalid How task subject.');
      const key = JSON.stringify([pickerId, selectedDataset.digest, input, state.revision, memberId, chunkId, 1]);
      result = howCache.get(key);
      if (!result) {
        // A play-only baseline lacks the full rows How replays; How evaluates itself.
        const cached = snapshots.get(JSON.stringify(calculationKey(state, memberId, input)));
        const baseline = cached?.playOnly ? undefined : cached?.baseline;
        result = timed(timingMs, 'howMs', () => engine.how(state, memberId, chunkId, { cancelled: abandoned, baseline, budgetMs: HOW_BUDGET_MS, context: { datasetDigest: selectedDataset.digest } }));
        if (!abandoned()) howCache.set(key, result);
      }
      if (abandoned()) result = { cancelled: true };
    }
    else if (type === 'sandbox') result = sandboxFor(state, memberId, chunkId, timingMs, input, pickerId);
    else if (type === 'area-check') result = timed(timingMs, 'areaCheckMs', () => {
      const { baselineTaskIds, ...requested } = chunkId;
      const draft = normalizeAreaCheckRequest(requested, { state, memberId, world: workerData.world });
      const cached = baselineTaskIds ? undefined : snapshotFor(state, memberId, timingMs, input, false, pickerId);
      return { ...analyzeAreaCheck(state, memberId, draft, {
        engine: { evaluate: (input, member) => evaluateFull(input, member, { includeViews: false, timingMs }) },
        baseline: cached?.snapshot.baseline, baselineTaskIds, definitions, world: workerData.world,
      }), cache: { baselineHit: !!baselineTaskIds || cached.hit, baselineSource: baselineTaskIds ? 'current-list' : 'worker' } };
    });
    else if (type === 'death-estimates') result = await deathEstimates(state, memberId, chunkIds, timingMs, request, input, pickerId);
    else if (residentPlanning) {
      result = bookkeeping.pending ? undefined : await residentChunkPlanningFor(state, memberId, chunkId, input, abandoned, pickerId);
      if (!result) {
        timingMs.totalMs = performance.now() - started;
        parentPort.postMessage({ id, residentPlanningMiss: true, evaluationMs: timingMs.totalMs, timingMs });
        return;
      }
    }
    else {
      const cachedSnapshot = type === 'predict' ? snapshots.get(JSON.stringify(calculationKey(state, memberId, input))) : undefined;
      if (type === 'predict' && seedEligibility && proofNamespace && !abandoned()
        && (!cachedSnapshot || cachedSnapshot.playOnly)) {
        const key = engine.eligibilityProofKey(state, memberId, eligibilityOptions(state, memberId, pickerId));
        const reservation = engine.exportEligibilityProof(key, Number.MAX_SAFE_INTEGER) ? undefined : snapshotBudget.reserveHandoff();
        let importer;
        if (reservation) try {
          let offset = 0, proofId, totalBytes;
          do {
            let received = await new Promise(resolve => {
              request.seedReply = resolve;
              parentPort.postMessage({ id, type: 'progress', eligibilitySeedRequest: { namespace: proofNamespace, key,
                maxBytes: reservation.maxBytes, offset, ...(proofId ? { proofId } : {}) } });
            });
            delete request.seedReply;
            const packet = { type: 'eligibility-seed', proof: received };
            try {
              if (abandoned() || state.revision < pickerRevision(pickerId) || received?.namespace !== proofNamespace || received.key !== key
                || received.proof?.totalBytes > reservation.maxBytes) break;
              importer ??= engine.beginEligibilityImport(key, received.proof);
              if (!importer?.append(received.proof)) break;
              offset += received.proof.bytes.byteLength; proofId = received.proof.proofId; totalBytes = received.proof.totalBytes;
            } finally { releaseEligibilityChunk(packet); received = undefined; }
          } while (offset < totalBytes);
          if (!abandoned() && offset === totalBytes) eligibilitySeeded = importer?.finish() === true;
        } catch { /* Transfer/admission failure follows the ordinary baseline. */ }
        finally { delete request.seedReply; importer?.abort(); reservation.release(); }
      }
      if (type === 'predict' && abandoned()) {
        timingMs.totalMs = performance.now() - started;
        notifyPredictionMetadata();
        parentPort.postMessage({ id, result: { cancelled: true }, evaluationMs: timingMs.totalMs, timingMs }); return;
      }
      const compact = type === 'evaluate' && resultTransport === 'json-shared-v1' && resultView === PLAY_VIEW;
      const bisView = type === 'evaluate' && resultView === BIS_VIEW;
      const neededViews = type === 'predict' || type === 'chunk-planning' || compact ? false : bisView ? 'bis' : true;
      let bisPlayResult;
      setBisPlayResult = value => { bisPlayResult = value; };
      const prepareBackgroundBiS = compact && reportProgress ? snap => {
        if (snap.playOnly || snap.baseline?.cancelled || !bisPlayResult || state.revision < pickerRevision(pickerId)) return;
        try {
          const currentBiS = snap.baseline.currentBiS ?? computeCurrentBiS(snap.baseline);
          if (!currentBiS) return;
          const bisJSON = sharedJSON(projectBiSResult({ ...snap.baseline, currentBiS }, bisPlayResult));
          parentPort.postMessage({ type: 'bis-prepared', pickerId, memberId, revision: state.revision, input: rawInput, bisJSON });
        } catch { /* Optional background BiS warm-up never interrupts admission. */ }
      } : undefined;
      const { snapshot } = snapshotFor(state, memberId, timingMs, input, neededViews, pickerId,
        type === 'evaluate' && resultTransport === 'json-shared-v1', compact, prepareBackgroundBiS);
      eligibilitySeeded &&= snapshot.baseline.metrics.eligibilityCacheHit === true;
      if (type === 'predict') {
        // Let panel closure cancel a completed baseline before starting the
        // separate hypothetical fixed point. Keep a normal final lane response.
        await yieldToRequests();
        if (abandoned()) {
          timingMs.totalMs = performance.now() - started;
          notifyPredictionMetadata();
          parentPort.postMessage({ id, result: { cancelled: true }, evaluationMs: timingMs.totalMs, timingMs });
          return;
        }
      }
      const prediction = type === 'predict' ? predictionFor(state, memberId, chunkId, snapshot, timingMs, state, pickerId, reportProgress, activeTaskPreviews) : null;
      if (prediction && predictionProgress && previewProgress) {
        // Native Preview callers can display the completed delta before even
        // building reusable task projections. Ordinary/protocol clients retain
        // the existing owner-prepared and final response sequence.
        const elapsedMs = performance.now() - started;
        notifyPredictionMetadata();
        parentPort.postMessage({ id, type: 'prediction-prepared',
          result: { delta: prediction.delta, coverage: prediction.result.coverage, metrics: prediction.result.metrics },
          evaluationMs: elapsedMs, timingMs: { ...timingMs, totalMs: elapsedMs } });
      }
      if (prediction && !state.members.find(owner => owner.id === memberId).unlocked.includes(chunkId)) {
        // Reuse only this exact hypothetical task input after a durable save.
        // The HTTP scheduler retains bounded compact bytes, not the full graph.
        const play = mapPlayResult(prediction.result);
        const member = state.members.find(owner => owner.id === memberId);
        const duoSidebar = projectDuoSidebarResult(play, prediction.state, registry, memberId);
        const playJSON = sharedJSON(play), duoSidebarJSON = sharedJSON(duoSidebar);
        // Native zlib construction can abort the process if this worker is
        // terminated before handle.init(). Send raw projections; the parent
        // unlock cache compresses their exact prefixes on admission instead.
        unlockReuse = { taskInputKey: taskReuseFingerprint(prediction.state), memberId, sourceRevision: state.revision,
          priority: member.pendingRoll.includes(chunkId) ? 2 : member.selected.includes(chunkId) ? 1 : 0,
          playJSON, duoJSON: duoSidebarJSON, duoSidebarJSON,
          ...playV2Projections({ playJSON: [play, playJSON], duoJSON: [duoSidebar, duoSidebarJSON], duoSidebarJSON: [duoSidebar, duoSidebarJSON] }, compactBudget, { gzip: true }) };
        // Publish the owner's reusable task bytes first. A save during partner work
        // may reuse these exact bytes while the same worker finishes the pair.
        if (predictionProgress) parentPort.postMessage({ id, type: 'prediction-prepared', unlockReuse });
        await yieldToRequests();
        if (!abandoned() && !partnerSkipped()) {
          const partner = prediction.state.members.find(owner => owner.id !== memberId);
          if (partner) {
            const prevCancelled = cancelledRequests.get(timingMs);
            const partnerCancelled = () => abandoned() || partnerSkipped();
            cancelledRequests.set(timingMs, partnerCancelled);
            // The owner's solver observation is settled before the partner runs;
            // the partner reports its own separately.
            notifyColdSolverHit();
            partnerWorkStarted = true;
            if (reportProgress) parentPort.postMessage({ id, type: 'progress', partnerStarted: true });
            const ownerColdSolverHit = coldSolverHitRequests.has(timingMs);
            coldSolverHitRequests.delete(timingMs);
            let peer;
            // The peer graph feeds only its compact play and duo projections,
            // exactly as the saved partner's compact play-v1 reply would use
            // the play fast path. Nothing retains it as a baseline.
            try { peer = evaluateFull(prediction.state, partner.id, { includeViews: false, timingMs, pickerId, playFastPath: true }); }
            catch (error) { if (error?.code !== 'TASK_EVALUATION_CANCELLED') throw error; }
            finally {
              if (prevCancelled) cancelledRequests.set(timingMs, prevCancelled); else cancelledRequests.delete(timingMs);
              const partnerColdSolverHit = coldSolverHitRequests.has(timingMs);
              if (ownerColdSolverHit) coldSolverHitRequests.add(timingMs); else coldSolverHitRequests.delete(timingMs);
              if (partnerColdSolverHit && reportProgress) parentPort.postMessage({ id, type: 'progress', partnerColdSolverHit: true });
            }
            if (peer && !partnerCancelled()) {
              const peerPlay = mapPlayResult(peer);
              const peerSidebar = projectDuoSidebarResult(peerPlay, prediction.state, registry, partner.id);
              const peerPlayJSON = sharedJSON(peerPlay), peerSidebarJSON = sharedJSON(peerSidebar);
              partnerUnlockReuse = { taskInputKey: unlockReuse.taskInputKey, memberId: partner.id, sourceRevision: state.revision,
                priority: unlockReuse.priority, playJSON: peerPlayJSON, duoJSON: peerSidebarJSON, duoSidebarJSON: peerSidebarJSON,
                ...playV2Projections({ playJSON: [peerPlay, peerPlayJSON], duoJSON: [peerSidebar, peerSidebarJSON], duoSidebarJSON: [peerSidebar, peerSidebarJSON] }, compactBudget, { gzip: true }) };
            }
          }
        }
      }
      result = prediction ? { delta: prediction.delta, coverage: prediction.result.coverage, metrics: prediction.result.metrics }
        : type === 'chunk-planning' ? chunkPlanningFor(snapshot, chunkId) : snapshot.baseline;
    }
    // The HTTP thread can cache and send these immutable bytes without cloning
    // or serializing the full task graph. Direct worker clients keep objects.
    // snapshotFor queued this evaluation's admission; it measures the final graph.
    const playResult = type === 'evaluate' && resultTransport === 'json-shared-v1'
      ? mapPlayResult(result, false) : undefined;
    if (playResult && typeof setBisPlayResult === 'function') setBisPlayResult(playResult);
    // Both group lanes need the owner's ordinary Completed and Backlog rows,
    // including completion families absent from the active presentation.
    const duoSidebar = playResult && resultView === 'play-v1' && (duoProjection || duoSidebarProjection)
      ? projectDuoSidebarResult(playResult, state, registry, memberId) : undefined;
    const duoSidebarJSON = duoSidebar ? sharedJSON(duoSidebar) : undefined;
    const playJSON = playResult ? sharedJSON(playResult) : undefined;
    const bisJSON = type === 'evaluate' && resultTransport === 'json-shared-v1' && resultView === BIS_VIEW && playResult
      ? sharedJSON(projectBiSResult(result, playResult)) : undefined;
    const payload = type === 'sandbox' && resultTransport === 'json-shared-v1'
      ? { sandboxJSON: timed(timingMs, 'sandboxSerializationMs', () => sharedJSON({ ...result, cache: undefined })), resultCache: result.cache }
      : type === 'evaluate' && resultTransport === 'json-shared-v1'
      ? { ...(resultView !== PLAY_VIEW && resultView !== BIS_VIEW ? { resultJSON: sharedJSON(result) } : {}),
        ...(bisJSON ? { bisJSON } : {}), playJSON,
        ...(duoProjection && duoSidebarJSON ? { duoJSON: duoSidebarJSON } : {}),
        ...(duoSidebarProjection && duoSidebarJSON ? { duoSidebarJSON } : {}), cancelled: !!result.cancelled,
        // Browsers ask play-v1 task views for compact replies; full views stay full.
        ...(resultView === PLAY_VIEW && !result.cancelled ? playV2Projections({ playJSON: [playResult, playJSON],
          ...(duoProjection && duoSidebar ? { duoJSON: [duoSidebar, duoSidebarJSON] } : {}),
          ...(duoSidebarProjection && duoSidebar ? { duoSidebarJSON: [duoSidebar, duoSidebarJSON] } : {}) }, compactBudget) : {}) }
      : { result };
    timingMs.totalMs = performance.now() - started;
    const reply = { ...payload, ...(unlockReuse ? { unlockReuse } : {}), ...(partnerUnlockReuse ? { partnerUnlockReuse } : {}) };
    const shouldPersistWarm = Boolean(warmResults && warmKey && !abandoned() && state.revision >= pickerRevision(pickerId) && !incompletePreviewPair(reply));
    // Compact HTTP play replies and their companion roll-pool jobs persist to
    // the disposable warm store behind the reply via deferred bookkeeping so
    // synchronous disk I/O stays off the interactive roll path.
    const deferWarmPut = shouldPersistWarm && stateTransport !== undefined
      && (type === 'roll-pool' || type === 'evaluate' && resultTransport === 'json-shared-v1' && (resultView === 'play-v1' || resultView === BIS_VIEW));
    if (shouldPersistWarm && !deferWarmPut) warmResults.put(warmKey, reply);
    if (type === 'predict' && reportProgress && !partnerWorkStarted) parentPort.postMessage({ id, type: 'progress', partnerSkipped: true });
    if (reportProgress) reportMissingColdSolverPacks(id);
    notifyPredictionMetadata();
    if (deferWarmPut) reportBookkeepingState(true);
    parentPort.postMessage({ id, ...reply, evaluationMs: timingMs.totalMs, timingMs });
    if (deferWarmPut) {
      const targetRevision = state.revision;
      bookkeeping.defer(() => {
        if (targetRevision < pickerRevision(pickerId)) { pendingWarmRetries.delete(warmKey); return; }
        const written = warmResults.put(warmKey, reply, flushingBookkeeping ? { retryMs: 500 } : undefined);
        if (written) pendingWarmRetries.delete(warmKey);
        else if (!flushingBookkeeping) rememberWarmRetry(warmKey, { reply, targetRevision, pickerId });
      });
    }
    // The next play reply can carry compact bytes; never delay this one.
    if (playJSON || unlockReuse) queuePlayV2Catalogue();
  } catch (error) {
    timingMs.totalMs = performance.now() - started;
    notifyPredictionMetadata();
    if (error?.code === 'TASK_EVALUATION_CANCELLED') {
      parentPort.postMessage({ id, result: { cancelled: true }, evaluationMs: timingMs.totalMs, timingMs });
      return;
    }
    parentPort.postMessage({ id, error: { name: error.name, message: error.message,
      ...(error.code === 'OWNED_CALCULATOR_BASE_REFUSED' ? { code: error.code } : {}) }, evaluationMs: timingMs.totalMs, timingMs });
  } finally {
    completeCache.releaseTransient(); sandboxCache.releaseTransient(); requests.delete(id);
    // Admissions still waiting yield to the next queued roll-pool job, up to the cap.
    if (bookkeepingRun && (type === 'roll-pool' || type === 'prepare-rules')) armBookkeeping();
  }
};
if (PROFILE_ENABLED) profile.installWorker(parentPort, handleMessage);
else parentPort.on('message', handleMessage);

// Module dependencies include top-level await. Let ESM finish its fulfillment
// callbacks before the scheduler can retire this isolate, even with idleMs=1.
// Terminating during that fulfillment can abort the host in V8 on Linux.
const supports = ['evaluate', 'predict', 'death-estimates', 'chunk-planning', 'resident-chunk-planning', 'sandbox', 'area-check', 'how-task', 'why-task', 'prepare-rules', 'roll-pool', 'eligibility-proof-export', 'flush-bookkeeping'];
// The generated catalogue is large and shares completion families between rows.
// One structured-clone byte string crosses thread and process boundaries as a
// copy; a graph would be cloned, walked and cloned again on every hop.
setImmediate(() => {
  // Validate file-backed replacements before ready so a restore miss can
  // return a repair for publication. Other catalogue-omitting workers stay lazy.
  if (!workerData.omitReadyCatalogue || collectPreparedCollection) getCollectionEngine();
  const preparation = collectionPreparation ? { preparedCollection: encodePreparedCollection(preparationKey, collectionPreparation) } : {};
  collectionPreparation = undefined;
  const compileMs = performance.now() - compileStarted;
  // Cached-mode lanes without a pack ask the scheduler to publish one.
  if (engine.coldSolverPackMissing()) { preparation.coldSolverPack = 'missing'; reportedMissingColdSolverPacks.set('false:false:false:false', performance.now()); }
  startupPhase('worker:compiled');
  if (PROFILE_ENABLED) profile.startup('calculator.initialize', profileBodyStarted, profile.now());
  // Omission changes only the handshake. Every operation still obtains the
  // same complete catalogue through the lazy accessors when it needs it.
  if (workerData.omitReadyCatalogue === true) {
    parentPort.postMessage({ type: 'ready', datasetDigest: selectedDataset.digest, supports, compileMs, ...preparation });
    return;
  }
  const dynamicCatalogueBytes = serialize([...getCollectionEngine().catalogue, ...houseStorageCatalogue, ...generatedTaskCatalogue]);
  parentPort.postMessage({ type: 'ready', datasetDigest: selectedDataset.digest, supports,
    catalogue: readyCatalogueRows(), dynamicCatalogueBytes, compileMs, ...preparation });
  // Foreground lanes index the compact catalogue in their first idle turn, so
  // the first task reply can already carry play-v2. Advisory lanes wait for
  // their first play reply.
  queuePlayV2Catalogue();
});
