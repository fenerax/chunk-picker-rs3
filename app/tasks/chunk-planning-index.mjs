const values = value => value == null ? [] : Array.isArray(value) ? value : [value];
const entries = value => value && typeof value === 'object' ? Object.entries(value) : [];
const definitionIndexes = new WeakMap();
const planningSizes = new WeakMap();
// Retained functions must not share the builder's request/cancellation scope.
const canonicalFor = aliases => location => aliases.get(String(location)) ?? String(location);
export const planningVarintBytes = n => n < 128 ? 1 : n < 16384 ? 2 : n < 2097152 ? 3 : n < 268435456 ? 4 : 5;
export const planningMapBytes = n => 2 + planningVarintBytes(2 * n);
export const planningArrayBytes = n => 3 + 2 * planningVarintBytes(n);
export function planningStringBytes(value) {
  if (typeof value !== 'string') throw new TypeError('Unsupported planning string.');
  // Even Latin-1 content can have two-byte backing after slicing in V8.
  const bytes = 2 * value.length;
  return bytes + 2 + planningVarintBytes(bytes);
}
const mapGrowth = count => count === 64 || count === 8192 || count === 1048576 || count === 134217728 ? 1 : 0;
function planningSizer() {
  let bytes = planningMapBytes(0), valid = true;
  return {
    location(key, count) { bytes += planningStringBytes(key) + 3 + mapGrowth(count); },
    row(idBytes, count) { if (idBytes === undefined) valid = false; bytes += (idBytes ?? 0) + 30 + mapGrowth(count); },
    evidence(locationBytes, reasonBytes, count) {
      if (count > 1000000) valid = false;
      bytes += 21 + locationBytes + reasonBytes + (count === 128 || count === 16384 ? 2 : 0);
    },
    finish() { return valid && Number.isSafeInteger(bytes) ? bytes : undefined; },
  };
}
export function chunkPlanningIndexBytes(index, baseline) {
  const size = planningSizes.get(index);
  return size && size.baseline.deref() === baseline && size.rows.deref() === index.byLocation
    && size.clues.deref() === index.clueLocations ? size.bytes : undefined;
}

/** Numeric section IDs share a surface base. Hyphenated interior names do not. */
export function baseLocationId(location) {
  const id = typeof location === 'string' ? location : String(location);
  const dash = id.indexOf('-');
  if (dash <= 0 || dash === id.length - 1) return id;
  for (let i = 0; i < dash; i++) { const c = id.charCodeAt(i); if (c < 48 || c > 57) return id; }
  for (let i = dash + 1; i < id.length; i++) { const c = id.charCodeAt(i); if (c < 48 || c > 57) return id; }
  return id.slice(0, dash);
}

// Declarations depend on the definitions and on the world's chunk and area
// keys, so a cached build is keyed by both: reusing one definitions object
// with another world never inherits the first world's locations. Only a
// completed build is published; a cancelled build leaves nothing behind.
const NO_WORLD = Object.freeze({});
const cacheable = value => value !== null && (typeof value === 'object' || typeof value === 'function');
const worldKey = world => world == null ? NO_WORLD : cacheable(world) ? world : undefined;
function cachedDeclarations(definitions, world) {
  const key = worldKey(world);
  return key && cacheable(definitions) ? definitionIndexes.get(definitions)?.get(key) : undefined;
}
function publishDeclarations(definitions, world, value) {
  const key = worldKey(world);
  if (!key || !cacheable(definitions)) return;
  let byWorld = definitionIndexes.get(definitions);
  if (!byWorld) definitionIndexes.set(definitions, byWorld = new WeakMap());
  byWorld.set(key, value);
}
// Static and per-task scans yield after this many small units of work, so no
// single generator step holds the thread for long, however large one task,
// expansion, selector list or source list is.
const STEP_WORK = 128;
function* declarationIndexSteps(definitions, world, checkpoint, cache) {
  if (cache) { const cached = cachedDeclarations(definitions, world); if (cached) return cached; }
  const sources = new Map(), locations = new Set(), aliases = new Map(), reverseAliases = new Map();
  let work = 0;
  const tick = () => ++work % STEP_WORK === 0;
  const add = (kind, name, location) => {
    const key = `${kind}:${name}`, set = sources.get(key) ?? new Set(); set.add(location); sources.set(key, set);
  };
  const visit = function* (location, record) {
    checkpoint(); if (tick()) yield;
    locations.add(location);
    for (const kind of ['Object', 'NPC', 'Monster', 'Shop', 'Spawn']) for (const [name, quantity] of entries(record[kind])) {
      checkpoint(); if (tick()) yield;
      if (quantity !== false) add(kind, name, location);
    }
    for (const [section, data] of entries(record.Sections)) yield* visit(`${location}-${section}`, data);
  };
  for (const [id, record] of entries(definitions.chunks)) {
    yield* visit(id, record);
    if (/^\d+$/.test(id) && record.Name && definitions.chunks[record.Name]) {
      aliases.set(id, record.Name); const names = reverseAliases.get(record.Name) ?? []; names.push(id); reverseAliases.set(record.Name, names);
    }
  }
  for (const id of world?.chunks?.keys?.() ?? []) { checkpoint(); if (tick()) yield; locations.add(id); }
  for (const id of world?.areas?.keys?.() ?? []) { checkpoint(); if (tick()) yield; locations.add(id); }
  for (const [field, kind] of [['Objects', 'Object'], ['NPCs', 'NPC'], ['Monsters', 'Monster'], ['Shops', 'Shop'], ['Spawns', 'Spawn']]) {
    for (const [name, gates] of entries(definitions.taskUnlocks?.[field])) for (const [location] of entries(gates)) {
      checkpoint(); if (tick()) yield;
      if (locations.has(location)) add(kind, name, location);
    }
  }
  const value = { sources, locations, aliases, reverseAliases };
  checkpoint();
  if (cache) publishDeclarations(definitions, world, value);
  return value;
}

/** Location associations retain task status. They never simulate unlocking or
 * turn a clue location marker into proof of a doable step. */
function* chunkPlanningIndexSteps(definitions, result, world, isCurrent = () => true) {
  const checkpoint = () => { if (!isCurrent()) throw new Error('The viewed chunk changed while loading location evidence.'); };
  checkpoint();
  // The full builder keeps its established declaration cache (definitions are
  // treated as immutable here), now keyed by the world as well.
  const declarations = yield* declarationIndexSteps(definitions, world, checkpoint, true), byLocation = new Map(), clueLocations = new Map(), locationKeys = new Map();
  let accounting = planningSizer(), taskIdBytes;
  const canonical = canonicalFor(declarations.aliases);
  const keys = location => {
    const id = canonical(location);
    if (!locationKeys.has(id)) locationKeys.set(id, [...new Set([id, baseLocationId(id), ...(declarations.reverseAliases.get(id) ?? [])])]);
    return locationKeys.get(id);
  };
  const add = (task, location, reason) => {
    checkpoint();
    const id = canonical(location);
    if (!declarations.locations.has(id)) return;
    const locationBytes = planningStringBytes(id), reasonBytes = planningStringBytes(reason);
    for (const key of keys(id)) {
      let rows = byLocation.get(key);
      if (!rows) { rows = new Map(); byLocation.set(key, rows); accounting.location(key, byLocation.size); }
      let row = rows.get(task.id);
      if (!row) { row = { task, evidence: [] }; rows.set(task.id, row); accounting.row(taskIdBytes, rows.size); }
      if (!row.evidence.some(evidence => evidence.location === id && evidence.reason === reason)) {
        row.evidence.push({ location: id, reason }); accounting.evidence(locationBytes, reasonBytes, row.evidence.length);
      }
      rows.set(task.id, row); byLocation.set(key, rows);
    }
  };
  const expand = (kind, token) => {
    const clean = String(token).replace(/\*/g, '');
    return values(definitions.codeItems?.[`${kind}Plus`]?.[clean] ?? clean);
  };
  for (const task of result.tasks ?? []) {
    checkpoint();
    taskIdBytes = typeof task.id === 'string' ? planningStringBytes(task.id) : undefined;
    const record = task.record ?? {};
    for (const token of values(record.Chunks)) for (const location of expand('chunks', token)) add(task, location, 'Declared location requirement');
    for (const [field, kind, aliasKind] of [['Objects', 'Object', 'objects'], ['NPCs', 'NPC', 'npcs'], ['Monsters', 'Monster', 'monsters'], ['Monster', 'Monster', 'monsters'], ['Shops', 'Shop', 'shops'], ['Spawns', 'Spawn', 'items'], ['Items', 'Spawn', 'items']]) {
      for (const token of values(record[field])) for (const name of expand(aliasKind, token)) for (const location of declarations.sources.get(`${kind}:${name}`) ?? []) {
        checkpoint();
        // Rejected source candidates are work too. Yield/check them before
        // filtering so one task cannot monopolize the resident calculator.
        yield;
        if (Array.isArray(record.SourceLocations) && record.SourceLocations.some(selector => {
          checkpoint();
          return selector?.field === field && selector.name === name
            && (!Array.isArray(selector.locations) || !selector.locations.some(candidate => { checkpoint(); return candidate === location; }));
        })) continue;
        const plural = { Object: 'Objects', NPC: 'NPCs', Monster: 'Monsters', Shop: 'Shops', Spawn: 'Spawns' }[kind];
        const gates = definitions.taskUnlocks?.[plural]?.[name], gate = gates?.[location] ?? gates?.[baseLocationId(location)];
        const suffix = gate === false ? ' · Source is disabled by its declaration' : gate != null && gate !== true ? ' · An additional source-task gate is declared' : '';
        add(task, location, `${field === 'Items' ? 'Declared spawn for required item' : `Declared ${kind.toLowerCase()} requirement`}: ${name}${suffix}`);
      }
    }
    for (const source of task.sources ?? []) {
      for (const location of [source.location, ...values(source.locations)]) {
        checkpoint(); if (location) add(task, location, `Current engine source: ${source.name ?? source.source ?? source.kind ?? 'source'}`);
      }
      if (source.kind === 'chunks' && source.name) add(task, source.name, 'Current engine location evidence');
    }
    yield;
  }
  for (const [tier, markers] of entries(definitions.clues)) for (const [location, marker] of entries(markers)) {
    checkpoint();
    yield;
    const id = canonical(location);
    if (!declarations.locations.has(id)) continue;

    for (const key of keys(id)) {
      const rows = clueLocations.get(key) ?? []; rows.push({ tier, location: id, marker }); clueLocations.set(key, rows);
    }
    yield;
  }
  const index = { byLocation, clueLocations, canonical }, bytes = accounting.finish();
  checkpoint();
  accounting = undefined; taskIdBytes = undefined;
  if (bytes !== undefined) planningSizes.set(index, { bytes, baseline: new WeakRef(result), rows: new WeakRef(byLocation), clues: new WeakRef(clueLocations) });
  return index;
}

const NO_CHECKPOINT = () => {};
/** Location keys each task row would occupy in the full index's byLocation,
 * in a Map per task ID (insertion order follows `tasks`). Same rule as
 * chunkPlanningIndexSteps: canonical known location, then its key set. No
 * evidence, clues, size accounting or yields, so map badges skip that work. */
export function chunkPlanningTaskKeys(definitions, tasks, world) {
  const steps = declarationIndexSteps(definitions, world, NO_CHECKPOINT, true);
  let next; do { next = steps.next(); } while (!next.done);
  const declarations = next.value, canonical = canonicalFor(declarations.aliases);
  const locationKeys = declarations.locationKeys ??= new Map();
  const keys = location => {
    const id = canonical(location);
    let cached = locationKeys.get(id);
    if (!cached) {
      cached = [...new Set([id, baseLocationId(id), ...(declarations.reverseAliases.get(id) ?? [])])];
      locationKeys.set(id, cached);
    }
    return cached;
  };
  const expand = (kind, token) => {
    const clean = typeof token === 'string' && !token.includes('*') ? token : String(token).replace(/\*/g, '');
    return values(definitions.codeItems?.[`${kind}Plus`]?.[clean] ?? clean);
  };
  const byTask = new Map();
  for (const task of tasks ?? []) {
    let found = byTask.get(task.id);
    const add = location => {
      const id = canonical(location);
      if (!declarations.locations.has(id)) return;
      if (!found) byTask.set(task.id, found = new Set());
      const ks = keys(id);
      for (let i = 0; i < ks.length; i++) found.add(ks[i]);
    };
    const record = task.record ?? {};
    if (record.Chunks != null) for (const token of values(record.Chunks)) for (const location of expand('chunks', token)) add(location);
    const sourceLocations = Array.isArray(record.SourceLocations) ? record.SourceLocations : null;
    for (let fi = 0; fi < NAMED_FIELDS.length; fi++) {
      const [field, kind, aliasKind] = NAMED_FIELDS[fi];
      const raw = record[field];
      if (raw == null) continue;
      for (const token of values(raw)) for (const name of expand(aliasKind, token)) {
        const locs = declarations.sources.get(`${kind}:${name}`);
        if (!locs) continue;
        for (const location of locs) {
          if (sourceLocations && sourceLocations.some(selector => selector?.field === field && selector.name === name
            && (!Array.isArray(selector.locations) || !selector.locations.includes(location)))) continue;
          add(location);
        }
      }
    }
    const taskSources = task.sources;
    if (taskSources) {
      for (let i = 0; i < taskSources.length; i++) {
        const source = taskSources[i];
        if (source.location) add(source.location);
        const sLocs = source.locations;
        if (sLocs != null) {
          if (Array.isArray(sLocs)) { for (let j = 0; j < sLocs.length; j++) if (sLocs[j]) add(sLocs[j]); }
          else add(sLocs);
        }
        if (source.kind === 'chunks' && source.name) add(source.name);
      }
    }
  }
  return byTask;
}

// Static reverse lookups for one declaration index. They apply the full
// builder's exact location rule (canonical id, known location, key set), so a
// per-chunk answer can skip every declared source that cannot reach the key.
const lookupIndexes = new WeakMap();
const NAMED_FIELDS = [['Objects', 'Object', 'objects'], ['NPCs', 'NPC', 'npcs'], ['Monsters', 'Monster', 'monsters'], ['Monster', 'Monster', 'monsters'], ['Shops', 'Shop', 'shops'], ['Spawns', 'Spawn', 'items'], ['Items', 'Spawn', 'items']];
const PLURAL = { Object: 'Objects', NPC: 'NPCs', Monster: 'Monsters', Shop: 'Shops', Spawn: 'Spawns' };
const EMPTY_SET = new Set();
function* lookupIndexSteps(definitions, declarations, checkpoint, cache) {
  if (cache) { const cached = lookupIndexes.get(declarations); if (cached) return cached; }
  const { aliases, locations } = declarations, canonical = canonicalFor(aliases);
  let work = 0;
  const tick = () => ++work % STEP_WORK === 0;
  // Share every reverse mapping by canonical location instead of expanding
  // across every alias of the same destination (which would be O(A^2) when
  // many aliases share a canonical target).
  const canonicalLocs = new Set(), sectionsByBase = new Map(), namesByCanonical = new Map(), cluesByCanonical = new Map();
  const file = (map, key, value) => { let set = map.get(key); if (!set) map.set(key, set = new Set()); set.add(value); };
  for (const loc of locations) {
    checkpoint(); if (tick()) yield;
    const c = canonical(loc);
    if (!canonicalLocs.has(c)) {
      canonicalLocs.add(c);
      const base = baseLocationId(c);
      if (base !== c) file(sectionsByBase, base, c);
    }
  }
  for (const [kindName, sourceLocations] of declarations.sources) for (const location of sourceLocations) {
    checkpoint(); if (tick()) yield;
    const id = canonical(location);
    if (locations.has(id)) file(namesByCanonical, canonical(id), kindName);
  }
  let clueSeq = 0;
  for (const [tier, markers] of entries(definitions.clues)) for (const [location, marker] of entries(markers)) {
    checkpoint(); if (tick()) yield;
    const id = canonical(location);
    if (!locations.has(id)) continue;
    const c = canonical(id);
    let rows = cluesByCanonical.get(c); if (!rows) cluesByCanonical.set(c, rows = []);
    rows.push({ seq: clueSeq++, tier, location: id, marker });
  }
  const value = { aliases, locations, canonicalLocs, sectionsByBase, namesByCanonical, cluesByCanonical, plans: new WeakMap() };
  // Publish only a completed build: a cancelled one must not leave partial maps.
  checkpoint();
  if (cache) lookupIndexes.set(declarations, value);
  return value;
}

/** One location key's planning rows and clue markers, exactly as the full
 * index files them under that key (row order, evidence order, first row per
 * task ID). No full-world location map is built.
 *
 * By default every call reads `definitions`, `world` and each task record
 * afresh. `immutable: true` reuses the static maps and per-record expansions
 * across calls, keyed by the definitions, world and record objects. Pass it
 * only when none of them changes afterwards (the calculator worker). */
export function* chunkPlanningLookupSteps(definitions, result, world, chunkId, isCurrent = () => true, { immutable = false } = {}) {
  const checkpoint = () => { if (!isCurrent()) throw new Error('The viewed chunk changed while loading location evidence.'); };
  checkpoint();
  const declarations = yield* declarationIndexSteps(definitions, world, checkpoint, immutable);
  const lookup = yield* lookupIndexSteps(definitions, declarations, checkpoint, immutable);
  const canonical = canonicalFor(lookup.aliases);
  const target = String(chunkId), rows = new Map();
  const plans = immutable ? lookup.plans : new WeakMap();
  let work = 0;
  const tick = () => ++work % STEP_WORK === 0;
  // Every canonical location c whose full-builder key set [c, base(c), ...reverseAliases(c)]
  // contains target satisfies c === target, base(c) === target, or aliases.get(target) === c.
  const targetCanonicals = new Set();
  if (lookup.canonicalLocs.has(target)) targetCanonicals.add(target);
  const aliased = lookup.aliases.get(target);
  if (aliased !== undefined && lookup.canonicalLocs.has(aliased)) targetCanonicals.add(aliased);
  for (const sec of lookup.sectionsByBase.get(target) ?? EMPTY_SET) {
    if (tick()) { checkpoint(); yield; }
    targetCanonicals.add(sec);
  }
  let names;
  if (targetCanonicals.size === 1) {
    for (const c of targetCanonicals) names = lookup.namesByCanonical.get(c);
  } else if (targetCanonicals.size > 1) {
    for (const c of targetCanonicals) {
      const set = lookup.namesByCanonical.get(c);
      if (!set) continue;
      if (!names) names = new Set();
      for (const key of set) {
        if (tick()) { checkpoint(); yield; }
        names.add(key);
      }
    }
  }
  const matchLocation = location => {
    const id = canonical(location);
    return lookup.locations.has(id) && targetCanonicals.has(canonical(id)) ? id : undefined;
  };
  const add = (task, location, reason) => {
    const id = matchLocation(location);
    if (id === undefined) return;
    let row = rows.get(task.id);
    if (!row) { row = { task, evidence: [] }; rows.set(task.id, row); }
    if (!row.evidence.some(evidence => evidence.location === id && evidence.reason === reason)) row.evidence.push({ location: id, reason });
  };
  // A record's expanded declarations depend only on the record, codeItems and
  // the declared sources, so each record is expanded once per call (in the
  // full builder's order). Immutable callers keep the plan for later keys.
  const plan = function* (record) {
    let value = plans.get(record);
    if (value) return value;
    const expand = (kind, token) => {
      const clean = String(token).replace(/\*/g, '');
      return values(definitions.codeItems?.[`${kind}Plus`]?.[clean] ?? clean);
    };
    const chunks = [], named = [];
    for (const token of values(record.Chunks)) for (const location of expand('chunks', token)) {
      if (tick()) { checkpoint(); yield; }
      chunks.push(location);
    }
    for (const [field, kind, aliasKind] of NAMED_FIELDS) for (const token of values(record[field])) for (const name of expand(aliasKind, token)) {
      if (tick()) { checkpoint(); yield; }
      const key = `${kind}:${name}`;
      if (declarations.sources.has(key)) named.push([field, kind, name, key]);
    }
    value = { chunks, named };
    // Only a completed plan is kept.
    if (cacheable(record)) plans.set(record, value);
    return value;
  };
  for (const task of result.tasks ?? []) {
    if (tick()) { checkpoint(); yield; }
    const record = task.record ?? {}, { chunks, named } = yield* plan(record);
    for (const location of chunks) {
      if (tick()) { checkpoint(); yield; }
      add(task, location, 'Declared location requirement');
    }
    if (names) for (const [field, kind, name, key] of named) {
      if (tick()) { checkpoint(); yield; }
      if (!names.has(key)) continue;
      for (const location of declarations.sources.get(key)) {
        if (tick()) { checkpoint(); yield; }
        if (matchLocation(location) === undefined) continue;
        // A selector for this field and name rejects every source it does not list.
        let rejected = false;
        if (Array.isArray(record.SourceLocations)) for (const selector of record.SourceLocations) {
          if (tick()) { checkpoint(); yield; }
          if (selector?.field !== field || selector.name !== name) continue;
          rejected = true;
          if (Array.isArray(selector.locations)) for (const candidate of selector.locations) {
            if (tick()) { checkpoint(); yield; }
            if (candidate === location) { rejected = false; break; }
          }
          if (rejected) break;
        }
        if (rejected) continue;
        const gates = definitions.taskUnlocks?.[PLURAL[kind]]?.[name], gate = gates?.[location] ?? gates?.[baseLocationId(location)];
        const suffix = gate === false ? ' · Source is disabled by its declaration' : gate != null && gate !== true ? ' · An additional source-task gate is declared' : '';
        add(task, location, `${field === 'Items' ? 'Declared spawn for required item' : `Declared ${kind.toLowerCase()} requirement`}: ${name}${suffix}`);
      }
    }
    // Reasons are built only for locations that reach the key.
    const sources = task.sources;
    if (sources) for (const source of sources) {
      if (tick()) { checkpoint(); yield; }
      if (source.location && matchLocation(source.location) !== undefined) add(task, source.location, `Current engine source: ${source.name ?? source.source ?? source.kind ?? 'source'}`);
      if (source.locations != null) for (const location of values(source.locations)) {
        if (tick()) { checkpoint(); yield; }
        if (location && matchLocation(location) !== undefined) add(task, location, `Current engine source: ${source.name ?? source.source ?? source.kind ?? 'source'}`);
      }
      if (source.kind === 'chunks' && source.name) add(task, source.name, 'Current engine location evidence');
    }
  }
  checkpoint();
  const clueEntries = [];
  for (const c of targetCanonicals) {
    for (const clue of lookup.cluesByCanonical.get(c) ?? []) {
      if (tick()) { checkpoint(); yield; }
      clueEntries.push(clue);
    }
  }
  if (targetCanonicals.size > 1 && clueEntries.length > 1) clueEntries.sort((a, b) => a.seq - b.seq);
  const clueLocations = clueEntries.map(({ tier, location, marker }) => ({ tier, location, marker }));
  return { rows: [...rows.values()], clueLocations };
}

export function chunkPlanningLookup(definitions, result, world, chunkId, options) {
  const steps = chunkPlanningLookupSteps(definitions, result, world, chunkId, undefined, options);
  let next; do { next = steps.next(); } while (!next.done); return next.value;
}

export function buildChunkPlanningIndex(definitions, result, world) {
  const steps = chunkPlanningIndexSteps(definitions, result, world);
  let next; do { next = steps.next(); } while (!next.done); return next.value;
}

/** Explicit planning views build the same index in small slices so input and
 * map painting can continue while the full location evidence is processed. */
export async function buildChunkPlanningIndexIncremental(definitions, result, world, isCurrent = () => true,
  yieldControl = () => new Promise(resolve => typeof requestAnimationFrame === 'function' ? requestAnimationFrame(resolve) : setTimeout(resolve, 0))) {
  const steps = chunkPlanningIndexSteps(definitions, result, world, isCurrent);
  let started = performance.now();
  for (;;) {
    const next = steps.next(); if (next.done) return next.value;
    if (performance.now() - started < 8) continue;
    await yieldControl();
    if (!isCurrent()) throw new Error('The viewed chunk changed while loading location evidence.');
    started = performance.now();
  }
}

