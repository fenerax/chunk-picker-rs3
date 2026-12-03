// Transport: static tables for the solver-side transport kernel
// (rust/cold-solver/src/transport.rs, mirrored by rust/cold-solver/src/transport.rs).
// Everything here depends only on the compiled worlds and the route catalogue;
// facts, claims, rules and gate states are bound per solve.
//
// Worlds (one node universe each; names are the reference's own ids):
//   0 W0  cache surface world (calculateAccess own slots; partner connections' focused reach)
//   1 W1  retained legacy world (calculateAccess retained slots)
//   2 W2  retainedResourceWorld (retained partner connections)
//   3 W3  component world of evaluatePartnerConnections' cache recursion
//         (cacheWalking undefined, componentNodes, sectionTopology = cache topology)
// Routes are evaluated in W0, W1 and W2; W3 reuses the W0 rows (typedRoutes).
import { resolveTransportStation } from '../../core/transport-access.mjs';
import { componentLocations } from '../../core/cache-surface.mjs';
import { isWalkingSectionEdge, sectionIsFree } from '../../core/map-boundaries.mjs';
import { automaticConfirmationRequiresDeclaration, automaticRouteGroup } from '../../core/automatic-transport.mjs';

const baseOf = id => { const dash = id.indexOf('-'); return dash < 0 ? id : id.slice(0, dash); };
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export const FIELDS = ['levels', 'quests', 'items', 'currencies', 'conditions', 'confirmations'];
export const F = { LEVELS: 0, QUESTS: 1, ITEMS: 2, CURRENCIES: 3, CONDITIONS: 4, CONFIRMATIONS: 5, MEMBERSHIP: 6 };
// Route flags.
export const RT = { GLOBAL: 1, BIDI: 2, CONSUMABLE: 4, STATIC_UNKNOWN: 8, F2P_UNMET: 16, F2P_UNKNOWN: 32, LODESTONE: 64,
  CARPET: 128, RETURN_KIND: 256 /* teleport | lodestone | portal */, F2P_ROUTE: 512, MEMBERS_ROUTE: 1024 };
// Requirement entry flags.
export const RQ = { PERSONAL: 1, KEEP_PHYSICAL: 2, MEMBERSHIP: 4 };
// Per-world route endpoint flags.
export const EP = { FROM_FAIL: 1, TO_FAIL: 2, TO_PLANNING_DROP: 4, FROM_NOT_FREE: 8, TO_NOT_FREE: 16, ROLL_F2P_OK: 32 };
// Node flags.
export const NF = { FREE_P: 1, BLOCKED_REGION: 2, TOPO_TARGET: 4, ZERO_BASE: 8, FREE_S: 16, SURFACE_BASE: 32, NUMERIC: 64 };
// Automatic grant kinds.
export const GK = { ALWAYS: 0, CLAUSES: 1, LODE_REACH: 2 };

const PLANNING_DROP = new Set(['station coordinate needs exact decoded tile evidence', 'station selector has unresolved or multiple components', 'split station needs a verified section']);
const KINDS = new Set(['canoe', 'boat', 'ferry', 'carpet', 'cart', 'glider', 'balloon', 'portal', 'shortcut', 'stairs', 'ladder', 'cave', 'teleport', 'lodestone']);
const NUMERIC_ID = /^\d+(?:-\d+)?$/;

/**
 * ix: the compiled access index (roots.accessIndex); catalogue: the transport
 * route catalogue; lodestones: surfaceLodestones; bases: names.bases (claimable
 * universe); extraIds(w): extra node names a world must know (e.g. legacy ids).
 */
export function buildTransportTables({ ix, catalogue, lodestones, bases, extraIds = () => [] }) {
  const w0 = ix.world, cw = w0.cacheWalking;
  const w3 = { ...w0, cacheWalking: undefined, componentNodes: true, sectionTopology: cw.topology, sectionRoutes: new Map() };
  const worlds = [w0, ix.retained.world, ix.retainedResourceWorld, w3];
  const baseIndex = new Map(bases.map((b, i) => [b, i]));
  const stations = new Map((catalogue.stations ?? []).map(station => [station.id, station]));
  const routes = catalogue.routes ?? [];
  if ((catalogue.pendingRoutes ?? []).length || (catalogue.unresolvedDestinations ?? []).length) {
    // Pending/unresolved rows are never available and add no edge; they only
    // matter to display. Rows beyond the catalogue are not compiled.
  }

  // ---- atoms and cost dimensions ---------------------------------------------
  const atoms = [], atomIndex = new Map();
  const atom = (field, key) => {
    const k = `${field}\u0000${key}`;
    let a = atomIndex.get(k);
    if (a === undefined) { a = atoms.length; atoms.push([field, key]); atomIndex.set(k, a); }
    return a;
  };
  const dims = [], dimIndex = new Map();
  const dim = key => { let d = dimIndex.get(key); if (d === undefined) { d = dims.length; dims.push(key); dimIndex.set(key, d); } return d; };
  const membership = atom(F.MEMBERSHIP, 'membership');

  // ---- per-route static evaluation (world independent) -----------------------
  const R = routes.length;
  const rFlags = new Uint32Array(R), rKind = [];
  const req = [], cost = [], grants = [];
  routes.forEach((route, r) => {
    let flags = 0;
    if (route.from === null) flags |= RT.GLOBAL;
    if (route.bidirectional === true) flags |= RT.BIDI;
    if (route.consumable === true) flags |= RT.CONSUMABLE;
    if (route.kind === 'lodestone') flags |= RT.LODESTONE;
    if (route.kind === 'carpet') flags |= RT.CARPET;
    if (['teleport', 'lodestone', 'portal'].includes(route.kind)) flags |= RT.RETURN_KIND;
    if (route.f2p === true) flags |= RT.F2P_ROUTE;
    if (route.members === true) flags |= RT.MEMBERS_ROUTE;
    if (!KINDS.has(route.kind)) flags |= RT.STATIC_UNKNOWN;
    if (route.members === true || route.f2p === false) flags |= RT.F2P_UNMET; else if (route.f2p !== true) flags |= RT.F2P_UNKNOWN;
    rKind.push(route.kind);
    const list = [], costs = new Map();
    const personal = (field, key, needed) => {
      const keep = field === F.CONFIRMATIONS && automaticConfirmationRequiresDeclaration(key);
      list.push([atom(field, key), needed, RQ.PERSONAL | (keep ? RQ.KEEP_PHYSICAL : 0)]);
    };
    // route.members under members rules requires conditions.membership = !f2p,
    // which always holds there; it is not compiled.
    const rq = route.requirements;
    if (!object(rq)) flags |= RT.STATIC_UNKNOWN;
    else {
      for (const field of Object.keys(rq)) if (!FIELDS.includes(field) && field !== 'fare') flags |= RT.STATIC_UNKNOWN;
      for (const [skill, level] of Object.entries(rq.levels ?? {})) {
        if (!Number.isSafeInteger(level) || level < 1) flags |= RT.STATIC_UNKNOWN; else personal(F.LEVELS, skill, level);
      }
      for (const quest of rq.quests ?? []) typeof quest === 'string' ? personal(F.QUESTS, quest, true) : flags |= RT.STATIC_UNKNOWN;
      for (const item of rq.items ?? []) {
        const name = typeof item === 'string' ? item : item.name ?? item.id;
        const count = typeof item === 'string' ? 1 : item.quantity ?? item.count ?? 1;
        if (typeof name !== 'string' || !Number.isSafeInteger(count) || count < 1) flags |= RT.STATIC_UNKNOWN;
        else { personal(F.ITEMS, name, count); if (item.consumed === true || route.consumable === true) costs.set(dim(`items:${name}`), (costs.get(dim(`items:${name}`)) ?? 0) + count); }
      }
      if (rq.fare !== null && rq.fare !== undefined) {
        const currency = rq.fare.currency ?? rq.fare.item ?? 'coins', amount = rq.fare.amount;
        if (!Number.isSafeInteger(amount) || amount < 0) flags |= RT.STATIC_UNKNOWN;
        else if (amount > 0) { personal(F.CURRENCIES, currency, amount); costs.set(dim(`currencies:${currency}`), amount); }
      }
      for (const [field, code] of [['conditions', F.CONDITIONS], ['confirmations', F.CONFIRMATIONS]]) for (const value of rq[field] ?? []) {
        const key = typeof value === 'string' ? value : value?.id;
        if (typeof key !== 'string') flags |= RT.STATIC_UNKNOWN;
        else if (code === F.CONDITIONS && key === 'membership') list.push([membership, true, RQ.MEMBERSHIP]);   // actual = !f2p
        else personal(code, key, true);
      }
    }
    if (route.consumable === true && !costs.size) costs.set(dim(`uses:${route.id}`), 1);
    if (route.from === null && !(rq?.confirmations ?? []).length) personal(F.CONFIRMATIONS, route.id, true);
    rFlags[r] = flags; req.push(list); cost.push([...costs]);
    // automaticRouteFacts grants: [confirmation atom, kind, clauses [[atom, need]...]...]
    const g = [];
    const confirmations = rq?.confirmations ?? [];
    const metadata = route.automatic, activation = metadata?.activation;
    const itemNeed = item => [atom(F.ITEMS, typeof item === 'string' ? item : item.name), typeof item === 'string' ? 1 : item.quantity ?? item.count ?? 1];
    if (route.kind === 'canoe' && confirmations.includes('canoe-familiar-state-supported')) g.push([atom(F.CONFIRMATIONS, 'canoe-familiar-state-supported'), GK.ALWAYS, []]);
    if (route.kind === 'lodestone') for (const key of confirmations) if (typeof key === 'string' && key.startsWith('lodestone-') && key.endsWith('-activated')) {
      const a = atom(F.CONFIRMATIONS, key);
      if (activation === 'default') g.push([a, GK.ALWAYS, []]);
      else if (activation === 'quest-completion') {
        if ((metadata.activationQuests ?? []).length) g.push([a, GK.CLAUSES, [metadata.activationQuests.map(quest => [atom(F.QUESTS, quest), true])]]);
      } else if (activation !== 'build') g.push([a, GK.LODE_REACH, []]);
    }
    if (automaticRouteGroup(route) === 'spells' && confirmations.includes('teleport-runes-or-valid-substitution-available')) {
      const required = rq?.items ?? [];
      if (required.length) g.push([atom(F.CONFIRMATIONS, 'teleport-runes-or-valid-substitution-available'), GK.CLAUSES, [required.map(itemNeed)]]);
    }
    if (route.id === 'explorer-ring--cabbage-port') {
      const clauses = [...(metadata?.itemAlternatives ?? []).filter(name => typeof name === 'string').map(name => [[atom(F.ITEMS, name), 1]]),
        ...(route.itemVariants ?? []).filter(variant => (variant.items ?? []).length).map(variant => variant.items.map(item => [atom(F.ITEMS, item.name), item.quantity ?? 1]))];
      if (clauses.length) g.push([atom(F.CONFIRMATIONS, 'explorer-ring-3-or-4-available'), GK.CLAUSES, clauses]);
    }
    if (metadata?.type === 'item-teleport' && route.from === null && !confirmations.length) {
      const items = rq?.items ?? [];
      if (items.length) g.push([atom(F.CONFIRMATIONS, route.id), GK.CLAUSES, [items.map(itemNeed)]]);
    }
    grants.push(g);
  });
  // Budget sources per dimension: items/currencies facts; uses:X <- confirmations roundtrip:X.
  const dimAtom = dims.map(key => {
    const [kind, ...rest] = key.split(':'), name = rest.join(':');
    if (kind === 'items') return atom(F.ITEMS, name);
    if (kind === 'currencies') return atom(F.CURRENCIES, name);
    return atom(F.CONFIRMATIONS, `roundtrip:${name}`);
  });
  const dimUses = Uint8Array.from(dims, key => key.startsWith('uses:') ? 1 : 0);

  // ---- worlds ------------------------------------------------------------------
  const W = worlds.map((world, w) => {
    const cache = w === 0;
    const names = [], index = new Map();
    const node = id => { let n = index.get(id); if (n === undefined) { n = names.length; names.push(id); index.set(id, n); } return n; };
    // Paths graph (transportReachabilityPaths): topology edges in reference order.
    const topo = cache ? cw.topology : world.sectionTopology ?? new Map();
    const pathEdges = [], targets = new Set();
    for (const [base, parts] of topo) for (const [part, incoming] of parts) {
      const to = cache ? `${base}-${part}` : part === '0' ? base : `${base}-${part}`;
      targets.add(node(to));
      for (const source of incoming) if (cache || isWalkingSectionEdge(world, base, part, source)) pathEdges.push([node(!cache && source.endsWith('-0') ? baseOf(source) : source), node(to)]);
    }
    for (const id of extraIds(w)) node(id);
    if (cache) for (const c of cw.components.keys()) node(c);
    return { world, cache, names, index, node, pathEdges, targets };
  });
  // W3 knows every W0 component name; W0 rows' endpoints are looked up by name.
  for (const name of W[0].names) W[3].node(name);

  // Station endpoints per evaluating world.
  const endpoints = [0, 1, 2].map(w => routes.map(route => {
    const world = worlds[w];
    const from = route.from === null ? { location: null, global: true } : resolveTransportStation(world, stations.get(route.from));
    const to = resolveTransportStation(world, stations.get(route.to));
    return { from, to };
  }));
  const rFrom = [], rTo = [], rEnd = [], rRoll = [];
  for (let w = 0; w < 4; w++) {
    const src = endpoints[w === 3 ? 0 : w], ww = W[w], world = worlds[w === 3 ? 0 : w];
    const cwW = world.cacheWalking;
    routes.forEach((route, r) => {
      const { from, to } = src[r];
      let f = 0;
      rFrom.push(from.global ? -2 : from.location ? ww.node(from.location) : -1);
      rTo.push(to.location ? ww.node(to.location) : -1);
      if (from.reason) f |= EP.FROM_FAIL;
      if (to.reason) { f |= EP.TO_FAIL; if (PLANNING_DROP.has(to.reason)) f |= EP.TO_PLANNING_DROP; }
      for (const [endpoint, bit] of [[from, EP.FROM_NOT_FREE], [to, EP.TO_NOT_FREE]]) if (endpoint.location) {
        const location = endpoint.location, base = baseOf(location), section = location.split('-')[1] ?? '0';
        if (!(cwW?.components.has(location) ? cwW.components.get(location).free === true : sectionIsFree(world, base, section))) f |= bit;
      }
      // verifiedRollDestination (blocked = {} in scope); f2p variant via ROLL_F2P_OK.
      const roll = rollDestination(world, route, stations.get(route.to));
      if (roll && route.f2p && route.members !== true && world.f2p.has(roll.chunkId)) f |= EP.ROLL_F2P_OK;
      rEnd.push(f); rRoll.push(roll && baseIndex.has(roll.chunkId) ? baseIndex.get(roll.chunkId) : -1);
      if (roll && !baseIndex.has(roll.chunkId)) throw new Error(`transport: roll destination ${roll.chunkId} is not a claimable base`);
    });
  }

  // Lodestones: per world landing candidates (node lists) and reviewed routes.
  const stoneRows = lodestones.map(stone => {
    const reviewed = routes.map((route, r) => route.kind === 'lodestone' && stations.get(route.to)?.chunkId === stone.chunkId ? r : -1).filter(r => r >= 0);
    const location = stone.location ?? stone.chunkId;
    const land = [0, 1, 2, 3].map(w => {
      const world = worlds[w];
      if (!world.chunks.has(stone.chunkId)) return null;
      if (w === 0) return componentLocations(world, location, { landing: true }).map(id => W[0].node(id));
      // W3: converted stones (first W0 landing candidate among allCanonical),
      // then the W3 paths landing (-0 -> base) and connection-body landing.
      if (w === 3) return componentLocations(worlds[0], location, { landing: true }).map(id => ({ w0: W[0].node(id),
        paths: W[3].node(id.endsWith('-0') ? baseOf(id) : id), conn: [W[3].node(id), W[3].node(baseOf(id))] }));
      return [W[w].node(location.endsWith('-0') ? baseOf(location) : location)];
    });
    // W2 connection-body landing: nodes.has(dest) ? dest : dest has '-' ? base : `${dest}-1`.
    const connLand = location.includes('-') ? [W[2].node(location), W[2].node(baseOf(location))] : [W[2].node(location), W[2].node(`${location}-1`)];
    const topology = worlds[2].sectionTopology?.get(location);
    const ambiguous2 = !location.includes('-') && !topology?.has('0') && (topology?.size ?? 0) > 1;
    if (land[0] && land[0].length > 1) throw new Error(`transport: lodestone ${stone.name} has ${land[0].length} landing components`);
    return { name: stone.name, chunkId: stone.chunkId, base: baseIndex.get(stone.chunkId) ?? -1, f2p: stone.f2p === true, reviewed, land, connLand, ambiguous2 };
  });

  // Connection-body graphs (evaluatePartnerConnections non-cache body) for W2 and W3.
  const neighbour = (world, a, b) => baseOf(a) === baseOf(b) || (world.neighbors.get(baseOf(a)) ?? []).includes(baseOf(b));
  const ownerNodes = new Map();   // W2: base -> node ids (ownerNodes naming)
  for (const base of bases) {
    const world = worlds[2];
    if (!world.chunks.has(base) || world.surface && !world.surface.has(base)) continue;
    const topology = world.sectionTopology?.get(base);
    const parts = topology && !topology.has('0') ? [...topology.keys()].map(part => `${base}-${part}`) : [base];
    ownerNodes.set(base, parts.map(id => W[2].node(id)));
  }
  const connEdges = [2, 3].map(w => {
    const world = worlds[w], ww = W[w];
    const universe = w === 3 ? W[0].names.filter(id => cw.components.has(id) || cw.fallback.has(baseOf(id)) && id.includes('-')) : [...ownerNodes.values()].flat().map(n => ww.names[n]);
    const byBase = new Map();
    for (const id of universe) { const b = baseOf(id); if (!byBase.has(b)) byBase.set(b, []); byBase.get(b).push(id); }
    const edges = [];
    for (const target of universe) {
      const [base, part = '0'] = target.split('-');
      for (const source of world.sectionTopology?.get(base)?.get(part) ?? []) {
        if (!isWalkingSectionEdge(world, base, part, source)) continue;
        const sources = source.includes('-') && !source.endsWith('-0') ? [source] : byBase.get(baseOf(source)) ?? [];
        for (const from of sources) if (neighbour(world, from, target)) edges.push([ww.node(from), ww.node(target)]);
      }
    }
    return { universe: universe.map(id => ww.node(id)), edges };
  });

  // Node flags (after every name exists).
  const nodeFlags = W.map((ww, w) => {
    const world = worlds[w], flags = new Uint8Array(ww.names.length), base = new Int32Array(ww.names.length);
    ww.names.forEach((id, n) => {
      const b = baseOf(id), part = id.split('-')[1] ?? '0';
      base[n] = baseIndex.has(b) ? baseIndex.get(b) : -1;
      let f = 0;
      if (NUMERIC_ID.test(id)) f |= NF.NUMERIC;
      if (ww.cache ? (cw.components.has(id) ? cw.components.get(id).free === true : sectionIsFree(world, b, part)) : sectionIsFree(world, b, part)) f |= NF.FREE_P;
      if (ww.cache && cw.blockedRegions?.has(b)) f |= NF.BLOCKED_REGION;
      if (ww.targets.has(n)) f |= NF.TOPO_TARGET;
      if (!id.includes('-') && world.sectionTopology?.get(id)?.has('0')) f |= NF.ZERO_BASE;
      if (ww.cache && (cw.components.has(id) ? cw.components.get(id).free === true : world.sectionMembership.get(b)?.get(part) ?? world.f2p.has(b))) f |= NF.FREE_S;
      if (!id.includes('-') && world.chunks.has(id) && (!world.surface || world.surface.has(id))) f |= NF.SURFACE_BASE;
      flags[n] = f;
    });
    return { flags, base };
  });

  // W0 surfaceReachability: seed components per claimed base and outgoing edges.
  const surfaceSeeds = bases.map(b => w0.sectionTopology.get(b)?.has('0') ? componentLocations(w0, `${b}-0`).map(id => W[0].node(id)) : []);
  const surfaceOut = [];
  if (cw.outgoing) for (const [from, list] of cw.outgoing) for (const to of list) surfaceOut.push([W[0].node(from), W[0].node(to)]);
  else for (const [base, sections] of cw.topology) for (const [suffix, edges] of sections) for (const from of edges) surfaceOut.push([W[0].node(from), W[0].node(`${base}-${suffix}`)]);
  // Component -> W3 node and projections are by name; W0 -> W3 map for journey roots.
  const w0to3 = Int32Array.from(W[0].names, id => W[3].node(id));
  const nodeFlagsFinal = W.map((ww, w) => ww.names.length === nodeFlags[w].flags.length);
  if (nodeFlagsFinal.some(ok => !ok)) throw new Error("transport tables: node universe grew after flags");

  return { atoms, dims, dimAtom, dimUses, membership, routes: routes.map(route => route.id), rFlags, rKind, req, cost, grants,
    rFrom: Int32Array.from(rFrom), rTo: Int32Array.from(rTo), rEnd: Int32Array.from(rEnd), rRoll: Int32Array.from(rRoll),
    worlds: W.map((ww, w) => ({ names: ww.names, flags: nodeFlags[w].flags, base: nodeFlags[w].base, topoOrder: [...ww.targets], pathEdges: ww.pathEdges, index: ww.index })),
    stones: stoneRows, connEdges: { 2: connEdges[0], 3: connEdges[1] }, ownerNodes: bases.map(b => ownerNodes.get(b) ?? []),
    surfaceSeeds, surfaceOut, w0to3, R, NB: bases.length };
}

/** verifiedRollDestination with blocked = {} and f2p = false (the f2p filter is EP.ROLL_F2P_OK). */
function rollDestination(world, route, station) {
  const destination = route.rollDestination, proof = destination?.evidence;
  if (route.from !== null || !object(destination) || !object(proof) || !station || !world.chunks.has(destination.chunkId)
    || destination.chunkId !== station.chunkId || destination.stationId !== station.id
    || destination.plane !== 0 || destination.mapId !== 28 || destination.plane !== station.plane || destination.mapId !== station.mapId
    || destination.x !== station.x || destination.y !== station.y || !Number.isSafeInteger(destination.x) || !Number.isSafeInteger(destination.y)
    || String((Math.floor(destination.x / 64) << 8) | Math.floor(destination.y / 64)) !== destination.chunkId
    || proof.kind !== 'verified-teleport-destination-chunk' || !/^https:\/\/runescape\.wiki\/w\/.+\?oldid=\d+$/.test(proof.url ?? '')
    || !Number.isSafeInteger(proof.revisionId) || !proof.url.endsWith(`oldid=${proof.revisionId}`)
    || !/^[a-f0-9]{64}$/.test(proof.coordinateSha256 ?? '')
    || !['wiki-explicit-teleport-map', 'cache-typed-teleport-destination'].includes(proof.sourceKind)
    || proof.sourceKind === 'cache-typed-teleport-destination' && station.coordinateEvidence?.kind !== 'cache-typed-coordinate'
    || proof.sourceKind === 'wiki-explicit-teleport-map' && station.coordinateEvidence?.kind !== 'wiki-teleport-map'
    || !['exact-teleport-destination', 'teleport-destination-marker', 'wiki-teleport-destination-map'].includes(station.coordinateEvidence?.role)) return null;
  const cache = world.cacheWalking, base = destination.chunkId;
  if (cache && (station.mapId !== cache.provenance?.mapId || cache.suppressedRegions?.has(base) || cache.eligibility?.get(base)?.nonEntryEvidence)) return null;
  return destination;
}
