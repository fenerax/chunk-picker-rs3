// Compiles app/tasks/access.mjs collectAccessResources (the collectSources:true
// tail of calculateAccess) into monotone gates for one compiled access slot.
// Every collect(kind, name, location) path becomes a gate on the triple
// "kind\0name\0location"; entity presence is the OR of its triples. The
// reference's "location already published" short-cut is a union, so the
// least-fixpoint reading matches it. Scope: no backlogs, no manual monsters,
// no section overrides (asserted by the binder).
import { membershipSourceBlocker } from '../../data/access-policy.mjs';
import { sourceMembershipBlocker } from '../../data/source-membership.mjs';

const KINDS = { Object: 'objects', NPC: 'npcs', Monster: 'monsters', Shop: 'shops', Spawn: 'spawns' };
const PLURALS = { Object: 'Objects', NPC: 'NPCs', Monster: 'Monsters', Shop: 'Shops', Spawn: 'Spawns' };
const SECTION = /^(\d+)-(\d+)$/;
const entries = value => value && typeof value === 'object' ? Object.entries(value) : [];
const baseOf = id => { const dash = id.indexOf('-'); return dash < 0 ? id : id.slice(0, dash); };
export const tripleKey = (kind, name, location) => `${kind}\u0000${name}\u0000${location}`;
/**
 * collect()'s source backlog check of one entity (the focused member's
 * sourceBacklogs; a Spawn's item too). It depends only on (kind, name), so
 * state-compiler.mjs applies it once per consumed fact (entity presence or
 * triple) instead of at every collected placement: the per-location gates
 * stay shared and hash-cons across entities.
 */
export const entityOpen = (B, sourceOpen, kind, name) => KINDS[kind]
  ? B.and([sourceOpen(KINDS[kind], name), kind === 'Spawn' ? sourceOpen('items', name) : B.TRUE]) : B.TRUE;

/** Static source tables of one (cache or legacy) access index. */
export function prepareResources(P) {
  const ix = P.ix, { definitions, nodes, resolve } = ix;
  // accessSourceBlocker(kind, name, location, true): blocked under f2p -> members only.
  const f2pBlocked = (kind, name, location) => !!(membershipSourceBlocker(kind, name, location, true) ?? sourceMembershipBlocker(kind, name, true));
  const nodeSources = [], clueNodes = [];
  for (const [id, node] of nodes) {
    const data = node?.data;
    if (!data) continue;
    for (const kind of Object.keys(KINDS)) {
      const bucket = data[kind];
      if (!bucket || typeof bucket !== 'object') continue;
      for (const name in bucket) if (Object.hasOwn(bucket, name) && bucket[name] !== false) nodeSources.push({ kind, name, id });
    }
    if (data.Clue && typeof data.Clue === 'object') for (const tier in data.Clue) if (Object.hasOwn(data.Clue, tier) && (Number(data.Clue[tier]) || 0) > 0) clueNodes.push({ tier, id });
  }
  const catalogues = [ix.world.cacheResources, ix.world.cacheArchaeology].filter(Boolean);
  const componentResources = [], retainedSources = [];
  for (const catalogue of catalogues) {
    for (const [component, group] of catalogue.byComponent) for (const resource of group.values()) componentResources.push({ component, resource });
    for (const groups of catalogue.byChunk.values()) for (const resource of groups.values()) for (const source of resource.retainedSources) {
      retainedSources.push({ resource, location: resolve(source.location), original: source.location });
    }
  }
  const unlockAdds = [];
  for (const kind of Object.keys(KINDS)) for (const [name, locations] of entries(definitions.taskUnlocks?.[PLURALS[kind]])) for (const [location, gate] of entries(locations)) {
    if (kind === 'Object' && catalogues.some(catalogue => catalogue.superseded.get(resolve(location))?.has(name) || catalogue.replacedGateSources.has(`${location}\u0000${name}`))) continue;
    unlockAdds.push({ kind, name, location: resolve(location), gate });
  }
  const telegrab = [];
  for (const [name, locations] of entries(definitions.codeItems?.telegrabSpawns)) for (const [location, gate] of entries(locations)) telegrab.push({ name, location: resolve(location), gate });
  return { f2pBlocked, nodeSources, clueNodes, componentResources, retainedSources, unlockAdds, telegrab, membersOnlyBases: ix.membersOnlyBases };
}

/**
 * Resource gates of one slot. slot = compileAccessSlot result; opts: { cond, MEM, sourceOpen(kind, name), retAcc(id) }.
 * Both compiled slots read the focused member's source backlogs (calculateAccess collect):
 * the per-entity check is left to the fact readers (entityOpen), and the
 * per-resource one (any backlogged spelling) is compiled here.
 * Returns { triples: Map key -> gate, presence: Map "kind\0name" -> gate, clues: Map tier -> gate }.
 */
export function compileResources(B, P, R, slot, { cond, MEM, sourceOpen, retAcc }) {
  const { definitions } = P.ix;
  const invalid = P.ix.invalidSourceGates;
  const acc = id => slot.acc.get(id) ?? B.FALSE;
  const tripleIn = new Map();
  const push = (key, g) => { if (g === B.FALSE) return; if (!tripleIn.has(key)) tripleIn.set(key, []); tripleIn.get(key).push(g); };
  const gateMemo = new Map();
  // collect()'s fixed policy checks after location admission.
  const collectGate = (kind, name, location, gateLocations = []) => {
    if (kind === 'Shop' && name.includes('^')) return B.FALSE;
    const memoKey = `${kind}\u0000${name}\u0000${location}\u0000${gateLocations.join('\u0001')}`;
    let g = gateMemo.get(memoKey);
    if (g !== undefined) return g;
    const parts = [R.f2pBlocked(kind, name, location) ? MEM : B.TRUE];
    if (invalid.has(`${kind}:${name}`)) parts.push(B.FALSE);
    const sourceGates = definitions.taskUnlocks?.[PLURALS[kind]]?.[name];
    if (sourceGates) {
      const gate = sourceGates[location];
      const fallback = gate === undefined && SECTION.test(location) ? sourceGates[location.match(SECTION)[1]] : undefined;
      parts.push(cond.requirements(gate ?? fallback));
      for (const original of gateLocations) parts.push(cond.requirements(sourceGates[original] ?? sourceGates[baseOf(original)]));
    }
    g = B.and(parts); gateMemo.set(memoKey, g);
    return g;
  };
  const collect = (kind, name, location, at, gateLocations) => push(tripleKey(kind, name, location), B.and([at, collectGate(kind, name, location, gateLocations)]));
  const resourceGate = (resource, location, gateLocations, retainedRoute) => {
    const parts = [resource.members === true || !retainedRoute && Object.hasOwn(resource, 'members') && resource.members !== false ? MEM : B.TRUE];
    const objectUnlocks = definitions.taskUnlocks?.Objects;
    // One backlogged spelling blocks the whole physical resource.
    for (const name of resource.names) parts.push(sourceOpen('objects', name));
    for (const name of resource.names) {
      if (invalid.has(`Object:${name}`)) return B.FALSE;
      const objectGates = objectUnlocks?.[name];
      if (!objectGates) continue;
      parts.push(cond.requirements(objectGates[location]), cond.requirements(objectGates[baseOf(location)]));
      for (const gateLocation of gateLocations) parts.push(cond.requirements(objectGates[gateLocation]));
    }
    return B.and(parts);
  };
  const collectResource = (resource, location, at, gateLocations = [], retainedRoute = false) => {
    const g = B.and([at, resourceGate(resource, location, gateLocations, retainedRoute)]);
    if (g === B.FALSE) return;
    for (const name of resource.names) collect('Object', name, location, g, gateLocations);
  };
  for (const { kind, name, id } of R.nodeSources) collect(kind, name, id, acc(id), []);
  for (const { component, resource } of R.componentResources) {
    const walked = slot.walked.get(component);
    if (walked !== undefined) collectResource(resource, component, walked, resource.gateLocations ?? []);
  }
  for (const { resource, location, original } of R.retainedSources) {
    const at = B.and([B.or([acc(location), retAcc(location)]), R.membersOnlyBases?.has(baseOf(location)) ? MEM : B.TRUE]);
    collectResource(resource, location, at, [original], true);
  }
  for (const { kind, name, location, gate } of R.unlockAdds) collect(kind, name, location, B.and([acc(location), cond.requirements(gate)]), []);
  for (const { name, location, gate } of R.telegrab) collect('Spawn', name, location, B.and([acc(location), cond.requirements(gate)]), []);
  const triples = new Map([...tripleIn].map(([key, list]) => [key, B.or(list)]));
  const presenceIn = new Map();
  for (const [key, g] of triples) {
    const entity = key.slice(0, key.lastIndexOf('\u0000'));
    if (!presenceIn.has(entity)) presenceIn.set(entity, []);
    presenceIn.get(entity).push(g);
  }
  const presence = new Map([...presenceIn].map(([key, list]) => [key, B.or(list)]));
  const clueIn = new Map();
  for (const { tier, id } of R.clueNodes) { if (!clueIn.has(tier)) clueIn.set(tier, []); clueIn.get(tier).push(acc(id)); }
  const clues = new Map([...clueIn].map(([tier, list]) => [tier, B.or(list)]));
  return { triples, presence, clues };
}
