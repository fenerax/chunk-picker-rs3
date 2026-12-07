// Compiles app/tasks/access.mjs collectBaseItemSources (spawn, shop, drop and
// object sources over the engine's shared `access`) plus the engine's base
// ownership flags (computeBaseOwnership) into gates. Each source is reported
// per (item, kind, source name): `gate` (some admitted placement), `prim`
// (some placement that is also a primary source) and `own` (some placement
// the focused member owns: ownAccess location, or an own shop location; every
// source is own when access is not shared). The pack links these into the
// item variant / watcher / itemBase gates exactly as the engine derives them.
import { splitEffigyGate } from '../../tasks/access.mjs';
import { activityTimingSourceRules } from '../../data/activity-timing.mjs';
import { membershipSourceBlocker } from '../../data/access-policy.mjs';
import { sourceMembershipBlocker } from '../../data/source-membership.mjs';
import { itemMembershipBlocker } from '../../tasks/membership.mjs';
import { ANCIENT_EFFIGIES_RULE } from '../../data/settings.mjs';
import { parseDropRate, composeDropRates } from '../../tasks/rates.mjs';

const SECTION = /^(\d+)-(\d+)$/;
const entries = value => value && typeof value === 'object' ? Object.entries(value) : [];
const has = (object, key) => !!object && Object.hasOwn(object, key);

export function compileBaseSources(ctx) {
  const { B, definitions, layer, MEM, rule, rawRule, cond, task, rareCut, primCut, monster, sourceOpen } = ctx;
  const { shared, own, NOT_SHARED } = layer;
  const code = definitions.codeItems ?? {};
  if (Object.keys(definitions.objectItems ?? {}).length) throw new Error('assertScope: objectItems sources are not compiled');
  // compileItems(definitions).gates
  const itemGates = new Map();
  for (const [selector, gate] of entries(definitions.taskUnlocks?.Items)) {
    const [item, source] = selector.split('^');
    if (!itemGates.has(item)) itemGates.set(item, []);
    itemGates.get(item).push({ source, ...(item === 'Starved ancient effigy' ? splitEffigyGate(gate) : { gate, effigies: false }) });
  }
  const accessSourceBlocked = (kind, name, location) => !!(membershipSourceBlocker(kind, name, location, true) ?? sourceMembershipBlocker(kind, name, true));
  // add(item, reason) without the location presence: timing rules, f2p membership, item gates.
  // add()'s source backlogs (the item, or the reason's source by kind) depend
  // only on the publication, so the callers below apply them once. A shared
  // entity or triple fact already carries collect()'s backlog of its entity
  // (state-compiler.mjs entityOpen; a Spawn triple its item's too), so an
  // admitted placement's own check is reused rather than repeated.
  const addMemo = new Map();
  const addGate = (item, kind, source, location, tables = []) => {
    const key = `${item}\u0000${kind}\u0000${source}\u0000${location}\u0000${tables.join('\u0001')}`;
    let g = addMemo.get(key);
    if (g !== undefined) return g;
    const parts = activityTimingSourceRules(item, source).map(name => rule(name));
    let blocked = (kind === 'drop' ? accessSourceBlocked('Monster', source, location) : kind === 'shop' ? accessSourceBlocked('Shop', source, location) : false)
      || kind === 'shop' && !!(membershipSourceBlocker('ShopItem', item, source, true) ?? sourceMembershipBlocker('ShopItem', item, true, source))
      || kind === 'drop' && !!sourceMembershipBlocker('DropItem', item, true, source)
      || tables.some(table => sourceMembershipBlocker('DropItem', item, true, table))
      || !!itemMembershipBlocker(item, true, definitions);
    if (blocked) parts.push(MEM);
    for (const gate of itemGates.get(item) ?? []) {
      const selector = gate.source, suffix = selector?.endsWith('-source') ? '-source' : selector?.endsWith('-npc') ? '-npc' : null;
      const applies = selector === undefined || selector === '' || selector === source || (suffix && source.toLowerCase().includes(selector.slice(0, -suffix.length).toLowerCase()));
      if (!applies) continue;
      if (gate.effigies) parts.push(rule(ANCIENT_EFFIGIES_RULE));
      parts.push(cond.requirements(gate.gate));
    }
    g = B.and(parts); addMemo.set(key, g);
    return g;
  };
  // Aggregated sources: key item\0kind\0source -> { gate[], prim[], own[] }.
  const out = new Map();
  const emit = (item, kind, source, gate, prim, ownGate) => {
    if (gate === B.FALSE) return;
    const key = `${item}\u0000${kind}\u0000${source}`;
    let entry = out.get(key);
    if (!entry) { entry = { item, kind, source, gate: [], prim: [], own: [] }; out.set(key, entry); }
    entry.gate.push(gate); entry.prim.push(prim); entry.own.push(ownGate);
  };
  const ownOr = g => B.or([NOT_SHARED, g]);
  const census = { spawn: 0, shop: 0, shopUnlock: 0, dropLeaves: 0, monsters: 0 };
  // Spawns: each admitted (item, location) placement.
  const tripleKeys = shared.tripleKeys();
  for (const key of tripleKeys) {
    const [kind, name, location] = key.split('\u0000');
    if (kind === 'Spawn') {
      census.spawn++;
      // The triple carries items[name]; add() also reads spawns[location] (the reason's source).
      const g = B.and([shared.triple(key), addGate(name, 'spawn', location, location), sourceOpen('spawns', location)]);
      emit(name, 'spawn', location, g, B.and([g, rule('Primary Spawns', true)]), B.and([g, ownOr(own.triple(key))]));
    } else if (kind === 'Shop') {
      // Shop stock at each admitted shop placement.
      if (!definitions.shopItems?.[name]) continue;
      const minigame = has(code.minigameShops, name) ? rawRule('Minigame', false, true) : B.TRUE;
      const at = B.and([shared.entity('Shop', name), shared.triple(key), minigame]);
      if (at === B.FALSE) continue;
      const ownAt = ownOr(B.or([own.triple(key), own.location(location)]));
      // The shop presence in `at` carries shops[name]; each stock item adds items[item].
      for (const [item, stock] of entries(definitions.shopItems[name])) {
        if (stock === false) continue;
        census.shop++;
        const selectors = definitions.taskUnlocks?.Shops?.[`${name}^${item}`];
        const gate = selectors?.[location] ?? (SECTION.test(location) ? selectors?.[location.match(SECTION)[1]] : undefined);
        const g = B.and([at, cond.requirements(gate), addGate(item, 'shop', name, location), sourceOpen('items', item)]);
        emit(item, 'shop', name, g, g, B.and([g, ownAt]));
      }
    }
  }
  // Task-unlocked stock outside the ordinary stock table.
  for (const [selector, locations] of entries(definitions.taskUnlocks?.Shops)) {
    const [shop, item] = selector.split('^');
    if (!item) continue;
    const minigame = has(code.minigameShops, shop) ? rawRule('Minigame', false, true) : B.TRUE;
    for (const [location, gate] of entries(locations)) {
      census.shopUnlock++;
      const admitted = B.or([shared.base(location), shared.section(location), shared.area(location)]);
      // Task-unlocked stock bypasses the shop placement: both backlogs apply here.
      const g = B.and([admitted, minigame, cond.requirements(gate), addGate(item, 'shop', shop, location), sourceOpen('items', item), sourceOpen('shops', shop)]);
      emit(item, 'shop', shop, g, g, B.and([g, ownOr(B.or([own.triple(`Shop\u0000${shop}\u0000${location}`), own.location(location)]))]));
    }
  }
  // Drops: restricted shared monsters, flattened drop tables.
  const tables = code.dropTables ?? {};
  const rdt = new Set(['RareDropTable+', 'GemDropTable+', 'GemDropTableLegends+', 'WildernessDropTable+']);
  const notRdtOff = rawRule('RDT', false, true), legends = task("Quest\u0000~|Legends' Quest|~ Complete the quest");
  const notSkiller = rawRule('Skiller', true, true), notBossOff = rawRule('Boss', false, true), notRareOff = rawRule('Rare Drop', false, true);
  const parsed = new Map();
  const parseRate = raw => { if (!parsed.has(raw)) parsed.set(raw, parseDropRate(raw)); return parsed.get(raw); };
  const monsterLocations = new Map();
  for (const key of tripleKeys) if (key.startsWith('Monster\u0000')) {
    const [, name, location] = key.split('\u0000');
    if (!monsterLocations.has(name)) monsterLocations.set(name, []);
    monsterLocations.get(name).push(key);
  }
  for (const [name, keys] of monsterLocations) {
    const drops = definitions.drops?.[name];
    if (!drops) continue;
    census.monsters++;
    const avail = B.and([notSkiller, monster(name), has(code.bossMonsters, name) ? notBossOff : B.TRUE]);
    if (avail === B.FALSE) continue;
    // Location-specific membership was already applied by collect(); any
    // admitted placement publishes the monster's drops.
    const ownAt = ownOr(B.or(keys.map(key => B.and([shared.triple(key), own.triple(key)]))));
    const leaves = new Map();   // item -> [{ gate, prob }]
    const leaf = (item, probability, path, pathGate) => {
      if (!leaves.has(item)) leaves.set(item, []);
      leaves.get(item).push({ probability, path, pathGate });
    };
    const flatten = (item, rate, path, combined, pathGate) => {
      if (!Object.hasOwn(tables, item)) { if (!item.includes('DropTable')) leaf(item, combined, path, pathGate); return; }
      if (path.includes(item)) return;
      const parts = [pathGate];
      if (rdt.has(item)) parts.push(notRdtOff);
      if (item === 'GemDropTableLegends+') parts.push(legends);
      const g = B.and(parts);
      if (g === B.FALSE) return;
      const table = tables[item];
      if (table && typeof table === 'object') for (const child of Object.keys(table)) {
        const value = table[child];
        if (typeof value === 'string') {
          const at = value.indexOf('@'), childRate = at === -1 ? value : value.slice(0, at);
          flatten(child, `${rate} × ${childRate}`, [...path, item], composeDropRates(combined, parseRate(childRate)), g);
        } else if (value && typeof value === 'object') {
          for (const quantity of Object.keys(value)) flatten(child, `${rate} × ${value[quantity]}`, [...path, item], composeDropRates(combined, parseRate(value[quantity])), g);
        }
      }
    };
    for (const item of Object.keys(drops)) {
      const quantities = drops[item];
      if (!quantities || typeof quantities !== 'object') continue;
      for (const quantity of Object.keys(quantities)) flatten(item, quantities[quantity], [], parseRate(quantities[quantity]), B.TRUE);
    }
    // Location-dependent membership (accessSourceBlocker) per placement.
    const placements = keys.map(key => ({ key, location: key.split('\u0000')[2] }));
    for (const [item, list] of leaves) {
      const ord = [], prim = [];
      for (const { probability, path, pathGate } of list) {
        census.dropLeaves++;
        const rare = B.or([notRareOff, rareCut(probability)]);
        const at = B.or(placements.map(({ key, location }) => B.and([shared.triple(key), addGate(item, 'drop', name, location, path)])));
        const g = B.and([pathGate, rare, at]);
        ord.push(g); prim.push(B.and([g, primCut(probability)]));
      }
      // Every placement's monster presence carries monsters[name]; items[item] applies once per (item, monster).
      const itemOpen = sourceOpen('items', item);
      const g = B.and([avail, itemOpen, B.or(ord)]);
      emit(item, 'drop', name, g, B.and([avail, itemOpen, B.or(prim)]), B.and([g, ownAt]));
    }
  }
  const sources = [...out.values()].map(entry => ({ item: entry.item, kind: entry.kind, source: entry.source,
    gate: B.or(entry.gate), prim: B.or(entry.prim), own: B.or(entry.own) }));
  return { sources, census };
}
