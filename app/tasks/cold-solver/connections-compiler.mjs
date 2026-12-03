// Compiles core/territory.mjs evaluatePartnerConnections and
// app/tasks/access.mjs walkingConnections into monotone gates of the shared
// builder (gates.mjs). Scope: access.transport off (no typed routes or
// journey costs), no member teleports, no section overrides — the synthetic
// fixture shape. A lodestone with more than one landing component would need
// a first-match choice; prepareConnections asserts there is none.
import { isWalkingSectionEdge } from '../../core/map-boundaries.mjs';
import { surfaceLodestones } from '../../data/lodestones.mjs';

const baseOf = id => { const dash = id.indexOf('-'); return dash < 0 ? id : id.slice(0, dash); };
const SURF = /^\d+(?:-\d+)?$/;

/** walkingConnections(index, validTasks) as gates: Map "from\0to" -> gate.
 * filter(from, to) is the static retained resourceBoundaryAllowed check. */
export function compileWalkingRoutes(B, P, cond, task, filter = () => true) {
  const { reverse, connectors, world, cw, cache } = P;
  const out = new Map();
  const push = (from, to, g) => {
    if (g === B.FALSE || !filter(from, to)) return;
    const key = `${from}\u0000${to}`;
    if (!out.has(key)) out.set(key, []);
    out.get(key).push(g);
  };
  for (const [from, edges] of reverse) if (SURF.test(from)) for (const edge of edges) {
    if (edge.via !== 'connect' || !SURF.test(edge.to)) continue;
    if (cache) {
      const [base, part = '0'] = edge.to.split('-');
      const kind = world.sectionRoutes?.get(`${base}-${part}`)?.get(from);
      if (kind && kind !== 'walking') continue;
      if (cond.allowedWithoutTasks(edge.gate) && cw.topology.has(base) && !cw.fallback.has(base) && !cw.fallback.has(baseOf(from))) continue;
      if (!P.compLoc(from).length || !P.compLoc(edge.to).length) continue;
    }
    push(from, edge.to, cond.connection(edge.gate));
  }
  for (const connector of connectors) {
    const t = task(`Nonskill\u0000${connector.label}`);
    const locations = connector.locations.filter(id => SURF.test(id));
    for (const from of locations) for (const to of locations) if (from !== to) push(from, to, t);
  }
  return new Map([...out].map(([key, list]) => [key, B.or(list)]));
}

/** Static tables. Cache: the recursive component-node world; retained:
 * index.retainedResourceWorld (legacy section/base nodes). */
export function prepareConnections(P, { retainedWorld = null, claimable }) {
  const cache = P.cache, cw = P.cw;
  const world = cache ? { ...P.world, cacheWalking: undefined, componentNodes: true, sectionTopology: cw.topology, sectionRoutes: new Map() } : retainedWorld;
  // Candidate nodes (ownerNodes of any owner): id -> base.
  const ids = new Map();
  if (cache) {
    for (const c of P.walkIds) if (!cw.blockedRegions?.has(baseOf(c)) && (cw.components.has(c) || cw.fallback.has(baseOf(c)) && c.includes('-'))) ids.set(c, baseOf(c));
  } else for (const base of claimable) {
    if (!world.chunks.has(base) || world.surface && !world.surface.has(base)) continue;
    const topology = world.sectionTopology?.get(base);
    const parts = topology && !topology.has('0') ? [...topology.keys()].map(part => `${base}-${part}`) : [base];
    for (const id of parts) ids.set(id, base);
  }
  const byBase = new Map();
  for (const [id, base] of ids) { if (!byBase.has(base)) byBase.set(base, []); byBase.get(base).push(id); }
  const neighbour = (from, to) => baseOf(from) === baseOf(to) || (world.neighbors.get(baseOf(from)) ?? []).includes(baseOf(to));
  const topoEdges = [];
  for (const target of ids.keys()) {
    const [base, part = '0'] = target.split('-');
    for (const source of world.sectionTopology?.get(base)?.get(part) ?? []) {
      if (!isWalkingSectionEdge(world, base, part, source)) continue;
      const sources = source.includes('-') && !source.endsWith('-0') ? [source] : byBase.get(baseOf(source)) ?? [];
      for (const from of sources) if (ids.has(from) && neighbour(from, target)) topoEdges.push([from, target]);
    }
  }
  // Route endpoints (legacy ids) -> candidate node pairs.
  const routePairs = (from, to) => {
    let pairs;
    if (cache) {
      pairs = [];
      for (const s of P.compLoc(from)) for (const t of P.compLoc(to)) if (cw.topology.get(baseOf(t))?.get(t.split('-')[1])?.includes(s)) pairs.push([s, t]);
    } else {
      const sources = from.includes('-') ? [from] : byBase.get(from) ?? [], targets = to.includes('-') ? [to] : byBase.get(to) ?? [];
      pairs = sources.flatMap(s => targets.map(t => [s, t]));
    }
    return pairs.filter(([s, t]) => ids.has(s) && ids.has(t) && neighbour(s, t));
  };
  // Lodestone landing nodes.
  const stones = [];
  for (const stone of surfaceLodestones) {
    if (!world.chunks.has(stone.chunkId)) continue;
    const location = stone.location ?? stone.chunkId;
    let to;
    if (cache) {
      const landing = P.compLoc(location, true);
      if (landing.length > 1) throw new Error(`assertScope: lodestone ${stone.name} has ${landing.length} landing components`);
      to = landing[0];
    } else {
      // landing(): exact node, else its base node, else `${base}-1`; base and
      // section forms of one base are exclusive in ownerNodes.
      const sectionForm = (byBase.get(baseOf(location)) ?? []).some(id => id.includes('-'));
      to = location.includes('-') ? (sectionForm ? location : baseOf(location)) : sectionForm ? `${location}-1` : location;
    }
    if (to && ids.has(to)) stones.push({ name: stone.name, f2p: stone.f2p === true, to });
  }
  return { cache, ids, byBase, topoEdges, routePairs, stones };
}

/**
 * evaluatePartnerConnections as gates. opts: { members: [{ claim(base), section(id) }]
 * (index 0 = focused; section(id) = the owner's travel section/component gate),
 * routes: Map "from\0to" -> gate (compileWalkingRoutes), MEM }.
 */
export function compileConnections(B, C, { members, routes, MEM }) {
  const nodeOf = new Map(), personal = new Map();
  for (const [id, base] of C.ids) {
    const per = members.map(member => B.and([member.claim(base), C.cache || id.includes('-') ? member.section(id) : B.TRUE]));
    const g = B.or(per);
    if (g === B.FALSE) continue;
    nodeOf.set(id, g); personal.set(id, per[0]);
  }
  const edgeGates = new Map();
  const addEdge = (from, to, g) => {
    if (!nodeOf.has(from) || !nodeOf.has(to) || g === B.FALSE) return;
    const key = `${from}\u0000${to}`;
    if (!edgeGates.has(key)) edgeGates.set(key, []);
    edgeGates.get(key).push(g);
  };
  for (const [from, to] of C.topoEdges) addEdge(from, to, B.TRUE);
  for (const [key, g] of routes) { const [from, to] = key.split('\u0000'); for (const [s, t] of C.routePairs(from, to)) addEdge(s, t, g); }
  const out = new Map(), back = new Map(), outIn = new Map(), backIn = new Map();
  for (const id of nodeOf.keys()) {
    out.set(id, B.placeholder()); back.set(id, B.placeholder());
    outIn.set(id, [personal.get(id)]); backIn.set(id, [personal.get(id)]);
  }
  for (const [key, list] of edgeGates) {
    const [from, to] = key.split('\u0000');
    const e = B.and([nodeOf.get(from), nodeOf.get(to), B.or(list)]);
    outIn.get(to).push(B.and([out.get(from), e]));
    backIn.get(from).push(B.and([back.get(to), e]));
  }
  for (const [id, g] of out) B.setOr(g, outIn.get(id));
  for (const [id, g] of back) B.setOr(g, backIn.get(id));
  // An activated lodestone reached both ways is a return leg for every out node.
  const returnLeg = B.or(C.stones.filter(stone => out.has(stone.to))
    .map(stone => B.and([stone.f2p ? B.TRUE : MEM, out.get(stone.to), back.get(stone.to)])));
  const connected = new Map(), baseIn = new Map();
  for (const id of nodeOf.keys()) {
    const g = B.and([out.get(id), B.or([back.get(id), returnLeg])]);
    connected.set(id, g);
    const base = C.ids.get(id);
    if (!baseIn.has(base)) baseIn.set(base, []);
    baseIn.get(base).push(g);
  }
  const bases = new Map([...baseIn].map(([base, list]) => [base, B.or(list)]));
  return { node: nodeOf, out, back, connected, bases, returnLeg };
}
