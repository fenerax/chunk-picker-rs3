// Compiles the engine's own prepared task tables (createCompiledTaskEngine
// retentionRoots) into a rule-agnostic, state-agnostic flat pack: a monotone
// AND / OR / k-of-n gate graph plus bind-time literals, numeric thresholds,
// item/edge CSR tables and processing-selection rows.
//
// Semantics follow app/tasks/engine.mjs evaluatePass/check/materialize/
// updateSkills/updatePoints and app/tasks/processing.mjs. The per-evaluation
// access pipeline (state-compiler.mjs), monster restriction, produced
// objects, base item sources (sources-compiler.mjs), the own-origin
// obligation, Boosting and Multi Step Processing are compiled into the graph,
// so a solve binds only raw state literals (state-bind.mjs). Scoped-out
// personal inputs (completions, slayer locks, observed levels, boss unlocks,
// backlogs, transport, overrides) are asserted absent by the binder.
import { bossGearCatalogue, gateGearRequirement, GEAR_PIECES } from '../../tasks/boss-gates.mjs';
import { bossGates as bossGateData } from '../../data/boss-gates.mjs';
import { datasetValue } from '../../dataset-runtime.mjs';
import { isProcessingRecipe, isProcessingSourceTask, processingSkills } from '../../tasks/processing.mjs';
import { parseDropRate, composeDropRates } from '../../tasks/rates.mjs';
import { itemMembershipBlocker } from '../../tasks/membership.mjs';
import { sourceMembershipBlocker } from '../../data/source-membership.mjs';
import { FUTURE_SLAYER_UNLOCKS_RULE } from '../../data/slayer-unlock-gates.mjs';
import { portSkills } from '../../data/port-skills.mjs';
import { combatLevelFromSkills } from '../../core/combat-level.mjs';
import { unlockLabel } from '../../data/travel-reward-gates.mjs';
import { writePack, DIMS, ITEM_VARIANTS, IV, LK, POINTS, TF, RF, EF } from './pack-format.mjs';
import { createBuilder } from './gates.mjs';
import { compactGraph } from './graph-compact.mjs';
import { prepareStateLayer, compileStateLayer } from './state-compiler.mjs';
import { compileBaseSources } from './sources-compiler.mjs';
import { F as TF_FIELD } from './transport-tables.mjs';
import { encodeTransport, COND_KEYS, REN } from './transport-pack.mjs';

const array = value => value == null ? [] : Array.isArray(value) ? value : [value];
const keyOf = (category, label) => `${category}\u0000${label}`;
const clean = value => String(value).replace(/\*/g, '');
const SECTION_RE = /^\d+-\d+$/;

export function compilePack(roots, { skillCaps, f2pCap, worldChunks = [], maxMembers = 5, transportCatalogue = null } = {}) {
  if (!skillCaps || typeof f2pCap !== 'function') throw new TypeError('compilePack needs the engine skill caps.');
  const PROCESSING = datasetValue('app/tasks/engine.mjs#PROCESSING');
  const MONSTER_TRAINING = datasetValue('app/tasks/engine.mjs#MONSTER_TRAINING');
  const MAYBE_PRIMARY = datasetValue('app/tasks/engine.mjs#MAYBE_PRIMARY');
  const PRESENTATION_RULES = datasetValue('app/tasks/engine.mjs#PRESENTATION_RULES');

  const { definitions, compiled, byKey, byId, usefulGates, nexusDestinations, slayerGates, slayerEntranceTasks,
    outputGates, processingTasks, processingRowsForDiscovery, primarySkillTasks, pointTasks, unsupportedTasks, accessIndex, producers } = roots;
  const code = definitions.codeItems ?? {};
  const T = compiled.length;
  const skills = Object.keys(skillCaps), S = skills.length, skillIndex = new Map(skills.map((s, i) => [s, i]));

  // ---- interning -----------------------------------------------------------
  const interner = () => { const ids = new Map(), names = []; return { id(name) { let id = ids.get(name); if (id === undefined) { id = names.length; ids.set(name, id); names.push(name); } return id; }, get: name => ids.get(name), names }; };
  const items = interner(), locations = interner(), entities = interner(), clues = interner(), probs = interner(), categories = interner();
  const triples = interner();            // `${kind}\0${entity}\0${location}`
  const rules = interner();              // JSON [name, fallback|null]
  const ruleId = (name, fallback) => rules.id(JSON.stringify([name, fallback === undefined ? null : fallback]));
  for (const s of skills) categories.id(s);

  // ---- gate builder (gates.mjs) -----------------------------------------
  const builder = createBuilder();
  const { need, kids, effect, raw, FALSE, TRUE, litGate, litKind, litArg, lit, and, or, kofn, placeholder, setAnd, setOr, mode } = builder;
  const rule = (name, fallback) => lit(LK.RULE, ruleId(name, fallback));
  const notRule = (name, fallback) => lit(LK.NOT_RULE, ruleId(name, fallback));
  // Raw rule comparisons used by the reference's access and source collection.
  const rawRules = interner();
  const rawRule = (name, value, negate = false) => lit(LK.RAWRULE, rawRules.id(JSON.stringify([name, value, negate])));
  // Personal controls (state-bind.mjs bindControl): arg -> names.controls descriptor.
  const controls = interner();
  const control = (...descriptor) => lit(LK.CONTROL, controls.id(JSON.stringify(descriptor)));
  // Source backlogs (access.mjs backloggedSources): true while the focused member has not backlogged name.
  const sourceOpen = (kind, name) => control('source-open', kind, name);

  // Numeric thresholds: vars 0..S-1 levels, S..2S-1 passive, 2S.. points.
  const VARS = 2 * S + POINTS.length;
  const thresholds = Array.from({ length: VARS }, () => new Map());
  const thresh = (v, value) => { let g = thresholds[v].get(value); if (g === undefined) { g = raw(1); thresholds[v].set(value, g); } return g; };
  const levelAtLeast = (skill, value) => value <= 1 ? TRUE : thresh(skillIndex.get(skill), value);
  const passiveAtLeast = (skill, value) => value <= 1 ? TRUE : thresh(S + skillIndex.get(skill), value);
  const pointAtLeast = (name, value) => thresh(2 * S + POINTS.indexOf(name), value);
  const capBits = (skill, required, allowVirtual) => {
    // check(): blocked when required > caps && !(Allow Virtual && !f2p && required <= 120)
    const okF2P = required <= Math.min(skillCaps[skill], f2pCap(skill));
    const okMem = required <= skillCaps[skill] || (allowVirtual && required <= 120);
    return (okF2P ? 1 : 0) | (okMem ? 2 : 0);
  };

  // ---- task gates (pre-allocated: dependencies may point forward) ----------
  const taskReady = new Int32Array(T), taskValid = new Int32Array(T);
  for (let t = 0; t < T; t++) { taskReady[t] = placeholder(); }
  for (let t = 0; t < T; t++) { taskValid[t] = raw(1, [], (1 << 24) | t); }
  const validOfKey = key => { const target = byKey.get(key); return target ? taskValid[target.order] : FALSE; };
  // completedTask(task): a recorded personal completion of a supported task.
  const completedOf = task => unsupportedTasks.has(task) ? FALSE : lit(LK.COMPLETED, task.order);

  // ---- state layer: access, territory, resources -----------------------------
  const stageGates = {}, stageRanges = [['pre', 0, need.length]];   // [name, firstGate, endGate): profiling attribution
  let stageMark = need.length;
  const stage = name => { stageGates[name] = (stageGates[name] ?? 0) + need.length - stageMark; stageRanges.push([name, stageMark, need.length]); stageMark = need.length; };
  const L = prepareStateLayer(roots, worldChunks, { transportCatalogue });
  const layer = compileStateLayer(builder, L, { task: validOfKey, maxMembers, rawRule, control, sourceOpen });
  const { shared, own, cond } = layer;
  stage('access');
  // Automatic baseline facts read item sources of the route atoms' items and Coins.
  const TK = layer.T;
  for (const [field, key] of TK.atoms) if (field === TF_FIELD.ITEMS) items.id(key);
  items.id('Coins');
  const memoize = fn => { const cache = new Map(); return key => { let g = cache.get(key); if (g === undefined) { g = fn(key); cache.set(key, g); } return g; }; };
  // Monster restriction (restrictGatedBosses + restrictSlayerMonsters). A boss
  // gate (boss-gates.mjs evaluateBossGate) opens by the focused member's manual
  // unlock, or (unless locked) by its observed levels (bound literals) and the
  // best gettable tier gear: some style class whose every piece has an
  // obtainable item (engine gateItem) of at least the required tier.
  const bossGateOf = new Map();
  bossGateData.forEach((gate, k) => { for (const name of gate.monsters) bossGateOf.set(name, k); });
  const gearCatalogue = bossGearCatalogue(definitions.equipment);
  const gearTiers = bossGateData.map(gate => gateGearRequirement(gate)).filter(Boolean).flatMap(req => GEAR_PIECES.map(piece => req.tiers[piece]));
  const gearItems = gearTiers.length ? gearCatalogue.filter(item => item.tier >= Math.min(...gearTiers)) : [];
  const gateItem = memoize(name => and([ordinary(name), mode((!itemMembershipBlocker(name, true, definitions) && definitions.equipment?.[name]?.members !== true ? 1 : 0)
    | (!itemMembershipBlocker(name, false, definitions) ? 2 : 0))]));
  const bossOpen = memoize(k => {
    const gate = bossGateData[k], manual = control('boss-manual', gate.id);
    if (gate.locked !== undefined) return manual;
    const requirement = gateGearRequirement(gate);
    const gear = requirement ? or(requirement.classes.map(kind => and(GEAR_PIECES.map(piece => or(gearItems
      .filter(item => item.piece === piece && (item.any || item.kind === kind) && item.tier >= requirement.tiers[piece]).map(item => gateItem(item.name))))))) : TRUE;
    return or([manual, and([control('boss-levels', gate.id), gear])]);
  });
  const slayerMonsters = definitions.slayerMonsters ?? {};
  const monsterOk = memoize(name => and([bossGateOf.has(name) ? bossOpen(bossGateOf.get(name)) : TRUE, slayerOk(name)]));
  const slayerOk = memoize(name => {
    if (!Object.hasOwn(slayerMonsters, name)) return TRUE;
    const required = Number(slayerMonsters[name]);
    if (!Number.isFinite(required)) return FALSE;
    return and([mode(capBits('Slayer', required, false)), needLevel('Slayer', required, { record: {}, rawLabel: `Kill X ~|${name}|~` })]);
  });
  // Slayer lock (engine effectiveSlayerLock): the focused member's lock caps
  // Slayer at its level until slayerRelease fires; the gate's effect lifts the
  // solver's cap (refreshSlayerLevel). It fires on a reachable assignment target
  // (releaseForTargets over the boss-restricted shared monsters; the binder
  // checks the target list and level) or a Slayer primary method (added with
  // the training seeds). restrictSlayerMonsters keeps the unlocked cap (slayerOk).
  const slayerSkill = skillIndex.get('Slayer');
  if (slayerSkill === undefined) throw new Error('assertScope: no Slayer skill');
  const slayerRelease = raw(1, [], (3 << 24) | slayerSkill), slayerReleases = [];
  const slayerFree = control('slayer-free');
  // check() caps: Slayer above the lock level needs the release.
  const capGate = (skill, required, allowVirtual) => skill !== 'Slayer' ? mode(capBits(skill, required, allowVirtual))
    : or([and([mode(capBits(skill, required, false)), or([control('slayer-within', String(required)), slayerRelease])]), allowVirtual && required <= 120 ? mode(2) : FALSE]);
  const isSlayerAssignment = task => task.category === 'Slayer' && /Receive a slayer assignment from |Reaper assignment/i.test(task.rawLabel);
  // items.has('Slayer points'): an ordinary source or a Multi Step one (filled with the multi publications).
  const slayerPointsMulti = placeholder();
  // Produced objects (materialize 'Output Object'): placeholders filled after the edges.
  const objectProducers = new Map();
  for (const task of compiled) for (const name of array(task.record['Output Object'])) if (typeof name === 'string') for (const object of code.objectsPlus?.[name] ?? [name]) {
    if (!objectProducers.has(object)) objectProducers.set(object, []);
    if (!objectProducers.get(object).includes(task)) objectProducers.get(object).push(task);
  }
  const produced = new Map();   // 's'|'o' \0 object [\0 location] -> placeholder
  const producedGate = key => { let g = produced.get(key); if (g === undefined) { g = placeholder(); produced.set(key, g); } return g; };
  const factSet = (facts, prefix) => {
    const monster = memoize(name => and([facts.entity('Monster', name), monsterOk(name)]));
    let any;
    const entity = (kind, name) => kind === 'Monster' ? monster(name)
      : kind === 'Object' && objectProducers.has(name) ? or([facts.entity(kind, name), producedGate(`${prefix}\u0000${name}`)]) : facts.entity(kind, name);
    const triple = (kind, name, location) => {
      const key = `${kind}\u0000${name}\u0000${location}`;
      return kind === 'Object' && objectProducers.get(name)?.some(task => array(task.record.Chunks).includes(location))
        ? or([facts.triple(key), producedGate(`${prefix}\u0000${name}\u0000${location}`)]) : facts.triple(key);
    };
    return { ...facts, monster, anyMonster: () => any ??= or(facts.monsterNames().map(monster)), entity, triple };
  };
  const S_ = factSet(shared, 's'), O_ = factSet(own, 'o');
  const availableLocation = name => shared.location(name);
  const FIELD_KIND = { objects: 'Object', npcs: 'NPC', shops: 'Shop', spawns: 'Spawn', monsters: 'Monster' };
  const accessKind = { areas: name => shared.area(name), monsters: name => S_.entity('Monster', name), npcs: name => S_.entity('NPC', name),
    objects: name => S_.entity('Object', name), shops: name => S_.entity('Shop', name) };

  // ---- Boosting (engine boost / needBlocked, processingLevel) ----------------
  const boostItems = code.boostItems ?? {};
  for (const options of Object.values(boostItems)) for (const name of Object.keys(options)) {
    const [, field = 'items'] = name.split('~');
    if (field !== 'items' && !FIELD_KIND[field]) throw new Error(`assertScope: boost field ${field}`);
  }
  const boosting = rule('Boosting', false);
  const boostOptions = (skill, task) => {
    // { options: [{ gate, amount: number | [percent, addition] }], saw: Crystal saw (+3) gate }
    if (task.record.NoBoost) return { options: [], saw: FALSE };
    const options = [];
    let saw = FALSE;
    for (const [name, amount] of Object.entries(boostItems[skill] ?? {})) {
      if (code.boostTaskBans?.[skill]?.[task.rawLabel]?.includes(name)) continue;
      const [itemName, field = 'items'] = name.split('~');
      const gate = field === 'items' ? ordinary(itemName) : S_.entity(FIELD_KIND[field], itemName);
      if (itemName === 'Crystal saw') { if (skill === 'Construction' && task.record.Items?.includes?.('Saw[+]')) saw = or([saw, gate]); continue; }
      if (typeof amount === 'number') options.push({ gate, amount });
      else if (/^\d+(?:\.\d+)?%\+\d+$/.test(amount)) options.push({ gate, amount: amount.split('%+').map(Number) });
    }
    return { options, saw };
  };
  const boostAt = (amount, level) => typeof amount === 'number' ? amount : Math.floor(level * amount[0] / 100 + amount[1]);
  const sawCases = saw => [[TRUE, 0], ...(saw !== FALSE ? [[saw, 3]] : [])];
  // needBlocked: levels + boost(skill, task) >= required (boost of the current level).
  const needLevelMemo = new Map();
  function needLevel(skill, required, task) {
    const { options, saw } = boostOptions(skill, task);
    if (!options.length && saw === FALSE) return levelAtLeast(skill, required);
    const key = `${skill}\u0000${required}\u0000${task.record.NoBoost ? 1 : 0}\u0000${saw}\u0000${code.boostTaskBans?.[skill]?.[task.rawLabel] ? task.rawLabel : ''}`;
    if (needLevelMemo.has(key)) return needLevelMemo.get(key);
    const minLevel = (amount, target) => { for (let level = 1; level < target; level++) if (level + boostAt(amount, level) >= target) return level; return target; };
    const alternatives = [];
    for (const [sawGate, extra] of sawCases(saw)) {
      if (extra) alternatives.push(and([sawGate, levelAtLeast(skill, required - extra)]));
      for (const option of options) alternatives.push(and([sawGate, option.gate, levelAtLeast(skill, minLevel(option.amount, required - extra))]));
    }
    const g = or([levelAtLeast(skill, required), and([boosting, or(alternatives)])]);
    needLevelMemo.set(key, g);
    return g;
  }
  // Primary seed: task.level <= passive + boost(skill, task) (boost of the current level).
  function seedLevel(skill, target, task) {
    const { options, saw } = boostOptions(skill, task);
    const alternatives = [];
    for (const [sawGate, extra] of sawCases(saw)) {
      if (extra) alternatives.push(and([sawGate, passiveAtLeast(skill, target - extra)]));
      for (const option of options) {
        if (typeof option.amount === 'number') { alternatives.push(and([sawGate, option.gate, passiveAtLeast(skill, target - extra - option.amount)])); continue; }
        let last = -1;
        for (let level = 1; level <= 120; level++) {
          const b = boostAt(option.amount, level);
          if (b === last) continue;
          last = b;
          alternatives.push(and([sawGate, option.gate, levelAtLeast(skill, level), passiveAtLeast(skill, target - extra - b)]));
          if (target - extra - b <= 1) break;
        }
      }
    }
    return or([passiveAtLeast(skill, target), and([boosting, or(alternatives)])]);
  }
  // processingLevel: static (gate, amount) pairs; the solver takes the best fired.
  const rowBoostPairs = task => {
    const { options, saw } = boostOptions(task.category, task), requirement = Number(task.level ?? task.record.Level ?? 1), pairs = [];
    const amountOf = amount => { if (typeof amount === 'number') return amount; const first = Math.floor(requirement * amount[0] / 100 + amount[1]); return Math.floor((requirement - first) * amount[0] / 100 + amount[1]); };
    for (const option of options) pairs.push([and([boosting, option.gate]), amountOf(option.amount)]);
    if (saw !== FALSE) { pairs.push([and([boosting, saw]), 3]); for (const option of options) pairs.push([and([boosting, saw, option.gate]), amountOf(option.amount) + 3]); }
    return pairs.filter(([g, amount]) => g !== FALSE && amount > 0);
  };
  const trainedGate = new Int32Array(S);
  for (let s = 0; s < S; s++) trainedGate[s] = raw(1, [], (2 << 24) | s);

  // ---- item fact gates -----------------------------------------------------
  const itemGate = [];   // flat I * ITEM_VARIANTS, grown lazily
  const variant = (name, v) => {
    const i = items.id(name), at = i * ITEM_VARIANTS + v;
    while (itemGate.length < (i + 1) * ITEM_VARIANTS) itemGate.push(-1);
    if (itemGate[at] < 0) itemGate[at] = placeholder();
    return itemGate[at];
  };
  // Witness watchers fed by base sources (binder) and by edges (compile time).
  const watchers = new Map();   // key -> { item, kind: 'chan'|'allowed', arg, ord, nc }
  const allowedLists = interner();
  const watcher = (name, kind, arg) => {
    const key = `${kind}\0${name}\0${JSON.stringify(arg)}`;
    let w = watchers.get(key);
    if (!w) { w = { item: items.id(name), name, kind, arg, ord: placeholder(), nc: placeholder() }; watchers.set(key, w); }
    return w;
  };
  const xcCache = new Map();
  const crafted = (ordGate, ncGate) => {
    // excludeCrafted is static && !Wield Crafted Items: wield ? ORD : NC (NC implies ORD).
    const key = `${ordGate}:${ncGate}`;
    let g = xcCache.get(key);
    if (g === undefined) { g = or([and([rule('Wield Crafted Items', false), ordGate]), ncGate]); xcCache.set(key, g); }
    return g;
  };
  const equipment = definitions.equipment ?? {};
  // Multi Step Processing supplies (materialize(task, true)): per (item, consumer
  // level) the OR of multi publications whose producerLevel <= consumer level;
  // `nc` drops PROCESSING-category producers (excludeCrafted). Filled after edges.
  const multiAt = new Map();   // `${item}\0${level}` -> { item, level, ord, nc }
  const multiGate = (name, level) => {
    const key = `${name}\u0000${level}`;
    let m = multiAt.get(key);
    if (!m) { m = { name, level, ord: placeholder(), nc: placeholder() }; multiAt.set(key, m); }
    return m;
  };
  const multiStep = rule('Multi Step Processing', false);
  const multiCensus = { atoms: 0, allowedWatchersSkipped: 0 };
  // excludeMulti: ordinaryProcessingInput (matchesItemSources(..., excludeMulti = true)).
  function itemAtom(name, record, category, excludeMulti = false) {
    const excludeCrafted = !record?.['Not Equip'] && (MONSTER_TRAINING.has(category) || category === 'Ranged' || category === 'Summoning'
      || category === 'Necromancy' || (category === 'Prayer' && !(array(record?.Output).length > 0 && !equipment[name]))
      || Boolean(record?.Category?.includes('BIS Skilling')));
    const pick = (ord, nc) => excludeCrafted ? crafted(ord, nc) : ord;
    // matchesItemSources allowMulti: Multi Step on, consumer not Extra/Nonskill/training, Level >= producerLevel.
    const allowMulti = !(category === 'Extra' || category === 'Nonskill' || (MONSTER_TRAINING.has(category) || category === 'Ranged'
      || category === 'Prayer' || category === 'Summoning' || category === 'Necromancy') && !record?.['Not Equip']);
    let multi = FALSE;
    if (allowMulti && !excludeMulti) { const m = multiGate(name, Number(record?.Level ?? 1)); multi = and([multiStep, pick(m.ord, m.nc)]); multiCensus.atoms++; }
    const witnesses = [];
    // Multi sources are 'task' sources: non-shop, channel 'task', allowed by label (not compiled: counted).
    if (record?.NonShop) witnesses.push(or([pick(variant(name, IV.NS_ORD), variant(name, IV.NS_NC)), multi]));
    if (record?.AllowedSources) { const w = watcher(name, 'allowed', record.AllowedSources); allowedLists.id(JSON.stringify(record.AllowedSources)); witnesses.push(pick(w.ord, w.nc)); if (multi !== FALSE) multiCensus.allowedWatchersSkipped++; }
    if (record?.Source && array(record.Output).length === 0) { const w = watcher(name, 'chan', record.Source); witnesses.push(or([pick(w.ord, w.nc), 'task'.includes(record.Source) ? multi : FALSE])); }
    if (!witnesses.length) return or([pick(variant(name, IV.ORD), variant(name, IV.NC)), multi]);
    return and(witnesses);
  }
  const ordinary = name => variant(name, IV.ORD);
  // Boost items' ordinary gates must exist before edges link into them.
  for (const options of Object.values(boostItems)) for (const name of Object.keys(options)) { const [itemName, field = 'items'] = name.split('~'); if (field === 'items') ordinary(itemName); }
  for (const item of gearItems) ordinary(item.name);

  // ---- task conditions -----------------------------------------------------
  const primSel = new Int32Array(T).fill(-1), primElig = new Int32Array(T).fill(-1);
  const primarySelection = task => {
    // primaryEligible(task, true): Primary truthy, tag rules, every starred item has a primary source.
    if (primSel[task.order] >= 0) return primSel[task.order];
    let g;
    if (unsupportedTasks.has(task) || !task.record.Primary) g = FALSE;
    else g = and([task.tags.includes('Secondary Primary') ? rule('Secondary Primary', false) : TRUE,
      ...task.tags.filter(tag => MAYBE_PRIMARY.has(tag)).map(tag => rule(tag)),
      ...task.itemRequirements.filter(r => r.token.includes('*')).map(r => or((r.alternatives ?? [r.clean]).map(n => variant(n, IV.PRIM))))]);
    return primSel[task.order] = g;
  };
  const primaryEligible = task => {
    if (primElig[task.order] >= 0) return primElig[task.order];
    const sel = primarySelection(task);
    return primElig[task.order] = processingTasks.has(task) ? and([sel, or([lit(LK.ADMITTED, task.order), completedOf(task)])]) : sel;
  };
  const cannonSetup = compiled.find(task => task.category === 'Ranged' && unlockLabel(task.rawLabel) === 'Setup a dwarf multicannon');
  let cannonGate;
  const cannon = () => cannonGate ??= or([itemAtom('Dwarf multicannon', {}, 'Extra'), cannonSetup ? taskValid[cannonSetup.order] : FALSE,
    ...['Gold dwarf multicannon', 'Royale cannon', 'Royale dwarf multicannon', 'Dwarven siege engine'].map(name => variant(name, IV.NS_ORD))]);
  const usefulGate = kind => kind === 'balloon' ? availableLocation('11060')
    : kind === 'attunement' ? or(['9011', '14659'].map(availableLocation))
      : kind === 'nexus' ? and(nexusDestinations.map(clause => or(clause.locations.map(availableLocation))))
        : kind === 'cannon' ? cannon() : TRUE;
  const census = { requirementClauses: 0, requirementAtoms: 0, itemAtoms: 0, dependencyClauses: 0, dependencyAtoms: 0, needs: 0, staticFalse: 0 };

  const staticFalse = new Set();
  // sourceLocationBlocker over the shared access (check and materialize).
  const sourceLocationGates = new Map();
  const sourceLocationGate = task => {
    let g = sourceLocationGates.get(task);
    if (g === undefined) {
      g = and(task.sourceLocations.map(selector => {
        const kind = { Objects: 'Object', NPCs: 'NPC', Shops: 'Shop', Monsters: 'Monster' }[selector.field];
        return and([S_.entity(kind, selector.name), or(selector.locations.map(location => S_.triple(kind, selector.name, location)))]);
      }));
      sourceLocationGates.set(task, g);
    }
    return g;
  };
  function readyConditions(task) {
    const { record, category } = task, c = [];
    if (task.unknown.length || task.manualChecks.length || record.Categories || record.OutputVar || task.invalidRequirements.length
      || task.invalidDependencies.length || task.invalidCompletedDependencies.length || task.unsupportedCompletedDependencies.length) { census.staticFalse++; staticFalse.add(task); return [FALSE]; }
    if (record['Not F2P'] || task.membershipBlockers.length) c.push(mode(2));
    if (record['Not Skiller']) c.push(notRule('Skiller', false));
    for (const tag of task.tags) if (!PRESENTATION_RULES.has(tag) && !MAYBE_PRIMARY.has(tag)) c.push(rule(tag));
    if (task.level > 1 && task.tags.includes('InsidePOH Primary')) c.push(rule('InsidePOH', true));
    if (task.tags.includes('PortSkills')) c.push(and(portSkills.map(s => and([capGate(s, 90, false), levelAtLeast(s, 90)]))));
    // A locked Slayer earns no Slayer points: their shop and requirements wait for the release or another source.
    if (record.Shops?.includes('Slayer Rewards') || task.itemRequirements.some(req => (req.alternatives ?? [req.clean]).includes('Slayer points'))) {
      c.push(or([slayerFree, slayerRelease, ordinary('Slayer points'), slayerPointsMulti]));
    }
    const slayer = slayerGates.get(task);
    if (slayer) {
      const bypass = slayer.future ? and([rule('Permanent Unlockables'), rule(FUTURE_SLAYER_UNLOCKS_RULE)]) : FALSE;
      const entry = slayer.entrance;
      const entrance = entry ? and([control('area-unblocked', slayer.targets[0]), S_.entity('NPC', entry.npc),
        validOfKey(slayerEntranceTasks.get(entry.questTask)), levelAtLeast('Slayer', entry.slayer ?? 1)]) : FALSE;
      const has = name => itemAtom(name, record, category);
      const main = slayer.kind === 'items'
        ? and(slayer.targets.map(name => or([has(name), ...(slayer.itemAlternatives?.[name] ?? []).map(has)])))
        : or(slayer.targets.map(name => { const f = accessKind[slayer.kind]; if (!f) throw new Error(`slayer gate kind ${slayer.kind}`); return f(name); }));
      c.push(or([bypass, entrance, main]));
    }
    const useful = usefulGates.get(task);
    if (useful) c.push(usefulGate(useful));
    // Backlog (staticBlocked), PersonalQuestProgress, personal alternatives and
    // completedDependencies are bound per task from the focused member.
    c.push(lit(LK.PERSONAL, task.order));
    if (task.dialogueSupply) c.push(or(task.dialogueSupply.paymentAlternatives.map(clause => and(Object.keys(clause).map(name => itemAtom(name, record, category))))));
    c.push(sourceLocationGate(task));
    if (record.UnlocksArea) c.push(or([shared.area(task.rawLabel), shared.base(task.rawLabel), shared.possible(task.rawLabel)]));
    if (record.ConnectsSections) {
      const sections = array(record.Sections);
      c.push(and(sections.map(name => SECTION_RE.test(name) ? shared.base(name.split('-')[0]) : or([shared.area(name), shared.base(name)]))));
      c.push(or(sections.map(availableLocation)));
    }
    for (const requirement of task.requirements) {
      census.requirementClauses++;
      if (requirement.clean === 'Monster[+]') { c.push(S_.anyMonster()); continue; }
      if (requirement.alias && !requirement.alternatives) { c.push(FALSE); continue; }
      const has = name => {
        census.requirementAtoms++;
        const field = requirement.field;
        if (field === 'Chunks') return availableLocation(name);
        if (field === 'Items') { census.itemAtoms++; return itemAtom(name, record, category); }
        if (field === 'Mix') return or([S_.entity('NPC', name), S_.entity('Monster', name)]);
        if (field === 'Monsters' || field === 'Monster') return name === 'Monster[+]' ? S_.anyMonster() : S_.entity('Monster', name);
        if (FIELD_KIND[field.toLowerCase()]) return S_.entity(FIELD_KIND[field.toLowerCase()], name);
        return FALSE;
      };
      c.push(requirement.alternatives ? kofn(requirement.count, requirement.alternatives.map(has)) : has(requirement.clean));
    }
    for (const [skill, required] of task.needs) {
      census.needs++;
      if (typeof required !== 'number' || !Number.isFinite(required) || !skillCaps[skill]) { c.push(FALSE); continue; }
      c.push(and([capGate(skill, required, !!record['Allow Virtual']), needLevel(skill, required, task)]));
    }
    for (const dependency of task.dependencies) {
      census.dependencyClauses++;
      if (dependency.alias && !dependency.alternatives) { c.push(FALSE); continue; }
      if (dependency.allSelf) continue;
      const slayerQuest = category === 'Slayer' && dependency.category === 'Quest';
      const byTarget = new Map();
      for (const entry of dependency.resolved) {
        census.dependencyAtoms++;
        const always = dependency.relaxedAlways.has(entry.raw), any = dependency.relaxedAny.has(entry.raw);
        const relaxed = always && any ? TRUE : any ? rule('Show Diary Tasks Any', false) : always ? notRule('Show Diary Tasks Any', false) : FALSE;
        const hit = or([relaxed, !entry.target ? FALSE : slayerQuest ? completedOf(entry.target) : taskValid[entry.target.order]]);
        byTarget.set(entry.targetKey, [...(byTarget.get(entry.targetKey) ?? []), hit]);
      }
      const hits = dependency.count <= 1 ? [or([...byTarget.values()].flat())] : [...byTarget.values()].map(or);
      c.push(dependency.count <= 1 ? (dependency.count <= 0 ? TRUE : hits[0]) : kofn(dependency.count, hits));
    }
    for (const name of task.pointChecks) {
      const value = Number(record[name]);
      if (!Number.isNaN(value)) c.push(value <= 0 ? TRUE : pointAtLeast(name, value));
    }
    if (task.requirementAlternatives.length) c.push(or(task.requirementAlternatives.map(clause => and([
      ...clause.needs.map(([skill, required]) => skillCaps[skill] ? and([capGate(skill, required, false), levelAtLeast(skill, required)]) : FALSE),
      ...clause.points.map(([name, required]) => { const v = Number(required); return Number.isNaN(v) ? FALSE : v <= 0 ? TRUE : pointAtLeast(name, v); })]))));
    if (record.ClueTier) c.push(typeof record.ClueTier === 'string' ? shared.clue(record.ClueTier) : FALSE);
    return c;
  }
  for (const task of compiled) setAnd(taskReady[task.order], readyConditions(task));
  // ---- renewable-task closure inputs (deriveAutomaticTransport renewableSource) ----
  // Per producer task (Output present, not Quest/Diary/Achievement, not static
  // FALSE): available Items inputs (projectTaskSources: hasItem per alternative)
  // and the spatial check (some Objects/NPCs/Monsters/Shops requirement name with
  // non-empty access locations, sourceLocations-filtered). Built here so every
  // item atom / watcher / multi / produced placeholder exists before its filler.
  const SPATIAL_KIND = { Objects: 'Object', NPCs: 'NPC', Monsters: 'Monster', Shops: 'Shop' };
  const renewTasks = [];
  for (const task of compiled) {
    const { record, category } = task;
    if (staticFalse.has(task) || !array(record.Output).length || ['Quest', 'Diary', 'Achievement'].includes(category)) continue;
    const inputs = [];
    for (const requirement of task.requirements) if (requirement.field === 'Items' && !(requirement.alias && !requirement.alternatives))
      for (const name of requirement.alternatives ?? [requirement.clean]) inputs.push(items.id(name), itemAtom(name, record, category));
    const spatial = [];
    for (const field of Object.keys(SPATIAL_KIND)) {
      if (!record[field]?.length) continue;
      const kind = SPATIAL_KIND[field], options = [];
      for (const requirement of task.requirements) if (requirement.field === field) for (const name of requirement.alternatives ?? [requirement.clean]) {
        if (name === 'Monster[+]') continue;
        const entity = S_.entity(kind, name), selectors = task.sourceLocations.filter(sel => sel.field === field && sel.name === name);
        if (!selectors.length) { options.push(entity); continue; }
        const locations = selectors[0].locations.filter(location => selectors.every(sel => sel.locations.includes(location)));
        options.push(and([entity, or(locations.map(location => S_.triple(kind, name, location)))]));
      }
      spatial.push(or(options));
    }
    renewTasks.push({ task: task.order, flags: record.Items?.length ? REN.RECORD_ITEMS : 0, spatial: and(spatial), inputs });
  }
  // A recorded completion seeds validity (evaluatePass valid seeds).
  for (const task of compiled) setOr(taskValid[task.order], [and([taskReady[task.order], processingTasks.has(task) ? lit(LK.ADMITTED, task.order) : TRUE]), completedOf(task)]);
  // Final row status before outclassing: a valid task only reports its
  // membership blockers; otherwise check(task). Valid without readiness is
  // only a recorded completion, so availability = ready OR (completed AND
  // membership-allowed).
  const taskAvail = new Int32Array(T);
  for (const task of compiled) {
    const memberOk = !(task.record['Not F2P'] || task.membershipBlockers.length);
    taskAvail[task.order] = or([taskReady[task.order], and([completedOf(task), mode((memberOk ? 1 : 0) | 2)])]);
  }
  for (const task of processingRowsForDiscovery) primarySelection(task);
  for (const task of compiled) if (task.record.Primary) primarySelection(task);

  // ---- outputs (edges) -----------------------------------------------------
  const outputCache = new Map();
  function outputItems(task, output, path = [], probability = 1, ratesPath = []) {
    if (path.includes(output)) return [];
    const cacheKey = keyOf(task.category, output);
    if (!path.length && outputCache.has(cacheKey)) return outputCache.get(cacheKey);
    const table = definitions.skillItems?.[task.category]?.[output] ?? code.dropTables?.[output];
    if (!table) {
      if (typeof output !== 'string') return [];
      return [{ name: output, rated: ratesPath.length > 0, probability, tables: path }];
    }
    const result = [];
    for (const [item, rates] of Object.entries(table)) {
      const rows = typeof rates === 'string' ? [[rates.split('@')[1] ?? '1', rates.split('@')[0]]] : Object.entries(rates ?? {});
      for (const [, rate] of rows) result.push(...outputItems(task, item, [...path, output], composeDropRates(probability, parseDropRate(rate)), [...ratesPath, String(rate ?? '')]));
    }
    if (!path.length) outputCache.set(cacheKey, result);
    return result;
  }
  const itemMembers = new Map();
  const itemBlocked = name => { if (!itemMembers.has(name)) itemMembers.set(name, !!itemMembershipBlocker(name, true, definitions)); return itemMembers.get(name); };
  const tableMembers = new Map();
  const tableBlocked = (name, table) => { const k = `${name}\0${table}`; if (!tableMembers.has(k)) tableMembers.set(k, !!sourceMembershipBlocker('DropItem', name, true, table)); return tableMembers.get(k); };
  function outputGateCondition(name, task, kind) {
    const parts = [sourceOpen('items', name)];
    if (name === 'Slayer points' && isSlayerAssignment(task)) parts.push(or([slayerFree, slayerRelease]));
    for (const { source, requirements, effigies } of outputGates.get(name) ?? []) {
      if (source === undefined || source === task.rawLabel || source?.endsWith('-source') && task.rawLabel.toLowerCase().includes(source.slice(0, -7).toLowerCase())
        || source === '' && (kind === 'drop' || effigies && kind === 'task' && task.category === 'Slayer' && task.record.Source === 'drop')) {
        if (effigies) parts.push(rule('Ancient Effigies', true));
        const satisfies = value => value === undefined || value === true ? TRUE : Array.isArray(value) ? and(value.map(satisfies))
          : value && typeof value === 'object' ? and(Object.entries(value).map(([label, category]) => validOfKey(keyOf(category, label)))) : FALSE;
        parts.push(satisfies(requirements));
      }
    }
    return and(parts);
  }
  const edges = [];   // { task, item, kind, pub, flags }
  const pubTask = new Int32Array(T).fill(-1);
  const publishable = task => {
    if (pubTask[task.order] >= 0) return pubTask[task.order];
    const over = task.needs.some(([skill, level]) => typeof level === 'number' && level > f2pCap(skill));
    const f2pOk = !(task.record['Not F2P'] || task.membershipBlockers.length || over);
    // materialize: a completed task (valid without readiness) still needs a
    // payable dialogue supply and its source locations.
    return pubTask[task.order] = and([taskValid[task.order], unsupportedTasks.has(task) ? FALSE : TRUE, mode((f2pOk ? 1 : 0) | 2),
      task.dialogueSupply ? taskReady[task.order] : TRUE, sourceLocationGate(task)]);
  };
  const processingCategory = task => PROCESSING.has(task.category);
  const allowedMatch = (allowed, name) => allowed.includes(name);
  const linkEdge = (task, name, kind, staticGate, primGate) => {
    const pub = and([publishable(task), staticGate]);
    const i = items.id(name);
    const rejectedCrafted = kind === 'task' && processingCategory(task);
    const add = (v, g) => { const at = i * ITEM_VARIANTS + v; if (itemGate[at] >= 0) kids[itemGate[at]].push(g); };
    const nameGate = itemGate.length > i * ITEM_VARIANTS;
    if (nameGate) {
      add(IV.ORD, pub); add(IV.NS_ORD, pub);
      if (!rejectedCrafted) { add(IV.NC, pub); add(IV.NS_NC, pub); }
      if (kind === 'task' && itemGate[i * ITEM_VARIANTS + IV.PRIM] >= 0) add(IV.PRIM, and([pub, primaryEligible(task), primGate]));
    }
    for (const w of watchersByItem.get(i) ?? []) {
      const hit = w.kind === 'chan' ? kind.includes(w.arg) : allowedMatch(w.arg, task.rawLabel);
      if (!hit) continue;
      kids[w.ord].push(pub);
      if (!rejectedCrafted) kids[w.nc].push(pub);
    }
    let flags = 0;
    if (kind === 'reward') flags |= EF.REWARD;
    else {
      if (task.category === 'Nonskill' && !task.rawLabel.includes('*')) flags |= EF.EXPNS;
      if (task.category === 'Farming' && !array(task.record.Category).includes('Token')) flags |= EF.FARM_NOTOKEN;
      if (processingSkills.has(task.category)) flags |= EF.PROCSKILL;
      if (task.category === 'Nonskill') flags |= EF.NONSKILL;
    }
    edges.push({ task: task.order, item: i, kind, pub, flags, staticGate });
  };
  // Watchers must exist before edges link to them; selection inputs below
  // also allocate item ids. Allocate every row token's ordinary gate first.
  const rows = processingRowsForDiscovery;
  const expand = token => {
    const key = clean(token), match = /^(.*\[\+\])(?:x\d+)?$/.exec(key);
    const aliases = code.itemsPlus ?? {}, alias = match?.[1] ?? key;
    let alternatives = aliases[alias];
    if (match && alternatives === undefined) {
      const names = Object.keys(aliases).filter(name => name.toLowerCase() === alias.toLowerCase());
      if (names.length === 1) alternatives = aliases[names[0]];
    }
    return array(alternatives ?? key);
  };
  const rowTokens = rows.map(task => array(task.record.Items).map(token => {
    const count = Number(/\[\+\]x(\d+)$/.exec(clean(token))?.[1] ?? 1);
    const names = [...new Set(expand(token))];
    return { count, names: names.map(name => ({ item: items.id(name), tool: !!(code.tools?.[name] || task.category === 'Magic' && code.magicTools?.[name]), ord: itemAtom(name, task.record, task.category, true) })) };
  }));
  // Training seeds (allocate their item gates before edge linking).
  const trainedSeeds = Array.from({ length: S }, () => []);
  for (const skill of MONSTER_TRAINING) if (skillIndex.has(skill)) trainedSeeds[skillIndex.get(skill)].push(S_.anyMonster());
  const ammo = Object.keys(code.ammoTools ?? {}).map(name => and([
    name === 'No ammo' ? TRUE : or((code.itemsPlus?.[name] ?? [name]).map(ordinary)),
    or(Object.keys(code.ammoTools[name]).map(weapon => and([ordinary(weapon),
      passiveAtLeast('Ranged', Number(code.rangedItems?.[weapon] ?? equipment[weapon]?.requirements?.Ranged ?? 1))])))]));
  trainedSeeds[skillIndex.get('Ranged')].push(and([S_.anyMonster(), or(ammo)]));
  trainedSeeds[skillIndex.get('Prayer')].push(or(array(code.boneItems).map(ordinary)));
  for (const task of primarySkillTasks) {
    if (!skillCaps[task.category]) continue;
    const f2pOk = !(task.record['Not F2P'] || task.membershipBlockers.length);
    const seed = and([taskValid[task.order], mode((f2pOk ? 1 : 0) | 2), primaryEligible(task),
      task.category === 'Smithing' ? or([rule('Smithing by Smelting', false), S_.entity('Object', 'Anvil'), S_.entity('Object', 'Rusted anvil')]) : TRUE,
      seedLevel(task.category, task.level, task)]);
    trainedSeeds[skillIndex.get(task.category)].push(seed);
    // updateSkills: a Slayer primary method other than an assignment releases the lock.
    if (task.category === 'Slayer' && !isSlayerAssignment(task)) slayerReleases.push(seed);
  }
  const slayerTargets = new Set([code.slayerTasks, code.reaperTasks].flatMap(mapping => Object.values(mapping ?? {}).flatMap(value => Object.keys(value ?? {}))));
  for (const name of [...slayerTargets].sort()) slayerReleases.push(and([control('slayer-target', name), shared.entity('Monster', name),
    bossGateOf.has(name) ? bossOpen(bossGateOf.get(name)) : TRUE]));
  setOr(slayerRelease, slayerReleases);
  trainedSeeds[skillIndex.get('Combat')].push(or([...MONSTER_TRAINING, 'Ranged', 'Magic', 'Necromancy'].filter(s => skillIndex.has(s)).map(s => trainedGate[skillIndex.get(s)])));
  for (let s = 0; s < S; s++) setOr(trainedGate[s], trainedSeeds[s]);

  const watchersByItem = new Map();
  for (const w of watchers.values()) watchersByItem.set(w.item, [...(watchersByItem.get(w.item) ?? []), w]);
  const probIndex = p => probs.id(String(p));
  // Intern Nonskill producer inputs now: base sources link only interned items.
  for (const task of compiled) if (task.category === 'Nonskill' && !task.rawLabel.includes('*')) for (const token of array(task.record.Items)) for (const name of expand(token)) items.id(name);
  for (const task of compiled) {
    for (const output of array(task.record.Output)) for (const entry of outputItems(task, output)) {
      const p = entry.rated ? probIndex(entry.probability) : -1;
      const membership = itemBlocked(entry.name) || entry.tables.some(table => tableBlocked(entry.name, table));
      const staticGate = and([mode(membership ? 2 : 3), entry.rated ? or([rule('Rare Drop', true), lit(LK.RARE_CUT, p)]) : TRUE,
        outputGateCondition(entry.name, task, 'task')]);
      const primGate = and([entry.rated ? lit(LK.PRIM_CUT, p) : TRUE, task.category === 'Farming' ? rule('Farming Primary', false) : TRUE]);
      linkEdge(task, entry.name, 'task', staticGate, primGate);
    }
    for (const name of array(task.record.Reward)) if (typeof name === 'string') {
      linkEdge(task, name, 'reward', and([mode(itemBlocked(name) ? 2 : 3), outputGateCondition(name, task, 'reward')]), FALSE);
    }
  }
  stage('tasks+edges');

  // ---- Multi Step publications (materialize(task, true)) -----------------------
  // READY && MULTI_ADMITTED (solver-owned) && the output's static publication.
  // The reference skips a VALID task; its ordinary source dominates the multi one.
  const f2pBits = task => (task.record['Not F2P'] || task.membershipBlockers.length
    || task.needs.some(([skill, level]) => typeof level === 'number' && level > f2pCap(skill)) ? 0 : 1) | 2;
  {
    const byItem = new Map();
    for (const m of multiAt.values()) { m.ordKids = []; m.ncKids = []; if (!byItem.has(m.name)) byItem.set(m.name, []); byItem.get(m.name).push(m); }
    // Every multi-publishable edge gets its publication gate (edgeMultiPub: the
    // per-output gate the bench credits), consumed or not.
    for (const e of edges) {
      const task = compiled[e.task];
      e.multiPub = -1;
      if (!(e.kind === 'task' && processingTasks.has(task) && !unsupportedTasks.has(task))) continue;
      const pub = e.multiPub = and([taskReady[task.order], lit(LK.MULTI_ADMITTED, task.order), mode(f2pBits(task)), e.staticGate]);
      for (const m of byItem.get(items.names[e.item]) ?? []) if (task.level <= m.level) { m.ordKids.push(pub); if (!PROCESSING.has(task.category)) m.ncKids.push(pub); }
    }
    for (const m of multiAt.values()) { setOr(m.ord, m.ordKids); setOr(m.nc, m.ncKids); delete m.ordKids; delete m.ncKids; }
    setOr(slayerPointsMulti, edges.filter(e => e.multiPub >= 0 && items.names[e.item] === 'Slayer points').map(e => e.multiPub));
  }
  stage('multi');

  // ---- base item sources (collectBaseItemSources over the shared access) ------
  const base = compileBaseSources({ B: builder, definitions, layer: { shared, own, NOT_SHARED: layer.NOT_SHARED }, MEM: mode(2), rule, rawRule, cond,
    task: validOfKey, rareCut: p => lit(LK.RARE_CUT, probIndex(p)), primCut: p => lit(LK.PRIM_CUT, probIndex(p)), monster: monsterOk, sourceOpen });
  // Raw NoXp output names may match recorded or base item names even when
  // Output expands through a drop table; intern them before linking sources.
  for (const task of processingRowsForDiscovery) if (task.record.NoXp) {
    for (const name of array(task.record.Output)) if (typeof name === 'string') items.id(name);
  }
  // Personal obtain records (recordedEquipment): a primary own non-shop source.
  const recorded = [];
  for (const name of Object.keys(equipment)) {
    if (items.get(name) === undefined) continue;
    const g = lit(LK.RECORDED, recorded.length);
    recorded.push(name);
    base.sources.push({ item: name, gate: g, prim: g, own: g, kind: 'recorded', source: 'Personal obtain record' });
  }
  const itemBaseKids = new Map();
  for (const src of base.sources) {
    const i = items.get(src.item);
    if (i === undefined) continue;   // never read by any task, row or seed
    if (!itemBaseKids.has(i)) itemBaseKids.set(i, []);
    itemBaseKids.get(i).push(src.gate);
    const add = (v, g) => { const at = i * ITEM_VARIANTS + v; if (at < itemGate.length && itemGate[at] >= 0) kids[itemGate[at]].push(g); };
    add(IV.ORD, src.gate); add(IV.NC, src.gate);
    if (!src.kind.includes('shop')) { add(IV.NS_ORD, src.gate); add(IV.NS_NC, src.gate); }
    add(IV.PRIM, src.prim);
    for (const w of watchersByItem.get(i) ?? []) if (w.kind === 'chan' ? src.kind.includes(w.arg) : w.arg.includes(src.source)) { kids[w.ord].push(src.gate); kids[w.nc].push(src.gate); }
  }
  const coinsNonShop = or(base.sources.filter(src => src.item === 'Coins' && !src.kind.includes('shop')).map(src => src.gate));
  stage('baseSources');

  // ---- own-origin obligation (computeObligation / ownItemOrigin) --------------
  // OBL(t) is a least-fixpoint placeholder: a cycle reads as "not yet proven",
  // like the reference's visiting guard over ownTaskKeys. Two source families
  // mirror matchesItemSources: `ownF` over own sources (own base placements,
  // published task sources of obligated producers) and `prodF` over the
  // producer catalogue (obligated, f2p-eligible producers; validity not needed).
  const excludesCrafted = (name, record, category) => !record?.['Not Equip'] && (MONSTER_TRAINING.has(category) || category === 'Ranged' || category === 'Summoning'
    || category === 'Necromancy' || (category === 'Prayer' && !(array(record?.Output).length > 0 && !equipment[name])) || Boolean(record?.Category?.includes('BIS Skilling')));
  const family = feedsOf => {
    const gates = new Map();
    const feedGate = f => f.g ??= f.gate();
    const nc = f => !(f.type === 'task' && PROCESSING.has(f.category));
    const pickGate = (name, key, test) => { let g = gates.get(key); if (g === undefined) { g = or((feedsOf(name) ?? []).filter(test).map(feedGate)); gates.set(key, g); } return g; };
    const pair = (name, key, test) => [pickGate(name, `${name}\u0000${key}\u0000o`, test), pickGate(name, `${name}\u0000${key}\u0000n`, f => test(f) && nc(f))];
    return (name, record, category) => {
      const pick = ([ord, ncGate]) => excludesCrafted(name, record, category) ? crafted(ord, ncGate) : ord;
      const witnesses = [];
      if (record?.NonShop) witnesses.push(pick(pair(name, 'ns', f => !f.type.includes('shop'))));
      if (record?.AllowedSources) witnesses.push(pick(pair(name, `a${JSON.stringify(record.AllowedSources)}`, f => record.AllowedSources.includes(f.source))));
      if (record?.Source && array(record.Output).length === 0) witnesses.push(pick(pair(name, `c${record.Source}`, f => f.type.includes(record.Source))));
      if (!witnesses.length) return pick(pair(name, 'ord', () => true));
      return and(witnesses);
    };
  };
  const obl = new Int32Array(T).fill(-1), oblQueue = [];
  const oblGate = task => { if (obl[task.order] < 0) { obl[task.order] = placeholder(); oblQueue.push(task); } return obl[task.order]; };
  const ownFeeds = new Map();
  const pushFeed = (map, name, feed) => { if (!map.has(name)) map.set(name, []); map.get(name).push(feed); };
  for (const src of base.sources) if (src.own !== FALSE) pushFeed(ownFeeds, src.item, { type: src.kind, source: src.source, gate: () => src.own });
  for (const e of edges) { const task = compiled[e.task]; pushFeed(ownFeeds, items.names[e.item], { type: e.kind, source: task.rawLabel, category: task.category, gate: () => and([e.pub, oblGate(task)]) }); }
  const prodFeeds = new Map();
  for (const [name, list] of producers ?? []) for (const producer of list) {
    const task = producer.task;
    pushFeed(prodFeeds, name, { type: producer.kind, source: task.rawLabel, category: task.category, gate: () => {
      let outputOk = TRUE;
      if (producer.kind !== 'reward') {
        const hits = outputItems(task, producer.output).filter(item => item.name === name);
        outputOk = !hits.length ? FALSE : hits.some(item => !item.tables.some(table => tableBlocked(name, table))) ? TRUE : mode(2);
      }
      return and([mode(task.record['Not F2P'] || task.membershipBlockers.length ? 2 : 3), oblGate(task), outputOk]);
    } });
  }
  const ownAtom = family(name => ownFeeds.get(name)), prodAtom = family(name => prodFeeds.get(name));
  const ownItemOrigin = (name, task) => and([mode(itemBlocked(name) ? 2 : 3), or([ownAtom(name, task.record, task.category), and([sourceOpen('items', name), prodAtom(name, task.record, task.category)])])]);
  const ownHas = (field, name, task) => field === 'Chunks' ? own.location(name) : field === 'Items' ? ownItemOrigin(name, task)
    : field === 'Mix' ? or([O_.entity('NPC', name), O_.entity('Monster', name)])
      : field === 'Monsters' || field === 'Monster' ? (name === 'Monster[+]' ? O_.anyMonster() : O_.entity('Monster', name))
        : FIELD_KIND[field.toLowerCase()] ? O_.entity(FIELD_KIND[field.toLowerCase()], name) : FALSE;
  const ownRequirement = (requirement, task) => requirement.alternatives
    ? kofn(requirement.count, requirement.alternatives.map(name => ownHas(requirement.field, name, task))) : ownHas(requirement.field, requirement.clean, task);
  const SOURCE_KIND = { Objects: 'Object', NPCs: 'NPC', Shops: 'Shop', Monsters: 'Monster' };
  function computeObligation(task) {
    const record = task.record, label = task.rawLabel;
    const parts = task.sourceLocations.map(selector => { const kind = SOURCE_KIND[selector.field];
      return and([O_.entity(kind, selector.name), or(selector.locations.map(location => O_.triple(kind, selector.name, location)))]); });
    if (record.UnlocksArea) return and([...parts, or([own.area(label), own.possible(label)])]);
    if (record.ConnectsSections) {
      const sections = array(record.Sections);
      return and([...parts, ...sections.map(name => or([own.base(name.split('-')[0]), own.location(name)])), or(sections.map(name => own.location(name)))]);
    }
    if (task.localRequirements.length) return and([...parts, ...task.localRequirements.map(requirement => ownRequirement(requirement, task))]);
    if (task.itemRequirements.length) return and([...parts, ...task.itemRequirements.map(requirement => ownRequirement(requirement, task))]);
    if (task.dependencies.length) return and([...parts, ...task.dependencies.map(dependency => kofn(dependency.count, (dependency.alternatives ?? [dependency.clean]).map(name => {
      const key = name.split('--')[0], target = byKey.get(keyOf(dependency.category, key));
      if (!target) return FALSE;
      if (target.key === task.key) return TRUE;
      const relaxed = or([dependency.relaxedAny.has(key) ? rule('Show Diary Tasks Any', false) : FALSE, dependency.relaxedAlways.has(key) ? notRule('Show Diary Tasks Any', false) : FALSE]);
      return or([relaxed, oblGate(target)]);
    })))]);
    if (record.ClueTier) return and([...parts, typeof record.ClueTier === 'string' ? own.clue(record.ClueTier) : FALSE]);
    return and(parts);
  }
  // Produced objects: shared presence / placements and own presence / placements.
  const producedFilled = new Set();
  const fillProduced = () => {
    let any = false;
    for (const [key, g] of produced) {
      if (producedFilled.has(key)) continue;
      producedFilled.add(key); any = true;
      const [prefix, object, location] = key.split('\u0000');
      const objectMode = and([mode(sourceMembershipBlocker('Object', object, true) ? 2 : 3), sourceOpen('objects', object)]), list = [];
      for (const task of objectProducers.get(object)) {
        if (location !== undefined && !array(task.record.Chunks).includes(location)) continue;
        const parts = [publishable(task), objectMode];
        if (prefix === 'o') parts.push(oblGate(task));
        if (location !== undefined) parts.push(shared.location(location));
        if (location !== undefined && prefix === 'o') parts.push(own.location(location));
        list.push(and(parts));
      }
      setOr(g, list);
    }
    return any;
  };
  for (const task of compiled) oblGate(task);
  do { while (oblQueue.length) { const task = oblQueue.pop(); setAnd(obl[task.order], [computeObligation(task)]); } } while (fillProduced() || oblQueue.length);
  stage('obligation');

  // Finalize lazily-built OR placeholders (item variants, watchers).
  for (const g of itemGate) if (g >= 0) setOr(g, kids[g]);
  for (const w of watchers.values()) { setOr(w.ord, kids[w.ord]); setOr(w.nc, kids[w.nc]); }
  const variantCount = itemGate.filter(g => g >= 0).length;
  const itemBaseGate = new Map([...itemBaseKids].map(([i, list]) => [i, or(list)]));

  // ---- numeric data ----------------------------------------------------------
  const I = items.names.length;
  while (itemGate.length < I * ITEM_VARIANTS) itemGate.push(-1);
  const taskQP = new Float64Array(T), taskKudos = new Float64Array(T), taskCS = new Float64Array(T);
  const xpOff = new Int32Array(T + 1), xpSkill = [], xpAmt = [];
  const pointSet = new Set(pointTasks);
  for (const task of compiled) {
    if (pointSet.has(task)) {
      taskQP[task.order] = Number(task.record.QuestPoints ?? 0); taskKudos[task.order] = Number(task.record.Kudos ?? 0); taskCS[task.order] = Number(task.record.CombatScore ?? 0);
      for (const [skill, amount] of Object.entries(task.record.XpReward ?? {})) if (typeof amount === 'number' && skillCaps[skill]) { xpSkill.push(skillIndex.get(skill)); xpAmt.push(amount); }
    }
    xpOff[task.order + 1] = xpSkill.length;
  }
  const capF2P = new Int32Array(skills.map(s => Math.min(skillCaps[s], f2pCap(s))));
  const capMem = new Int32Array(skills.map(s => skillCaps[s]));
  const init = f2p => { const passive = Object.fromEntries(skills.map(s => [s, 1])); passive.Combat = Math.max(passive.Combat, combatLevelFromSkills(passive, { f2p })); return new Int32Array(skills.map(s => passive[s])); };
  const expTable = new Float64Array(121);
  { let points = 0; for (let level = 1; level < 120; level++) { points += Math.floor(level + 300 * 2 ** (level / 7)); expTable[level] = Math.floor(points / 4); } }

  // ---- task flags / sets ------------------------------------------------------
  const taskFlags = new Uint32Array(T), taskCat = new Int32Array(T), taskLevel = new Int32Array(T), taskSet = new Int32Array(T).fill(-1), taskSetPrio = new Float64Array(T);
  const sets = interner();
  const rowSet = new Set(rows);
  for (const task of compiled) {
    const t = task.order;
    taskFlags[t] = (processingTasks.has(task) ? TF.RECIPE : 0) | (rowSet.has(task) ? TF.PROC_ROW : 0);
    taskCat[t] = categories.id(task.category); taskLevel[t] = task.level;
    if (task.category === 'Extra' && task.record.Set) { taskFlags[t] |= TF.EXTRA_SET; taskSet[t] = sets.id(task.record.Set); taskSetPrio[t] = Number(task.record.Priority ?? Infinity); }
  }

  // ---- processing rows --------------------------------------------------------
  const milestone = task => array(task.record?.Category).includes('Skill guide unlock');
  const R = rows.length;
  const rowTask = new Int32Array(R), rowFlags = new Int32Array(R), rowPrio = new Float64Array(R);
  const rowTokOff = new Int32Array(R + 1), tokCount = [], tokNameOff = [0], tokItem = [], tokTool = [], tokOrd = [];
  const rowOutOff = new Int32Array(R + 1), rowOut = [], rowDepOff = new Int32Array(R + 1), rowDep = [];
  const rowBoostOff = new Int32Array(R + 1), rowBoost = [];
  rows.forEach((task, r) => {
    const record = task.record;
    rowTask[r] = task.order;
    rowFlags[r] = (isProcessingRecipe(task, definitions) ? RF.RECIPE : 0) | (isProcessingSourceTask(task, definitions) ? RF.SOURCE : 0)
      | (record.NoXp ? RF.NOXP : 0) | (Object.keys(record.Tasks ?? {}).some(name => name.includes('--')) ? RF.DASH : 0)
      | (record.NeverShow ? RF.NEVERSHOW : 0) | (milestone(task) ? RF.MILESTONE : 0) | (record['Not Processing'] ? RF.NOTPROC : 0)
      | (record.Primary ? RF.PRIMARY : 0) | (processingSkills.has(task.category) ? RF.PROCSKILL : 0);
    rowPrio[r] = Number.isFinite(Number(record.Priority)) ? Number(record.Priority) : Infinity;
    for (const token of rowTokens[r]) {
      tokCount.push(token.count);
      for (const n of token.names) { tokItem.push(n.item); tokTool.push(n.tool ? 1 : 0); tokOrd.push(n.ord); }
      tokNameOff.push(tokItem.length);
    }
    rowTokOff[r + 1] = tokCount.length;
    for (const name of array(record.Output)) if (typeof name === 'string') rowOut.push(items.id(name));
    rowOutOff[r + 1] = rowOut.length;
    for (const [label, category] of Object.entries(record.Tasks ?? {})) rowDep.push(byKey.get(keyOf(category, label))?.order ?? -1);
    rowDepOff[r + 1] = rowDep.length;
    for (const [gate, amount] of rowBoostPairs(task)) rowBoost.push(gate, amount);
    rowBoostOff[r + 1] = rowBoost.length / 2;
  });
  // Nonskill producer inputs (rootInputs expansion; unstarred labels only).
  const prodInOff = new Int32Array(T + 1), prodIn = [];
  for (const task of compiled) {
    if (task.category === 'Nonskill' && !task.rawLabel.includes('*')) for (const token of array(task.record.Items)) for (const name of expand(token)) prodIn.push(items.id(name));
    prodInOff[task.order + 1] = prodIn.length;
  }
  const I2 = items.names.length;    // rows/prod inputs may have interned more items
  if (itemGate.filter(g => g >= 0).length !== variantCount) throw new Error('item variants allocated after finalize');
  while (itemGate.length < I2 * ITEM_VARIANTS) itemGate.push(-1);

  // ---- item -> edge CSR -------------------------------------------------------
  const itemEdgeOff = new Int32Array(I2 + 1);
  for (const e of edges) itemEdgeOff[e.item + 1]++;
  for (let i = 0; i < I2; i++) itemEdgeOff[i + 1] += itemEdgeOff[i];
  const itemEdge = new Int32Array(edges.length), fill = itemEdgeOff.slice(0, I2);
  edges.forEach((e, k) => { itemEdge[fill[e.item]++] = k; });

  // ---- compaction: fold, alias, hash-cons, drop dead gates, renumber ------
  stage('tail');
  const G0 = need.length;
  // Transport bindings: every gate the kernel or the fact extraction reads.
  const tb = layer.transport;
  const pairLists = () => [...tb.slots.flatMap(s => [s.ownW, s.ownR, s.ownT, s.retA, s.retT, s.retSec]), tb.offW, ...tb.kc, ...tb.reachLoc];
  const transportReads = () => {
    const out = [];
    for (const list of pairLists()) for (let k = 1; k < list.length; k += 2) out.push(list[k]);
    for (const list of [...tb.kb, tb.anySection]) for (let k = 1; k < list.length; k += 2) out.push(list[k]);
    for (const s of tb.slots) for (const e of s.seedK) out.push(e.N, e.K, ...e.typed);
    for (const walk of [tb.walk3, tb.walk2]) for (const route of walk) out.push(route.gate);
    for (const t of renewTasks) { out.push(t.spatial); for (let k = 1; k < t.inputs.length; k += 2) out.push(t.inputs[k]); }
    out.push(coinsNonShop);
    return out;
  };
  const thrGates = thresholds.flatMap(m => [...m.values()]);
  const compact = compactGraph({ need, kids, effect, litGate, litKind, litArg },
    [...taskReady, ...taskValid, ...taskAvail, ...primSel, ...trainedGate, ...itemGate, ...edges.flatMap(e => [e.pub, e.multiPub]), ...tokOrd,
      ...itemBaseGate.values(), ...obl, ...rowBoost.filter((_, k) => k % 2 === 0), ...transportReads()], [...thrGates, ...layer.transport.sources]);
  const remap = array => { for (let k = 0; k < array.length; k++) array[k] = compact.map(array[k]); };
  for (const array of [taskReady, taskValid, taskAvail, primSel, trainedGate, itemGate, tokOrd, obl]) remap(array);
  for (const e of edges) { e.pub = compact.map(e.pub); e.multiPub = compact.map(e.multiPub); }
  for (const [i, g] of itemBaseGate) itemBaseGate.set(i, compact.map(g));
  for (let k = 0; k < rowBoost.length; k += 2) rowBoost[k] = compact.map(rowBoost[k]);
  for (const m of thresholds) for (const [value, g] of m) m.set(value, compact.map(g));
  for (const w of watchers.values()) { w.ord = compact.map(w.ord); w.nc = compact.map(w.nc); }
  for (const range of stageRanges) { range[1] = compact.rangeStart(range[1]); range[2] = compact.rangeStart(range[2]); }
  for (const list of pairLists()) for (let k = 1; k < list.length; k += 2) list[k] = compact.map(list[k]);
  for (const list of [...tb.kb, tb.anySection]) for (let k = 1; k < list.length; k += 2) list[k] = compact.map(list[k]);
  for (const s of tb.slots) for (const e of s.seedK) { e.N = compact.map(e.N); e.K = compact.map(e.K); e.typed = e.typed.map(compact.map); }
  for (const walk of [tb.walk3, tb.walk2]) for (const route of walk) route.gate = compact.map(route.gate);
  for (const t of renewTasks) { t.spatial = compact.map(t.spatial); for (let k = 1; k < t.inputs.length; k += 2) t.inputs[k] = compact.map(t.inputs[k]); }
  const atomIndex = (field, key) => TK.atoms.findIndex(([f, k]) => f === field && k === key);
  const transportFacts = {
    levelAtoms: TK.atoms.flatMap(([field, key], a) => field === TF_FIELD.LEVELS && skillIndex.has(key) ? [a, skillIndex.get(key)] : []),
    itemAtoms: TK.atoms.flatMap(([field, key], a) => field === TF_FIELD.ITEMS ? [a, items.get(key)] : []),
    coinsAtom: atomIndex(TF_FIELD.CURRENCIES, 'coins'), coinsItem: items.get('Coins'), coinsNonShop: compact.map(coinsNonShop),
    condAtoms: COND_KEYS.map(key => atomIndex(TF_FIELD.CONDITIONS, key)),
  };
  TK.baseSafe = Uint8Array.from(L.bases, b => (Number(b) & 255) * 64 < 3520 ? 1 : 0);
  const { tkI, tkF } = encodeTransport(TK, tb, transportFacts, { tasks: renewTasks });

  // ---- parents CSR + thresholds ----------------------------------------------
  const G = compact.G, gKids = compact.kids;
  const parOff = new Int32Array(G + 1);
  for (let g = 0; g < G; g++) for (const c of gKids[g]) parOff[c + 1]++;
  for (let g = 0; g < G; g++) parOff[g + 1] += parOff[g];
  const par = new Int32Array(parOff[G]), cursor = parOff.slice(0, G);
  for (let g = 0; g < G; g++) for (const c of gKids[g]) par[cursor[c]++] = g;
  const thrOff = new Int32Array(VARS + 1), thrVal = [], thrGate = [];
  for (let v = 0; v < VARS; v++) {
    for (const [value, g] of [...thresholds[v].entries()].sort((a, b) => a[0] - b[0])) { thrVal.push(value); thrGate.push(g); }
    thrOff[v + 1] = thrVal.length;
  }

  // ---- census-only access graph ----------------------------------------------
  const nodeIds = [...accessIndex.nodes.keys()], nodeIndex = new Map(nodeIds.map((id, i) => [id, i]));
  const kindCode = { base: 0, section: 1, area: 2 };
  const accNodeKind = new Uint8Array(nodeIds.map(id => kindCode[accessIndex.nodes.get(id)?.kind] ?? 3));
  const accEdgeOff = new Int32Array(nodeIds.length + 1), accEdgeTo = [], accEdgeVia = [], accEdgeGated = [];
  nodeIds.forEach((id, i) => {
    for (const edge of accessIndex.reverse.get(id) ?? []) { accEdgeTo.push(nodeIndex.get(edge.to) ?? -1); accEdgeVia.push(edge.via === 'connect' ? 0 : edge.via === 'transport' ? 1 : 2); accEdgeGated.push(edge.gate === true || edge.gate == null ? 0 : 1); }
    accEdgeOff[i + 1] = accEdgeTo.length;
  });

  // ---- names (binding tables) -----------------------------------------------
  const names = {
    tasks: compiled.map(t => t.id), skills, items: items.names, locations: locations.names, entities: entities.names, clues: clues.names,
    triples: triples.names, rules: rules.names.map(r => JSON.parse(r)), probs: probs.names.map(Number), categories: categories.names,
    watchers: [...watchers.values()].map(w => ({ item: w.item, kind: w.kind, arg: w.arg, ord: w.ord, nc: w.nc })),
    pointNames: POINTS, rowsTaskIds: rows.map(t => t.id),
    rawRules: rawRules.names.map(r => JSON.parse(r)), controls: controls.names.map(c => JSON.parse(c)), bases: L.bases, maxMembers, stages: stageRanges,
    transportAtoms: TK.atoms.map(([field, key]) => [field, key]), transportRoutes: TK.R, recorded,
  };
  const nameBytes = new TextEncoder().encode(JSON.stringify(names));
  const dims = new Int32Array(DIMS.length);
  const D = { tasks: T, items: I2, gates: G, skills: S, locations: locations.names.length, entities: entities.names.length, clues: clues.names.length,
    triples: triples.names.length, rules: rules.names.length, probs: probs.names.length, rows: R, edges: edges.length, lits: compact.lits.gate.length, vars: VARS,
    categories: categories.names.length, ruleWield: ruleId('Wield Crafted Items', false), ruleRareDrop: ruleId('Rare Drop', true),
    ruleHighest: ruleId('Highest Level', false), ruleMulti: ruleId('Multi Step Processing', false), ruleFarming: ruleId('Farming Primary', false),
    skillCombat: skillIndex.get('Combat'), skillRanged: skillIndex.get('Ranged'), accNodes: nodeIds.length, accEdges: accEdgeTo.length, catMagic: categories.id('Magic') };
  DIMS.forEach((name, i) => { if (D[name] === undefined) throw new Error(`dim ${name}`); dims[i] = D[name]; });
  const sections = {
    dims, gNeed: compact.need, gEffect: compact.effect, parOff, par,
    litGate: new Int32Array(compact.lits.gate), litKind: new Int32Array(compact.lits.kind), litArg: new Int32Array(compact.lits.arg),
    thrOff, thrVal: new Float64Array(thrVal), thrGate: new Int32Array(thrGate),
    taskReady, taskValid, taskFlags, taskCat, taskLevel, taskQP, taskKudos, taskCS,
    xpOff, xpSkill: new Int32Array(xpSkill), xpAmt: new Float64Array(xpAmt),
    taskSet, taskSetPrio, taskPrimSel: primSel,
    capF2P, capMem, initF2P: init(true), initMem: init(false), trainedGate, expTable,
    itemGate: new Int32Array(itemGate), itemEdgeOff, itemEdge,
    edgeTask: new Int32Array(edges.map(e => e.task)), edgePub: new Int32Array(edges.map(e => e.pub)), edgeFlags: new Int32Array(edges.map(e => e.flags)),
    edgeMultiPub: new Int32Array(edges.map(e => e.multiPub)),
    rowTask, rowFlags, rowPrio, rowTokOff, tokCount: new Int32Array(tokCount), tokNameOff: new Int32Array(tokNameOff),
    tokItem: new Int32Array(tokItem), tokTool: new Uint8Array(tokTool), tokOrd: new Int32Array(tokOrd),
    rowOutOff, rowOut: new Int32Array(rowOut), rowDepOff, rowDep: new Int32Array(rowDep), prodInOff, prodIn: new Int32Array(prodIn),
    accNodeKind, accEdgeOff, accEdgeTo: new Int32Array(accEdgeTo), accEdgeVia: new Uint8Array(accEdgeVia), accEdgeGated: new Uint8Array(accEdgeGated),
    names: nameBytes,
    itemTool: new Uint8Array(items.names.map(name => (code.tools?.[name] ? 1 : 0) | (code.magicTools?.[name] ? 2 : 0))),
    itemBase: Int32Array.from({ length: I2 }, (_, i) => itemBaseGate.get(i) ?? -1), taskObl: obl, rowBoostOff, rowBoost: new Int32Array(rowBoost),
    tkI, tkF, taskAvail,
  };
  const { bytes, layout } = writePack(sections);
  if (need.length !== G0) throw new Error('gates allocated after compaction');
  // Raw-state binding tables (state-bind.mjs): literal kinds/args and the dims it sizes the blob with.
  const binding = { dim: { lits: D.lits, items: I2 }, litKind: sections.litKind, litArg: sections.litArg };
  return { bytes, layout, names, binding, census: { ...census, dims: D, sets: sets.names.length, nameBytes: nameBytes.length, stageGates, state: layer.census,
    baseSources: { ...base.census, emitted: base.sources.length }, multi: { ...multiCensus, gates: multiAt.size }, rowBoostPairs: rowBoost.length / 2,
    producedObjects: produced.size, compaction: compact.census }, edges, kids: gKids };
}
