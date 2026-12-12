import { datasetValue } from '../dataset-runtime.mjs';
// Authored source frontier. A recipe's availability is separate from permission
// to publish its outputs as proof for another recipe, training method or area.
const list = value => value == null ? [] : Array.isArray(value) ? value : [value];
const enabled = (rules, name, fallback = false) => rules[name] === undefined ? fallback : ![false, 'false', 0].includes(rules[name]);
const clean = value => String(value).replace(/\*/g, '');
export const processingSkills = datasetValue("app/tasks/processing.mjs#processingSkills");
const milestone = task => list(task.record?.Category).includes('Skill guide unlock');

export function isProcessingRecipe(task, definitions = {}) {
  const data = task.record ?? {};
  if (!processingSkills.has(task.category) || data.ManualNonProcessing || milestone(task)) return false;
  if (Object.entries(data.Tasks ?? {}).some(([name, category]) => name.split('--')[0] === task.rawLabel && name.includes('--') && ['Quest', 'Diary'].includes(category))) return false;
  return list(data.Items).some(token => !definitions.codeItems?.tools?.[clean(token)]);
}

// Redundant no-XP outputs have the same publication gate even when their
// activity is tools-only or otherwise exempt from consumable-input ranking.
export const isProcessingSourceTask = (task, definitions) => isProcessingRecipe(task, definitions)
  || !!task.record?.NoXp && list(task.record.Output).length > 0;

export function processingLevel(row, rules, definitions, items, access = {}) {
  const data = row.record ?? {}, requirement = Number(row.level ?? data.Level ?? 1);
  let boost = 0, saw = 0;
  if (enabled(rules, 'Boosting') && !data.NoBoost) for (const [source, amount] of Object.entries(definitions.codeItems?.boostItems?.[row.category] ?? {})) {
    if (definitions.codeItems?.boostTaskBans?.[row.category]?.[row.rawLabel]?.includes(source)) continue;
    const [name, field = 'items'] = source.split('~');
    const sources = items.get(name)?.sources ?? [];
    if (!(field === 'items' ? items.has(name) && (!sources.length || sources.some(source => source.processingMode !== 'multi')) : access[field]?.includes(name))) continue;
    if (name === 'Crystal saw') { if (row.category === 'Construction' && list(data.Items).includes('Saw[+]')) saw = 3; }
    else if (typeof amount === 'number') boost = Math.max(boost, amount);
    else if (/^\d+(?:\.\d+)?%\+\d+$/.test(amount)) {
      const [percent, extra] = amount.split('%+').map(Number), first = Math.floor(requirement * percent / 100 + extra);
      boost = Math.max(boost, Math.floor((requirement - first) * percent / 100 + extra));
    }
  }
  return Math.max(1, requirement - boost - saw);
}

/** worker.js:4815–5070 and 2193–2328: group by each usable input, take the
 * union of the lowest methods, then retain candidates below that skill frontier.
 * This operates on the current admitted source pass, never a speculative chain.
 */
export function selectProcessingSources(rows, itemRows, training, rules, definitions = {}, access = {}, ordinaryInput) {
  const items = new Map();
  for (let i = 0; i < itemRows.length; i++) items.set(itemRows[i].name, itemRows[i]);
  const eligible = new Set(), candidates = new Set(), conditional = new Set(), multi = new Set(), groups = new Map(), effectiveLevels = {}, diagnostics = [], sourceExclusions = {};
  const activeById = new Map();
  let hasDuplicateRowIds = false;
  const seenRowIds = new Set();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i];
    if (seenRowIds.has(row.id)) hasDuplicateRowIds = true;
    else seenRowIds.add(row.id);
    if (row.status === 'available' || row.personalCompleted || activeById.has(row.id)) activeById.set(row.id, row);
  }
  let allById;
  const rowById = id => {
    const found = activeById.get(id);
    if (found !== undefined) return found;
    if (!allById) {
      allById = new Map();
      for (let i = 0; i < rows.length; i++) allById.set(rows[i].id, rows[i]);
    }
    return allById.get(id);
  };
  const sourceRow = source => rowById(source.taskId);
  const boostingOn = enabled(rules, 'Boosting');
  const farmingPrimaryOn = enabled(rules, 'Farming Primary');
  const multiStepOn = enabled(rules, 'Multi Step Processing');
  const level = row => effectiveLevels[row.id] ??= boostingOn && !row.record?.NoBoost ? processingLevel(row, rules, definitions, items, access) : Math.max(1, Number(row.level ?? row.record?.Level ?? 1));
  // A star on a nonskill SOURCE name marks an independent gathering route.
  // Only unstarred nonskill sources expand through their declared inputs
  // (worker:4848,4902); this is distinct from a star on the consuming item.
  const expandedNonskill = source => source.category === 'Nonskill' && !String(source.name ?? sourceRow(source)?.rawLabel ?? '').includes('*');
  const acceptedRoot = source => source.processingMode !== 'multi' && !expandedNonskill(source) && (source.category !== 'Farming' || farmingPrimaryOn || list(sourceRow(source)?.record.Category).includes('Token'))
    && (!processingSkills.has(source.category) || multiStepOn);
  const aliases = definitions.codeItems?.itemsPlus ?? {};
  const expandCache = new Map();
  let aliasLowerMap;
  const expand = token => {
    let cached = expandCache.get(token);
    if (cached !== undefined) return cached;
    const key = typeof token === 'string' && !token.includes('*') ? token : clean(token);
    if (!key.includes('[+]')) {
      cached = list(aliases[key] ?? key);
    } else {
      const match = /^(.*\[\+\])(?:x\d+)?$/.exec(key);
      const alias = match?.[1] ?? key;
      let alternatives = aliases[alias];
      if (match && alternatives === undefined) {
        if (!aliasLowerMap) {
          aliasLowerMap = new Map();
          for (const name of Object.keys(aliases)) {
            const lower = name.toLowerCase();
            aliasLowerMap.set(lower, aliasLowerMap.has(lower) ? null : aliases[name]);
          }
        }
        const hit = aliasLowerMap.get(alias.toLowerCase());
        if (hit != null) alternatives = hit;
      }
      cached = list(alternatives ?? key);
    }
    expandCache.set(token, cached);
    return cached;
  };
  const ordinary = ordinaryInput ?? ((row, name) => (items.get(name)?.sources ?? []).some(source => source.processingMode !== 'multi'));
  const ordinaryIngredients = row => {
    const reqItems = list(row.record?.Items);
    for (let i = 0; i < reqItems.length; i++) {
      const token = reqItems[i];
      const cleaned = typeof token === 'string' && !token.includes('*') ? token : clean(token);
      const count = cleaned.includes('[+]x') ? Number(/\[\+\]x(\d+)$/.exec(cleaned)?.[1] ?? 1) : 1;
      const expanded = expand(token);
      if (count <= 1) {
        let found = false;
        for (let j = 0; j < expanded.length; j++) if (ordinary(row, expanded[j])) { found = true; break; }
        if (!found) return false;
      } else {
        const hits = new Set();
        for (let j = 0; j < expanded.length; j++) if (ordinary(row, expanded[j])) { hits.add(expanded[j]); if (hits.size >= count) break; }
        if (hits.size < count) return false;
      }
    }
    return true;
  };
  const hasAcceptedRootCache = new Map();
  const itemHasAcceptedRoot = name => {
    let hit = hasAcceptedRootCache.get(name);
    if (hit === undefined) {
      const sources = items.get(name)?.sources ?? [];
      hit = sources.some(acceptedRoot);
      hasAcceptedRootCache.set(name, hit);
    }
    return hit;
  };
  function rootInputs(name, row, visiting = new Set()) {
    if (visiting.has(name)) return [];
    if (itemHasAcceptedRoot(name)) return [name];
    const sources = items.get(name)?.sources ?? [];
    const expanded = [];
    for (let i = 0; i < sources.length; i++) {
      const source = sources[i];
      if (!expandedNonskill(source)) continue;
      const producer = sourceRow(source);
      if (!producer) {
        eligible.add(row.id);
        diagnostics.push({ kind: 'unsupported-processing-presentation', taskId: row.id, detail: 'The source for this non-skill ingredient is kept as recorded; its original ingredients are unknown.' });
      } else {
        const nextVisiting = new Set(visiting);
        nextVisiting.add(name);
        for (const token of list(producer.record?.Items)) for (const input of expand(token)) expanded.push(...rootInputs(input, row, nextVisiting));
      }
    }
    return expanded;
  }
  const tools = definitions.codeItems?.tools;
  const magicTools = definitions.codeItems?.magicTools;
  for (const row of rows) {
    if (row.personalCompleted && row.status !== 'unsupported') { eligible.add(row.id); continue; }
    if (row.status !== 'available') continue;
    // One duplicate is sufficient evidence. Preserve the gate's short-circuit
    // rather than scanning every output to build an exhaustive explanation.
    let duplicate;
    if (row.record?.NoXp && list(row.record.Output).some(name => {
      if (!(items.get(name)?.sources ?? []).some(source => source.taskId !== row.id && source.processingMode !== 'multi')) return false;
      duplicate = name; return true;
    })) {
      sourceExclusions[row.id] = { kind: 'no-xp-duplicate-output', items: [duplicate],
        detail: `This no-XP recipe duplicates ${duplicate}, already available from an independent source. The current duplicate-output rule excludes all of this recipe’s outputs from supplies and training.` };
      continue;
    }
    // One independent ingredient cannot turn a conditional ingredient into
    // ordinary supplies. Otherwise a winning bowstring/thread group admits
    // the finished product, raises its skill frontier and admits its own
    // previously excluded intermediate producer on the next replay.
    const recipe = isProcessingRecipe(row, definitions);
    const sourceTask = recipe || (!!row.record?.NoXp && list(row.record.Output).length > 0);
    if (sourceTask && !ordinaryIngredients(row)) {
      candidates.add(row.id);
      conditional.add(row.id);
      continue;
    }
    if (!recipe) { eligible.add(row.id); continue; }
    const data = row.record ?? {};
    if (data.Tasks && Object.keys(data.Tasks).some(name => name.includes('--'))) {
      eligible.add(row.id);
      diagnostics.push({ kind: 'unsupported-processing-source', taskId: row.id, detail: 'Required highest-task linking retains its declared recipe without input ranking.' });
      continue;
    }
    for (const token of list(data.Items)) {
      const expanded = expand(token);
      for (let ei = 0; ei < expanded.length; ei++) {
        const name = expanded[ei];
        if (tools?.[name] || row.category === 'Magic' && magicTools?.[name]) continue;
        const sources = items.get(name)?.sources;
        if (!sources?.length) continue;
        const roots = rootInputs(name, row);
        for (let ri = 0; ri < roots.length; ri++) {
          const root = roots[ri];
          if (tools?.[root] || row.category === 'Magic' && magicTools?.[root]) continue;
          const groupKey = `${row.category}\u0000${root}`;
          let group = groups.get(groupKey);
          if (!group) { group = [row]; groups.set(groupKey, group); }
          else if (!group.includes(row)) group.push(row);
          candidates.add(row.id);
        }
        if (!roots.length && !data['Not Processing'] && sources.some(source => source.processingMode !== 'multi' && source.category !== 'Nonskill')) multi.add(row.id);
      }
    }
  }
  const priority = row => Number.isFinite(Number(row.record?.Priority)) ? Number(row.record.Priority) : Infinity;
  const primary = row => !!row.record?.Primary && (row.processingPrimary ?? row.primaryMethod) !== false;
  let byKey;
  const rowByKey = key => {
    if (!byKey) {
      byKey = new Map();
      const candidateLabels = new Set();
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (eligible.has(row.id) || candidates.has(row.id) || multi.has(row.id)) candidateLabels.add(row.rawLabel);
      }
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        if (candidateLabels.has(row.rawLabel)) byKey.set(`${row.category}\u0000${row.rawLabel}`, row);
      }
    }
    return byKey.get(key);
  };
  // The upstream promotion pass intentionally checks exact task keys in its
  // selected set (worker:2275,2332). Alias resolution establishes catalogue
  // availability earlier, but does not grant this later frontier promotion.
  const promotionDependencies = row => {
    const tasks = row.record?.Tasks;
    if (!tasks) return true;
    for (const label in tasks) {
      if (!Object.hasOwn(tasks, label)) continue;
      if (!eligible.has(rowByKey(`${tasks[label]}\u0000${label}`)?.id)) return false;
    }
    return true;
  };
  const highestLevel = enabled(rules, 'Highest Level');
  const groupWinners = highestLevel ? null : [];
  for (const [groupKey, group] of groups.entries()) {
    if (highestLevel) { for (const row of group) eligible.add(row.id); continue; }
    let winner;
    for (const row of group) {
      // Hiding intermediate goals is a presentation preference. Their sources
      // still prove a usable next step (for example unfired bowl -> bowl).
      if (row.record?.NeverShow) continue;
      if (!winner || level(row) < level(winner) || level(row) === level(winner) && !primary(winner) && priority(row) < priority(winner)) winner = row;
    }
    if (winner) { eligible.add(winner.id); groupWinners.push([groupKey, winner.id, level(winner)]); }
  }
  const frontier = new Map();
  if (!hasDuplicateRowIds) {
    for (const id of eligible) {
      const row = activeById.get(id);
      if (row && processingSkills.has(row.category) && !milestone(row)) frontier.set(row.category, Math.max(frontier.get(row.category) ?? 0, level(row)));
    }
  } else {
    for (const row of rows) if (eligible.has(row.id) && processingSkills.has(row.category) && !milestone(row)) frontier.set(row.category, Math.max(frontier.get(row.category) ?? 0, level(row)));
  }
  for (const [skill, data] of Object.entries(training ?? {})) {
    const personal = Math.max(Number(data.passiveLevel ?? 1), Number(data.observedCapabilityLevel ?? 1));
    if (frontier.has(skill)) frontier.set(skill, Math.max(frontier.get(skill), personal));
  }
  for (const id of candidates) {
    const row = rowById(id);
    if (!conditional.has(id) && level(row) <= (frontier.get(row.category) ?? 0) && promotionDependencies(row)) eligible.add(id);
  }
  const multiFrontier = new Map();
  if (!hasDuplicateRowIds) {
    for (const id of eligible) {
      const row = activeById.get(id);
      if (row && processingSkills.has(row.category) && !milestone(row)) multiFrontier.set(row.category,
        Math.max(multiFrontier.get(row.category) ?? 0, Number(row.level ?? 1), Number(training?.[row.category]?.passiveLevel ?? 1)));
    }
  } else {
    for (const row of rows) if (eligible.has(row.id) && processingSkills.has(row.category) && !milestone(row)) multiFrontier.set(row.category,
      Math.max(multiFrontier.get(row.category) ?? 0, Number(row.level ?? 1), Number(training?.[row.category]?.passiveLevel ?? 1)));
  }
  for (const id of multi) {
    const row = rowById(id);
    if (Number(row.level ?? 1) <= (multiFrontier.get(row.category) ?? 0) && promotionDependencies(row)) eligible.add(id);
  }
  const multiTaskIds = enabled(rules, 'Multi Step Processing') ? [...candidates].filter(id => !eligible.has(id)
    && (training?.[rowById(id).category]?.primary || training?.[rowById(id).category]?.manualPrimary)) : [];
  const result = { eligibleTaskIds: [...eligible], multiTaskIds, effectiveLevels, diagnostics, sourceExclusions };
  Object.defineProperties(result, {
    conditionalTaskIds: { value: [...conditional].sort() },
    groupMembers: { value: [...groups.entries()].map(([key, list]) => `${key}=${list.map(row => row.id).join(',')}`).sort() },
    groupWinners: { value: groupWinners ? groupWinners.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0) : null },
  });
  return result;
}
