// Compiles app/tasks/access.mjs calculateAccess (cache-surface and legacy
// paths, collectSources:false part) into monotone gates of the shared builder.
// One call = one "slot" (one calculateAccess invocation shape). Inputs are
// gates: claimed bases, surface seed bases, territory sections, task validity
// and retained (legacy) accessibility; outputs are per-location gates.
//
// The reference is a worklist; this is its least-fixpoint reading with two
// levels per location: N (entered normally) and A (accessible, possibly
// resource-only). Documented approximations (measured by tests/access-parity):
//   * an unresolved-correspondence candidate never becomes N (the reference
//     makes it resource-only only while its retained section is accessible);
//   * the worklist's "already accessible" skip (no later promotion through an
//     ordinary edge) is not modelled — promotion is monotone here.
// Personal overrides (opts.overrides, the slot member's controls): area
// overrides (not false: eligible; true: a manual add that skips the area task
// and Puro-Puro checks) and true section overrides in Members mode (a manual
// add, and a walking seed of the section's landing components). False section
// overrides and true ones under F2P are out of scope (state-bind.mjs).
import { componentLocations } from '../../core/cache-surface.mjs';
import { sourceMembershipBlocker } from '../../data/source-membership.mjs';

const BASE = /^\d+$/, SECTION = /^(\d+)-(\d+)$/, SURFACE_ID = /^\d+(?:-\d+)?$/;
const baseOf = id => { const dash = id.indexOf('-'); return dash < 0 ? id : id.slice(0, dash); };
const entries = value => value && typeof value === 'object' ? Object.entries(value) : [];

/** Static per-index tables (computed once per pack compile). */
export function prepareIndex(ix) {
  const { definitions, nodes, reverse, baseSections, connectors, resourceCompatibility } = ix;
  const world = ix.world, cw = world.cacheWalking, cache = !!cw;
  const surfaceLocation = id => cache && SURFACE_ID.test(id) && cw.topology.has(baseOf(id));
  const areaBits = id => (sourceMembershipBlocker('Area', id, true) ? 0 : 1) | (sourceMembershipBlocker('Area', id, false) ? 0 : 2);
  // Unresolved-correspondence candidates (mappingByLegacyFor), per mode.
  const candidate = new Map();   // location -> { bits (modes where it is a candidate), resourceUnresolved, base }
  const mappingByLegacy = new Map();
  if (cache) for (const record of cw.mapping) {
    if (!mappingByLegacy.has(record.legacy)) mappingByLegacy.set(record.legacy, record);
    if (!record.components.length || record.project === false || record.resourceUnresolved) {
      const base = baseOf(record.legacy), location = record.legacy.endsWith('-0') ? base : record.legacy;
      if (cw.fallback.has(base)) continue;                 // overrides are empty in scope
      const bits = 2 | (ix.membersOnlyBases?.has(base) ? 0 : 1);
      const entry = candidate.get(location) ?? { bits: 0, base, location };
      entry.bits |= bits; candidate.set(location, entry);
    }
  }
  // f2p free check for cache surface sections (calculateAccess add()).
  const freeSection = id => {
    const node = nodes.get(id);
    const locations = componentLocations(world, id);
    const membership = world.sectionMembership.get(node.base);
    return locations.length ? locations.some(component => cw.components.get(component)?.free === true
      || cw.fallback.has(node.base) && (membership ? membership.get(id.split('-')[1]) === true : world.f2p.has(node.base)))
      : membership ? membership.get(id.split('-')[1]) === true : world.f2p.has(node.base);
  };
  // Surface walking graph (cache only): every topology id plus incoming lists.
  const walkIds = new Set(), incoming = new Map();
  if (cache) for (const [base, parts] of cw.topology) for (const [part, sources] of parts) {
    const to = `${base}-${part}`; walkIds.add(to);
    for (const from of sources) { walkIds.add(from); if (!incoming.has(to)) incoming.set(to, []); incoming.get(to).push(from); }
  }
  const surfaceFree = id => {  // createSurfaceEligibility f2p part
    const base = baseOf(id);
    return cw.components.has(id) ? cw.components.get(id).free === true : world.sectionMembership.get(base)?.get(id.split('-')[1]) ?? world.f2p.has(base);
  };
  const compLoc = (id, landing = false) => cache ? componentLocations(world, id, { landing }) : [];
  const projections = new Map();   // component -> legacy aliases (projectLegacySections)
  if (cache) for (const c of walkIds) {
    const aliases = (cw.resourceAliases ?? cw.componentToLegacy).get(c) ?? (cw.fallback.has(baseOf(c)) ? [c] : []);
    const list = aliases.filter(alias => !alias.endsWith('-0'));
    if (list.length) projections.set(c, list);
  }
  const compsByBase = new Map();
  if (cache) for (const c of walkIds) { const b = baseOf(c); if (!compsByBase.has(b)) compsByBase.set(b, []); compsByBase.get(b).push(c); }
  return { ix, definitions, nodes, reverse, baseSections, connectors, resourceCompatibility, world, cw, cache, surfaceLocation, areaBits,
    candidate, mappingByLegacy, freeSection, walkIds, incoming, surfaceFree, compLoc, projections, compsByBase };
}

/** Territory walking overrides (calculateAccess): in a partner base, each
 * componentLocations(base) id outside territory.sections is overridden false;
 * these are the ids whose absence blocks component c (blockedComponent). */
export function territoryWalkBlockers(P, c) {
  const base = baseOf(c), keys = new Set(P.compLoc(base)), out = new Set();
  if (!P.cw.blockAliases) throw new Error('assertScope: cacheWalking.blockAliases required');
  if (keys.has(c)) out.add(c);
  if (P.world.sectionTopology.get(base)?.has('0') && keys.has(`${base}-0`)) out.add(`${base}-0`);
  for (const alias of P.cw.blockAliases.get(c) ?? []) if (keys.has(alias)) out.add(alias);
  return [...out];
}

/** Compiles a task-requirement / connection gate expression (Tasks only). */
export function makeConditionCompiler(B, task) {
  const memo = new WeakMap();
  const requirements = value => {
    if (value === undefined || value === true) return B.TRUE;
    if (value === false) return B.FALSE;
    if (Array.isArray(value)) return B.and(value.map(requirements));
    if (!value || typeof value !== 'object') return B.FALSE;
    return B.and(Object.entries(value).map(([label, category]) => typeof category === 'string' ? task(`${category}\u0000${label}`) : B.FALSE));
  };
  const connection = gate => {
    if (gate && typeof gate === 'object') { const hit = memo.get(gate); if (hit !== undefined) return hit; }
    let out;
    if (gate?.__all) out = B.and(gate.__all.map(connection));
    else if (typeof gate === 'boolean') out = gate ? B.TRUE : B.FALSE;
    else if (Array.isArray(gate) || !gate || typeof gate !== 'object') out = requirements(gate);
    else out = B.and(Object.entries(gate).map(([condition, value]) => condition === 'Tasks' ? requirements(value) : B.FALSE));
    if (gate && typeof gate === 'object') memo.set(gate, out);
    return out;
  };
  const allowedWithoutTasks = gate => {
    if (gate?.__all) return gate.__all.every(allowedWithoutTasks);
    if (typeof gate === 'boolean') return gate;
    const noTasks = value => value === undefined || value === true || (Array.isArray(value) && value.every(noTasks));
    if (Array.isArray(gate) || !gate || typeof gate !== 'object') return noTasks(gate);
    return Object.entries(gate).every(([condition, value]) => condition === 'Tasks' && noTasks(value));
  };
  return { requirements, connection, allowedWithoutTasks };
}

/**
 * One calculateAccess(collectSources:false) slot.
 * opts: { claim(base), seedBase(base) (cache), task(key), cond (makeConditionCompiler),
 *         F2P, MEM (mode gates), puro (gate: Puro-Puro rule not false),
 *         territory: null | { section(id) -> gate, ids: iterable of possible territory section ids },
 *         retAcc(id) -> gate (cache: retained accessibility; unresolved locations),
 *         claimable: iterable of base ids that can be claimed,
 *         overrides: { areaOk(id), areaOn(id), sectionOn(id) } personal control gates,
 *         overrideSections: the section override keys the pack compiles,
 *         transport: null | { kgate() -> new kernel-fired gate, TOFF } }
 *
 * Transport hooks (calculateAccess with access.transport on; the gates are fired
 * by the solver's transport kernel, rust/cold-solver/src/transport.rs):
 *   cache:     T(c) per walk component = "reached by expandTransportReachability
 *              and not walked" (typed); reached R(c) = W(c) || T(c) replaces the
 *              walk in every consumer (components, bases, projections,
 *              compatibility); a section seeds the walk through SEEDOK(id) =
 *              (TOFF && N(id)) || K(id), K fired while id is not a typed location.
 *   retained:  T(id) per surface node = typed reach, added as a normal entry.
 */
export function compileAccessSlot(B, P, opts) {
  const { nodes, reverse, baseSections, world, cw, cache, surfaceLocation, definitions } = P;
  const { claim, task, cond, F2P, MEM, territory, overrides } = opts;
  const transport = opts.transport ?? null;
  const tGate = new Map(), seedK = [];   // kernel-fired gates
  const acc = new Map(), nrm = new Map(), accIn = new Map(), nrmIn = new Map(), possibleIn = new Map();
  const gateOf = (map, inMap, id) => { let g = map.get(id); if (g === undefined) { g = B.placeholder(); map.set(id, g); inMap.set(id, []); } return g; };
  const A = id => gateOf(acc, accIn, id), N = id => gateOf(nrm, nrmIn, id);
  const pushA = (id, g) => { A(id); if (g !== B.FALSE) accIn.get(id).push(g); };
  const pushN = (id, g) => { N(id); if (g !== B.FALSE) nrmIn.get(id).push(g); };
  const modeGate = bits => bits === 3 ? B.TRUE : bits === 0 ? B.FALSE : bits === 1 ? F2P : MEM;
  // Candidate (unresolved) bits -> gate "this mode treats id as a candidate".
  const isCandidate = id => cache ? modeGate(P.candidate.get(id)?.bits ?? 0) : B.FALSE;
  const notCandidate = id => cache ? modeGate(3 & ~(P.candidate.get(id)?.bits ?? 0)) : B.TRUE;
  const unresolved = id => cache && P.candidate.has(id) ? B.and([isCandidate(id), opts.retAcc(id)]) : B.FALSE;
  // Admitted territory sections (territory.sections ∪ projected legacy aliases).
  const admitted = new Map();
  if (territory) {
    for (const id of territory.ids) { if (!admitted.has(id)) admitted.set(id, []); admitted.get(id).push(territory.section(id)); }
    if (cache) for (const [c, aliases] of P.projections) for (const alias of aliases) { if (!admitted.has(alias)) admitted.set(alias, []); admitted.get(alias).push(territory.section(c)); }
  }
  const admittedGate = new Map();
  const admittedSection = id => { let g = admittedGate.get(id); if (g === undefined) { g = B.or(admitted.get(id) ?? []); admittedGate.set(id, g); } return g; };
  // Transport resource bases / component bases (cache), filled later.
  const trbIn = new Map(), trb = new Map(), compBase = new Map();
  const TRB = b => { let g = trb.get(b); if (g === undefined) { g = B.placeholder(); trb.set(b, g); trbIn.set(b, []); } return g; };
  const CB = b => { let g = compBase.get(b); if (g === undefined) { g = B.placeholder(); compBase.set(b, g); } return g; };
  // eligible(id, compatibility) without the compat-unresolved shortcut.
  const eligibleMemo = new Map();
  const eligible = (id, compatibility = false) => {
    const key = compatibility ? `c:${id}` : id;
    let g = eligibleMemo.get(key);
    if (g !== undefined) return g;
    const node = nodes.get(id);
    const area = modeGate(P.areaBits(id));
    if (node?.kind === 'section') g = B.and([area, claim(node.base), territory && !compatibility ? admittedSection(id) : B.TRUE]);
    else if (node?.kind === 'base') g = B.and([area, claim(id), cache && surfaceLocation(id) ? B.or([TRB(id), CB(id)]) : B.TRUE]);
    else if (node?.kind === 'area') g = B.and([area, overrides.areaOk(id)]);
    else if (cache && surfaceLocation(id) && baseSections.has(id)) g = B.FALSE;
    else g = B.and([area, claim(id)]);
    eligibleMemo.set(key, g);
    return g;
  };
  // add()'s extra checks after eligibility (f2p free cache sections, area tasks, Puro-Puro).
  const extraMemo = new Map();
  const extra = id => {
    let g = extraMemo.get(id);
    if (g !== undefined) return g;
    const node = nodes.get(id), parts = [];
    if (cache && node?.kind === 'section' && surfaceLocation(id) && !P.freeSection(id)) parts.push(MEM);
    if (node?.kind === 'area') {
      const areaTask = definitions.challenges?.Nonskill?.[id], checks = [];
      if (areaTask?.UnlocksArea && Object.keys(areaTask).length > 1) checks.push(task(`Nonskill\u0000${id}`));
      if (id === 'Puro-Puro') checks.push(opts.puro);
      // A true area override skips both checks on every add of the area.
      if (checks.length) parts.push(B.or([overrides.areaOn(id), B.and(checks)]));
    }
    g = B.and(parts); extraMemo.set(id, g);
    return g;
  };
  // Normal add of id under condition c (N, unless it is an unresolved candidate).
  const addNormal = (id, c) => {
    if (c === B.FALSE) return;
    const g = B.and([c, eligible(id), extra(id)]);
    if (g === B.FALSE) return;
    pushN(id, B.and([g, notCandidate(id)]));
    pushA(id, g);
    // An unresolved location is always admitted as compatibility (resource-only).
    if (cache && P.candidate.has(id)) pushA(id, B.and([c, unresolved(id)]));
  };
  // Resource-only add (from a resource-only source or compatibility).
  const addResourceOnly = (id, c, compatibility = false) => {
    if (c === B.FALSE) return;
    const elig = compatibility ? B.or([unresolved(id), B.and([eligible(id, true), cache && nodes.get(id)?.kind === 'section' && surfaceLocation(id) && !P.freeSection(id) ? MEM : B.TRUE, extra(id)])])
      : B.or([unresolved(id), B.and([eligible(id), extra(id)])]);
    pushA(id, B.and([c, elig]));
  };

  // ---- seeds ----------------------------------------------------------------
  for (const base of opts.claimable) {
    const c = claim(base);
    if (c === B.FALSE) continue;
    addNormal(base, c);   // non-node (sectioned) bases are accessible via bases.has in the legacy path
    const primary = `${base}-1`;
    if (baseSections.get(base)?.length === 1 && nodes.has(primary) && !Object.hasOwn(definitions.sections ?? {}, base)) addNormal(primary, c);
  }
  const compatTargets = cache ? new Set(P.resourceCompatibility.map(entry => entry.to)) : new Set();
  if (territory) for (const id of territory.ids) if (nodes.has(id) && !(cache && compatTargets.has(id))) addNormal(id, territory.section(id));
  if (cache) for (const id of P.candidate.keys()) if (nodes.has(id) || BASE.test(id)) pushA(id, unresolved(id));
  // Manual (override) adds: true section overrides and true area overrides.
  for (const id of opts.overrideSections) if (nodes.get(id)?.kind === 'section') addNormal(id, overrides.sectionOn(id));
  for (const [id, node] of nodes) if (node.kind === 'area') addNormal(id, overrides.areaOn(id));

  // ---- reverse edges -------------------------------------------------------------
  for (const [from, edges] of reverse) {
    const srcA = A(from), srcN = N(from);
    for (const edge of edges) {
      const to = edge.to, toNode = nodes.get(to);
      if (toNode?.kind === 'area') { if (!possibleIn.has(to)) possibleIn.set(to, []); possibleIn.get(to).push(srcA); }
      if (!toNode && !Object.hasOwn(definitions.chunks ?? {}, to)) continue;   // claimed non-chunk ids do not occur
      const surfaceTo = surfaceLocation(to);
      const gate = cond.connection(edge.gate);
      if (cache && edge.via === 'transport' && toNode?.kind === 'base') {
        const c = B.and([claim(to), world.f2p.has(to) ? B.TRUE : MEM, gate]);
        const via = B.and([surfaceTo ? srcN : srcA, c]);
        TRB(to); trbIn.get(to).push(via);
        addNormal(to, via);
      }
      if (cache && edge.via === 'connect' && surfaceLocation(from) && surfaceTo) {
        const [destinationBase, destinationPart = '0'] = to.split('-');
        const kind = world.sectionRoutes?.get(`${destinationBase}-${destinationPart}`)?.get(from);
        if (kind && kind !== 'walking' && kind !== 'transport') continue;
        if (kind !== 'transport' && cond.allowedWithoutTasks(edge.gate) && !cw.fallback.has(baseOf(from)) && !cw.fallback.has(destinationBase)) continue;
      }
      if (gate === B.FALSE) continue;
      addNormal(to, B.and([srcN, gate]));
      if (!surfaceTo) addResourceOnly(to, B.and([srcA, gate]));
    }
  }
  // ---- connectors ------------------------------------------------------------
  for (const connector of P.connectors) {
    const t = task(`Nonskill\u0000${connector.label}`);
    if (t === B.FALSE) continue;
    const satisfied = connector.locations.map(id => SECTION.test(id) ? claim(id.match(SECTION)[1]) : A(id));
    const entered = connector.locations.length > 1 ? B.or(connector.locations.map(id => N(id))) : B.TRUE;
    const c = B.and([t, ...satisfied, entered]);
    for (const id of connector.locations) if (nodes.has(id)) addNormal(id, c);
  }

  if (transport && !cache) for (const id of nodes.keys()) if (SURFACE_ID.test(id)) {
    const t = transport.kgate(); tGate.set(id, t); addNormal(id, t);
  }

  // ---- cache surface walking ---------------------------------------------------
  const walked = new Map(), walkOnly = new Map();
  if (cache) {
    const seedIn = new Map(), pushSeed = (c, g) => { if (g === B.FALSE) return; if (!seedIn.has(c)) seedIn.set(c, []); seedIn.get(c).push(g); };
    const seedBase = opts.seedBase;
    for (const base of opts.claimable) if (world.sectionTopology.get(base)?.has('0')) {
      const s = seedBase(base);
      if (s !== B.FALSE) for (const c of P.compLoc(`${base}-0`)) pushSeed(c, s);
    }
    const seedOk = id => {
      if (!transport) return N(id);
      const k = transport.kgate(); seedK.push({ id, N: N(id), K: k });
      return B.or([B.and([transport.TOFF, N(id)]), k]);
    };
    for (const [id, node] of nodes) if (node.kind === 'section') { const landing = P.compLoc(id, true); if (landing.length) { const g = seedOk(id); for (const c of landing) pushSeed(c, g); } }
    for (const base of trb.keys()) for (const c of P.compLoc(`${base}-0`, true)) pushSeed(c, TRB(base));
    // surfaceReachability seeds every true section override's landing components.
    for (const id of opts.overrideSections) for (const c of P.compLoc(id, true)) pushSeed(c, overrides.sectionOn(id));
    if (territory) for (const id of territory.ids) if (!compatTargets.has(id)) for (const c of P.compLoc(id, true)) pushSeed(c, B.and([territory.section(id), notCandidate(id)]));
    const eligMemo = new Map();
    // opts.walkClaim(c): territory walking override (partner bases walk only
    // their admitted components); default: the slot's claimed base.
    const elig = c => {
      const base = baseOf(c);
      if (cw.blockedRegions?.has(base)) return B.FALSE;
      const key = opts.walkClaim ? c : `${base}:${P.surfaceFree(c) ? 1 : 0}`;
      let g = eligMemo.get(key);
      if (g === undefined) { g = B.and([opts.walkClaim ? opts.walkClaim(c) : claim(base), P.surfaceFree(c) ? B.TRUE : MEM]); eligMemo.set(key, g); }
      return g;
    };
    const walkOr = new Map();
    const W = c => { let g = walked.get(c); if (g === undefined) { const o = B.placeholder(); walkOr.set(c, o); g = B.and([elig(c), o]); if (g === o) { g = o; } walked.set(c, g); } return g; };
    for (const c of P.walkIds) W(c);
    for (const c of seedIn.keys()) W(c);
    for (const [c, o] of walkOr) {
      const preds = (P.incoming.get(c) ?? []).map(from => W(from));
      B.setOr(o, [...(seedIn.get(c) ?? []), ...preds]);
    }
    // Reached = walked || typed (transport); the walk itself only follows W.
    for (const [c, g] of walked) {
      walkOnly.set(c, g);
      if (transport && !cw.blockedRegions?.has(baseOf(c))) { const t = transport.kgate(); tGate.set(c, t); walked.set(c, B.or([g, t])); }
    }
    for (const [base, comps] of P.compsByBase) B.setOr(CB(base), comps.map(c => walked.get(c)));
    // Projected legacy sections (normal adds).
    for (const [c, aliases] of P.projections) for (const alias of aliases) {
      if (!nodes.has(alias)) continue;
      const mapping = P.mappingByLegacy.get(alias);
      const g = B.and([walked.get(c), mapping?.resourceUnresolved ? opts.retAcc(alias) : B.TRUE, notCandidate(alias)]);
      const e = B.and([g, eligible(alias), extra(alias)]);
      pushN(alias, e); pushA(alias, e);
    }
    // Resource compatibility (resource-only compatibility adds).
    for (const entry of P.resourceCompatibility) {
      const [base, part] = entry.to.split('-'), sourceBase = baseOf(entry.from);
      const membership = world.sectionMembership.get(base);
      const freeOk = membership ? membership.get(part) === true : world.f2p.has(base);
      const sourceEntered = !entry.from.includes('-') ? B.or([A(entry.from), ...(baseSections.get(sourceBase) ?? []).map(id => A(id))]) : A(entry.from);
      const labels = entry.mapping.components.length ? entry.mapping.components : entry.mapping.candidates;
      const destinations = (P.compsByBase.get(base) ?? []).filter(id => cw.components.has(id) && (!labels.length || labels.includes(cw.components.get(id).label)));
      const mappedSources = P.compLoc(entry.from);
      const sourceCandidates = P.mappingByLegacy.get(entry.from)?.candidates ?? [];
      const sources = new Set((P.compsByBase.get(sourceBase) ?? []).filter(id => cw.components.has(id) && (!entry.from.includes('-')
        || (mappedSources.length ? mappedSources.includes(id) : !sourceCandidates.length || sourceCandidates.includes(cw.components.get(id).label)))));
      const witnesses = [];
      for (const d of destinations) for (const s of cw.topology.get(base)?.get(d.split('-')[1]) ?? []) if (sources.has(s)) witnesses.push(B.and([walked.get(d), walked.get(s)]));
      const gates = (P.reverse.get(entry.from) ?? []).filter(edge => edge.to === entry.to && edge.via === 'connect').map(edge => cond.connection(edge.gate));
      addResourceOnly(entry.to, B.and([claim(sourceBase), sourceEntered, freeOk ? B.TRUE : MEM, B.or(witnesses), ...gates]), true);
    }
  }
  for (const [b, list] of trbIn) B.setOr(trb.get(b), list);
  for (const b of compBase.keys()) if (!P.compsByBase?.has(b)) B.setOr(compBase.get(b), []);
  for (const id of [...nrm.keys()]) A(id);
  for (const id of [...acc.keys()]) N(id);
  for (const [id, g] of nrm) B.setOr(g, nrmIn.get(id));
  for (const [id, g] of acc) B.setOr(g, [...accIn.get(id), nrm.get(id)]);
  const possible = new Map([...possibleIn].map(([id, list]) => [id, B.or(list)]));
  return { acc, nrm, walked, walkOnly, possible, compBase, trb, unresolved, tGate, seedK };
}
