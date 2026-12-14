import { lookupPermanentId, resolveIdentity } from './tasks/identity.mjs';
import { helperTaskLevels } from './helper-task-levels.mjs';
import { identityValue } from './tasks/identity-dictionary.mjs';
import { ownedCatalogueRow } from './tasks/owned-catalogue-view.mjs';

export const PLAY_VIEW = 'play-v1';
export const BIS_VIEW = 'bis-v1';
const factKeys = ['id', 'label', 'category', 'status', 'hidden', 'obligation', 'aliases', 'completionGroup', 'completionIds'];
const displayKeys = ['level', 'primary', 'generated', 'equipmentName', 'item', 'rawLabel', 'wiki'];

function projectionResolver(registry) {
  const resolutions = new Map();
  return (id, category) => {
    let categories = resolutions.get(id);
    if (!categories) { categories = new Map(); resolutions.set(id, categories); }
    if (!categories.has(category)) categories.set(category, resolveIdentity(id, registry, category));
    return categories.get(category);
  };
}

/** Materialize only the identities queried by browser facts, retaining every
 * competing candidate. The browser need not download the authored registry. */
export function projectIdentityRegistry(state) {
  return finishProjection(projectRegistrySteps(state, projectionResolver(state.identityRegistry)));
}
function finishProjection(steps) {
  let next;
  do { next = steps.next(); } while (!next.done);
  return next.value;
}
function* projectRegistrySteps(state, resolve) {
  const entries = {}, aliases = {}, savedAliases = {}, references = new Map();
  let visited = 0;
  const add = (id, category) => {
    if (typeof id !== 'string') return;
    const categories = references.get(id) ?? new Set();
    categories.add(category); references.set(id, categories);
  };
  for (const task of state.tasks ?? []) { add(task.id); add(task.id, task.category); if (++visited % 256 === 0) yield; }
  for (const member of state.members ?? []) {
    for (const id of member.completedTasks ?? []) { add(id); if (++visited % 256 === 0) yield; }
    for (const id of Object.keys(member.taskStatus ?? {})) { add(id); if (++visited % 256 === 0) yield; }
    for (const [category, groups] of Object.entries(member.taskAlternatives ?? {})) for (const id of Object.values(groups)) { add(id); add(id, category); if (++visited % 256 === 0) yield; }
  }
  for (const id of Object.keys(state.taskClaims ?? {})) { add(id); if (++visited % 256 === 0) yield; }
  for (const [id, categories] of references) {
    const persisted = identityValue(state.identityRegistry?.aliases, id);
    const saved = (typeof persisted === 'string' ? [persisted] : Array.isArray(persisted) ? persisted : [])
      .filter(target => identityValue(state.identityRegistry?.entries, target));
    if (saved.length) savedAliases[id] = saved;
    const candidates = new Set();
    for (const category of categories) for (const target of resolve(id, category).candidates) candidates.add(target);
    if (candidates.size && (candidates.size !== 1 || !candidates.has(id))) aliases[id] = [...candidates];
    for (const target of candidates) {
      const entry = identityValue(state.identityRegistry?.entries, target) ?? lookupPermanentId(target);
      if (!entry) continue;
      const ownPrefix = entry.category ? `rs3:${encodeURIComponent(entry.category)}:` : undefined;
      const categoryAliases = [...new Set((entry.aliases ?? []).flatMap(alias => {
        const prefix = typeof alias === 'string' ? /^rs3:[^:]+:/.exec(alias)?.[0] : undefined;
        return prefix && prefix !== ownPrefix ? [prefix] : [];
      }))];
      entries[target] = { ...(entry.category ? { category: entry.category } : {}),
        ...(categoryAliases.length ? { aliases: categoryAliases } : {}) };
    }
    if (++visited % 256 === 0) yield;
  }
  return { schemaVersion: 1, entries, aliases, savedAliases, unresolved: [] };
}

/** A display projection, never a backup or an input to durable validation. */
export function projectPlayState(state, options) {
  return finishProjection(projectPlayStateSteps(state, options));
}

// The writer drains these same steps in short turns before replying to HTTP.
// Synchronous callers retain the identical projection and fresh resolver scope.
export function* projectPlayStateSteps(state, { ownedCatalogueSemantics = false } = {}) {
  const { provenance, identityRegistry, progressSnapshots, ...display } = state;
  // Selection and registry projection ask the same identity questions. Reuse
  // answers within this projection only, including every category's ambiguity.
  const resolve = projectionResolver(identityRegistry);
  const wanted = new Set();
  let visited = 0;
  const add = (id, category) => {
    if (typeof id !== 'string') return;
    wanted.add(id);
    for (const candidate of resolve(id, category).candidates) wanted.add(candidate);
  };
  for (const member of state.members ?? []) {
    for (const id of member.completedTasks ?? []) { add(id); if (++visited % 256 === 0) yield; }
    for (const id of Object.keys(member.taskStatus ?? {})) { add(id); if (++visited % 256 === 0) yield; }
    for (const [category, groups] of Object.entries(member.taskAlternatives ?? {})) for (const id of Object.values(groups)) { add(id); add(id, category); if (++visited % 256 === 0) yield; }
  }
  for (const id of Object.keys(state.taskClaims ?? {})) { add(id); if (++visited % 256 === 0) yield; }
  for (const goal of state.groupGoals ?? []) { if (goal.link?.kind === 'task') add(goal.link.id); if (++visited % 256 === 0) yield; }
  const tasks = [];
  for (const task of state.tasks ?? []) {
    if (task.id.startsWith('custom:') || task.id.startsWith('rs3:task:custom:') || wanted.has(task.id)) tasks.push(ownedCatalogueSemantics ? ownedCatalogueRow(task, provenance?.ownedCatalogue) : task);
    if (++visited % 256 === 0) yield;
  }
  const projectedRegistry = yield* projectRegistrySteps({ ...state, tasks }, resolve);
  return { ...display, tasks, identityRegistry: projectedRegistry };
}

/** Browser facts always retain identity, scope and completion-family evidence.
 * Hidden rows need display fields only in an explicitly opened planning view. */
export function projectPlayTask(task, { retainHiddenDisplay = false, reuse = true } = {}) {
  const showDisplay = !task.hidden || retainHiddenDisplay;
  let projected;
  if (reuse) {
    if (!showDisplay
      && Object.hasOwn(task, 'id') && Object.hasOwn(task, 'label') && Object.hasOwn(task, 'category')
      && Object.hasOwn(task, 'status') && Object.hasOwn(task, 'hidden') && Object.hasOwn(task, 'obligation')
      && !Object.hasOwn(task, 'aliases') && !Object.hasOwn(task, 'completionGroup') && !Object.hasOwn(task, 'completionIds')) {
      return { id: task.id, label: task.label, category: task.category, status: task.status, hidden: task.hidden, obligation: task.obligation };
    }
    projected = {};
    if (Object.hasOwn(task, 'id')) projected.id = task.id;
    if (Object.hasOwn(task, 'label')) projected.label = task.label;
    if (Object.hasOwn(task, 'category')) projected.category = task.category;
    if (Object.hasOwn(task, 'status')) projected.status = task.status;
    if (Object.hasOwn(task, 'hidden')) projected.hidden = task.hidden;
    if (Object.hasOwn(task, 'obligation')) projected.obligation = task.obligation;
    if (Object.hasOwn(task, 'aliases')) projected.aliases = task.aliases;
    if (Object.hasOwn(task, 'completionGroup')) projected.completionGroup = task.completionGroup;
    if (Object.hasOwn(task, 'completionIds')) projected.completionIds = task.completionIds;
    if (showDisplay) {
      if (Object.hasOwn(task, 'level')) projected.level = task.level;
      if (Object.hasOwn(task, 'primary')) projected.primary = task.primary;
      if (Object.hasOwn(task, 'generated')) projected.generated = task.generated;
      if (Object.hasOwn(task, 'equipmentName')) projected.equipmentName = task.equipmentName;
      if (Object.hasOwn(task, 'item')) projected.item = task.item;
      if (Object.hasOwn(task, 'rawLabel')) projected.rawLabel = task.rawLabel;
      if (Object.hasOwn(task, 'wiki')) projected.wiki = task.wiki;
    }
  } else {
    const keys = [...factKeys];
    if (showDisplay) keys.push(...displayKeys);
    projected = Object.fromEntries(keys.filter(key => Object.hasOwn(task, key)).map(key => [key, task[key]]));
  }
  if (showDisplay) {
    const levels = helperTaskLevels(task);
    if (Object.keys(levels).length) projected.skillRequirements = levels;
    if (task.record?.RequirementAlternatives && Number(task.level ?? task.record.Level ?? 1) === 1) delete projected.level;
    if (task.blockers?.length) projected.blockers = [{ detail: task.blockers[0].detail }];
    if (typeof task.record?.Description === 'string') projected.description = task.record.Description;
  }
  return projected;
}

export function projectPlayResult(result, { reuse = true } = {}) {
  let tasks, completedTasks;
  if (reuse) {
    const rows = result.tasks ?? [];
    const suppressed = result.presentation?.suppressed;
    tasks = new Array(rows.length); completedTasks = [];
    // Both arrays follow catalogue order, just as the independent reference
    // map and filter passes do, without allocating callback pairs per row.
    for (let index = 0; index < rows.length; index++) {
      if (!(index in rows)) continue;
      const task = rows[index];
      tasks[index] = projectPlayTask(task);
      if (suppressed) {
        const reasons = suppressed[task.id];
        if (reasons?.length && reasons.every(reason => reason === 'Challenge already satisfied.')) completedTasks.push({ id: task.id });
      }
    }
  } else {
    tasks = (result.tasks ?? []).map(task => projectPlayTask(task, { reuse: false }));
    if (result.presentation) completedTasks = (result.tasks ?? []).filter(task => {
      const reasons = result.presentation.suppressed?.[task.id];
      return reasons?.length && reasons.every(reason => reason === 'Challenge already satisfied.');
    }).map(task => ({ id: task.id }));
  }
  return { format: PLAY_VIEW,
    tasks,
    ...(result.presentation ? { presentation: {
      tasks: result.presentation.tasks.map(task => ({ id: task.id })),
      // Recover only completion-hidden display rows; other presentation gates
      // remain authoritative without shipping the suppressed catalogue.
      completedTasks } } : {}),
    ...(result.metrics ? { metrics: result.metrics } : {}),
    ...(result.access ? { access: result.access } : {}),
    // The chunk panel and task explanations name each boss gate's state.
    ...(result.bossGates ? { bossGates: result.bossGates.map(({ id, boss, monsters, open, openedBy, reason, condition, missing, gear }) => ({ id, boss, monsters, open, openedBy, reason, condition, missing, gearItems: gear?.items ?? [] })) } : {}),
    ...(result.partnerConnections ? { partnerConnections: result.partnerConnections } : {}),
    ...(result.collectionPlanning ? { collectionPlanning: { completionGroups: result.collectionPlanning.completionGroups } } : {}),
  };
}

// The panel opens these disclosures locally. Only an explicit task button
// fetches full details. Keep evidence off the shared play projection.
function bisReferences(view) {
  const tasks = new Set(), equipment = new Set(), obtainNames = new Set();
  const addTasks = rows => {
    for (const row of rows ?? []) tasks.add(row.evidenceTaskId ?? row.id);
  };
  for (const ranking of [view?.obtainable, view?.owned?.recordedBest]) {
    const specialist = ranking?.specialist;
    for (const set of specialist?.skilling?.sets ?? []) {
      addTasks(set.best); addTasks(set.alternatives); addTasks(set.unavailable);
    }
    addTasks(specialist?.skilling?.unranked);
    addTasks(specialist?.relics?.tasks);
    addTasks(specialist?.misc?.tasks);
    for (const path of specialist?.upgradePaths ?? []) {
      for (const step of path.steps) for (const name of step.items) obtainNames.add(name);
    }
    for (const group of [ranking, specialist?.tank, specialist?.weight]) {
      const recommendations = group?.recommendations ?? [];
      for (const row of recommendations) {
        if (row.equipment?.name) obtainNames.add(row.equipment.name);
        for (const name of row.alternatives ?? []) equipment.add(name);
      }
      for (const loadout of group?.loadouts ?? []) {
        for (const choice of loadout.selected ?? [loadout.best].filter(Boolean)) {
          for (const name of [choice.mainHand, choice.offHand, choice.ammunition]) {
            if (name && !recommendations.some(row => row.style === loadout.style && row.equipment?.name === name
              && (!row.loadoutMode || row.loadoutMode === choice.mode))) equipment.add(name);
          }
        }
      }
    }
  }
  return { tasks, equipment, obtainNames };
}

/** Compact BiS and the evidence used by its local disclosures. */
export function projectBiSResult(result, playResult = projectPlayResult(result)) {
  const refs = bisReferences(result.currentBiS);
  const tasks = playResult.tasks.map((row, index) => {
    const task = result.tasks[index];
    // Hidden rows normally lack the equipment name used to link obtain tasks.
    if (!refs.tasks.has(row.id)) return !row.equipmentName && refs.obtainNames.has(task.equipmentName)
      ? { ...row, equipmentName: task.equipmentName } : row;
    const { Skills, Tasks, Items, Chunks } = task.record ?? {};
    return { ...projectPlayTask(task, { retainHiddenDisplay: true }), record: { Skills, Tasks, Items, Chunks },
      sources: task.sources, blockers: task.blockers };
  });
  return {
    format: BIS_VIEW,
    tasks,
    ...(refs.equipment.size ? { equipment: (result.equipment ?? []).filter(row => refs.equipment.has(row.name)) } : {}),
    ...(result.currentBiS ? { currentBiS: result.currentBiS } : {}),
    ...(result.metrics ? { metrics: result.metrics } : {}),
  };
}
