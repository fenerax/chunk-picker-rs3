// Access layer: compiles the engine's per-evaluation access pipeline
// (calculateFreshAccess: own access per member, partner connections, retained
// and shared territory, resource collection) into gates of the pack's builder.
// Inputs are bind-time literals (CLAIM per member slot and base, SHARED, MODE,
// RAWRULE) and the pack's own task VALID gates; outputs are the "shared"
// (engine `access`) and "own" (engine `ownAccess`) facts that replace the plain
// access literals. Members are compiled in fixed slots: slot 0 = focused member.
// Scope (asserted by state-bind.mjs): no overrides, backlogs, manual
// monsters, member teleports or legacy map migration.
//
// Transport (access.transport / travel.automatic): every member's own
// (cache) and retained slot carries the access compiler's transport hooks, the
// focus also gets a transport-off own/retained pair (personalTravelSeeds), and
// partner connections are muxed: TOFF selects the compiled walking-only
// connections, otherwise the kernel-fired KC/KB gates (rust/cold-solver/src/transport.rs
// connections0 / connections2). Kernel-fired gates are listed in
// layer.transport.sources; the gates the kernel reads are listed alongside.
import { buildTransportTables } from './transport-tables.mjs';
import { LK } from './pack-format.mjs';
import { prepareIndex, compileAccessSlot, makeConditionCompiler, territoryWalkBlockers } from './access-compiler.mjs';
import { prepareConnections, compileConnections, compileWalkingRoutes } from './connections-compiler.mjs';
import { prepareResources, compileResources, tripleKey, entityOpen } from './resources-compiler.mjs';
import { TRANSPORT_ROUTES } from '../../data/transport-routes.mjs';
import { surfaceLodestones } from '../../data/lodestones.mjs';

const baseOf = id => { const dash = id.indexOf('-'); return dash < 0 ? id : id.slice(0, dash); };
const memo = fn => { const cache = new Map(); return id => { let g = cache.get(id); if (g === undefined) { g = fn(id); cache.set(id, g); } return g; }; };
const memo2 = fn => { const get = memo(key => { const at = key.indexOf('\u0000'); return fn(key.slice(0, at), key.slice(at + 1)); }); return (a, b) => get(`${a}\u0000${b}`); };

const SECTION_FORM = /^\d+-\d+$/;

/** Static tables (once per pack). worldChunks: the dataset world's chunk ids. */
export function prepareStateLayer(roots, worldChunks = [], { transportCatalogue = null } = {}) {
  const ix = roots.accessIndex, definitions = roots.definitions;
  if (!ix.world.cacheWalking || !ix.retained) throw new Error('cold solver: the access layer needs the cache-surface world with a retained index');
  const Pc = prepareIndex(ix), Pr = prepareIndex(ix.retained);
  // Claimable universe: every base any world or the definitions know.
  const bases = [...new Set([...Object.keys(definitions.chunks ?? {}), ...ix.world.chunks.keys(), ...ix.world.cacheWalking.topology.keys(),
    ...ix.retained.world.chunks.keys(), ...worldChunks].filter(id => /^\d+$/.test(id)))];
  const Cc = prepareConnections(Pc, { claimable: bases });
  const Cr = prepareConnections(Pr, { retainedWorld: ix.retainedResourceWorld, claimable: bases });
  const Rc = prepareResources(Pc);
  const projectedFrom = new Map();
  for (const [c, aliases] of Pc.projections) for (const alias of aliases) { if (!projectedFrom.has(alias)) projectedFrom.set(alias, []); projectedFrom.get(alias).push(c); }
  const sectionIds = P => [...P.nodes].filter(([, node]) => node.kind === 'section').map(([id]) => id);
  const unresolvedIdsByBase = new Map();
  for (const [id, entry] of Pc.candidate) { if (!unresolvedIdsByBase.has(entry.base)) unresolvedIdsByBase.set(entry.base, []); unresolvedIdsByBase.get(entry.base).push(id); }
  const retainedIds = [...ix.retained.nodes.keys()].filter(id => /^\d+(-\d+)?$/.test(id));
  const T = buildTransportTables({ ix, catalogue: transportCatalogue ?? TRANSPORT_ROUTES, lodestones: surfaceLodestones, bases,
    extraIds: w => w === 1 || w === 2 ? retainedIds : [] });
  // sectionOverrides keys the pack compiles (calculateAccess manual adds and
  // surfaceReachability walking seeds): section-form ids that are a section
  // node in either index or land on walk components. Any other key is out of
  // scope (state-bind.mjs), including a fallback-base id outside the topology.
  const sectionOnly = (P, id) => !P.nodes.has(id) || P.nodes.get(id).kind === 'section';
  const overrideSections = [...new Set([...sectionIds(Pc), ...sectionIds(Pr), ...Pc.walkIds, ...ix.world.cacheWalking.legacyToComponents.keys()])]
    .filter(id => SECTION_FORM.test(id) && sectionOnly(Pc, id) && sectionOnly(Pr, id) && Pc.compLoc(id, true).every(c => Pc.walkIds.has(c))
      && (Pc.nodes.has(id) || Pr.nodes.has(id) || Pc.compLoc(id, true).length > 0)).sort();
  return { ix, Pc, Pr, Cc, Cr, Rc, T, bases, baseIndex: new Map(bases.map((b, i) => [b, i])), projectedFrom,
    legacySectionsC: sectionIds(Pc), legacySectionsR: sectionIds(Pr), unresolvedIdsByBase, overrideSections };
}

/**
 * opts: { task(key) -> gate, maxMembers, rawRule(name, value, negate) -> gate,
 *   control(kind, ...args) -> personal control literal, sourceOpen(kind, name) -> not-backlogged literal }.
 * Returns { own, terr, shared, claimArg(m, base), census } where each fact set
 * exposes section/base/area/possible/entity/triple/clue/location getters.
 */
export function compileStateLayer(B, L, { task, maxMembers, rawRule, control, sourceOpen }) {
  const { Pc, Pr, Cc, Cr, Rc, bases, baseIndex, ix, T } = L;
  const NB = bases.length;
  const cond = makeConditionCompiler(B, task);
  const F2P = B.mode(1), MEM = B.mode(2);
  const puro = rawRule('Puro-Puro', false, true);
  const common = { task, cond, F2P, MEM, puro, territory: null, claimable: bases, overrideSections: L.overrideSections };
  // Personal overrides of the member whose calculateAccess the slot models
  // (state-bind.mjs controlValues): area true / not false, section true.
  const overridesOf = m => ({ areaOn: id => control('area-on', m, id), areaOk: id => control('area-ok', m, id), sectionOn: id => control('section-on', m, id) });
  const focusOverrides = overridesOf(0);
  const start = B.need.length;
  // Kernel-fired gates (never rewritten by compaction; fired by the solver).
  const TOFF = B.lit(LK.TRANSPORT, 0), TON = B.lit(LK.TRANSPORT, 1), sources = [];
  const kgate = () => { const g = B.raw(1); sources.push(g); return g; };
  const hooks = { kgate, TOFF };
  const members = Array.from({ length: maxMembers }, (_, m) => {
    const claim = base => baseIndex.has(base) ? B.lit(LK.CLAIM, m * NB + baseIndex.get(base)) : B.FALSE;
    const overrides = overridesOf(m);
    const ret = compileAccessSlot(B, Pr, { ...common, overrides, claim, seedBase: claim, retAcc: () => B.FALSE, transport: hooks });
    const own = compileAccessSlot(B, Pc, { ...common, overrides, claim, seedBase: claim, retAcc: id => ret.acc.get(id) ?? B.FALSE, transport: hooks });
    return { claim, ret, own };
  });
  const sectionGate = (slot, P) => id => P.nodes.get(id)?.kind === 'section' ? slot.acc.get(id) ?? B.FALSE : B.FALSE;
  const walkC = compileWalkingRoutes(B, Pc, cond, task), walkR = compileWalkingRoutes(B, Pr, cond, task, ix.resourceBoundaryAllowed);
  const conn = compileConnections(B, Cc, { members: members.map(m => ({ claim: m.claim, section: id => m.own.walked.get(id) ?? B.FALSE })), routes: walkC, MEM });
  const rconn = compileConnections(B, Cr, { members: members.map(m => ({ claim: m.claim, section: sectionGate(m.ret, Pr) })), routes: walkR, MEM });
  const [focus] = members, claim0 = focus.claim;
  // personalTravelSeeds: the focus's own access with access.transport off (only read with TON).
  const claimOff = memo(base => B.and([claim0(base), TON]));
  const retOff = compileAccessSlot(B, Pr, { ...common, overrides: focusOverrides, claim: claimOff, seedBase: claimOff, retAcc: () => B.FALSE });
  const ownOff = compileAccessSlot(B, Pc, { ...common, overrides: focusOverrides, claim: claimOff, seedBase: claimOff, retAcc: id => retOff.acc.get(id) ?? B.FALSE });
  // Connection muxes: TOFF -> compiled walking connections; TON -> kernel gates.
  const kc = [new Map(), new Map()], kb = [new Map(), new Map()];
  const kcGate = (w, id) => { const n = T.worlds[w].index.get(id); if (n === undefined) return B.FALSE; const map = kc[w - 2]; let g = map.get(n); if (g === undefined) { g = kgate(); map.set(n, g); } return g; };
  const kbGate = (w, base) => { const b = baseIndex.get(base); if (b === undefined) return B.FALSE; const map = kb[w - 2]; let g = map.get(b); if (g === undefined) { g = kgate(); map.set(b, g); } return g; };
  const connC = memo(id => B.or([B.and([TOFF, conn.connected.get(id) ?? B.FALSE]), kcGate(3, id)]));
  const connB = memo(base => B.or([B.and([TOFF, conn.bases.get(base) ?? B.FALSE]), kbGate(3, base)]));
  const rconnC = memo(id => B.or([B.and([TOFF, rconn.connected.get(id) ?? B.FALSE]), kcGate(2, id)]));
  const rconnB = memo(base => B.or([B.and([TOFF, rconn.bases.get(base) ?? B.FALSE]), kbGate(2, base)]));
  const rconnIds = new Set([...rconn.connected.keys(), ...T.connEdges[2].universe.map(n => T.worlds[2].names[n])].filter(id => id.includes('-')));
  const TBr = memo(base => B.or([claim0(base), rconnB(base)]));
  const rSection = memo(id => B.or([sectionGate(focus.ret, Pr)(id), id.includes('-') ? rconnC(id) : B.FALSE]));
  const rterr = compileAccessSlot(B, Pr, { ...common, overrides: focusOverrides, claim: TBr, seedBase: TBr, retAcc: () => B.FALSE,
    territory: { section: rSection, ids: new Set([...L.legacySectionsR, ...rconnIds]) } });
  const TB = memo(base => B.or([claim0(base), ...(L.unresolvedIdsByBase.get(base) ?? []).map(id => focus.own.unresolved(id)), connB(base)]));
  const tSection = memo(id => Pc.walkIds.has(id) ? B.or([focus.own.walked.get(id) ?? B.FALSE, connC(id)])
    : B.or([sectionGate(focus.own, Pc)(id), ...(L.projectedFrom.get(id) ?? []).map(connC)]));
  const walkClaim = c => B.or([claim0(baseOf(c)), B.and([TB(baseOf(c)), ...territoryWalkBlockers(Pc, c).map(tSection)])]);
  const terr = compileAccessSlot(B, Pc, { ...common, overrides: focusOverrides, claim: TB, seedBase: claim0, walkClaim, retAcc: id => rterr.acc.get(id) ?? B.FALSE,
    territory: { section: tSection, ids: new Set([...Pc.walkIds, ...L.legacySectionsC]) } });
  const accessGates = B.need.length - start;
  const ownRes = compileResources(B, Pc, Rc, focus.own, { cond, MEM, sourceOpen, retAcc: id => focus.ret.acc.get(id) ?? B.FALSE });
  const terrRes = compileResources(B, Pc, Rc, terr, { cond, MEM, sourceOpen, retAcc: id => rterr.acc.get(id) ?? B.FALSE });

  // collect()'s entity backlog check (entityOpen), applied once per read fact
  // over the slots' backlog-free entity and triple gates.
  const openEntity = memo(entity => { const at = entity.indexOf('\u0000'); return entityOpen(B, sourceOpen, entity.slice(0, at), entity.slice(at + 1)); });
  const openTriple = key => openEntity(key.slice(0, key.lastIndexOf('\u0000')));
  const facts = (slot, res, claimG) => {
    const section = memo(id => B.or([Pc.nodes.get(id)?.kind === 'section' ? slot.acc.get(id) ?? B.FALSE : B.FALSE, slot.walked.get(id) ?? B.FALSE]));
    const base = memo(id => B.or([claimG(id), ...(L.unresolvedIdsByBase.get(id) ?? []).map(u => slot.unresolved(u))]));
    const area = id => Pc.nodes.get(id)?.kind === 'area' ? slot.acc.get(id) ?? B.FALSE : B.FALSE;
    const possible = id => slot.possible.get(id) ?? B.FALSE;
    return { section, base, area, possible,
      rawEntity: (kind, name) => res.presence.get(`${kind}\u0000${name}`) ?? B.FALSE,
      rawTriple: key => res.triples.get(key) ?? B.FALSE,
      entity: memo2((kind, name) => B.and([openEntity(`${kind}\u0000${name}`), res.presence.get(`${kind}\u0000${name}`) ?? B.FALSE])),
      triple: memo(key => B.and([openTriple(key), res.triples.get(key) ?? B.FALSE])),
      clue: tier => res.clues.get(tier) ?? B.FALSE,
      tripleKeys: () => res.triples.keys(),
      monsterNames: () => [...res.presence.keys()].filter(key => key.startsWith('Monster\u0000')).map(key => key.slice(8)) };
  };
  const own = facts(focus.own, ownRes, claim0), terrFacts = facts(terr, terrRes, TB);
  const SHARED = B.lit(LK.SHARED, 0), NOT_SHARED = B.lit(LK.SHARED, 1);
  const muxMemo = new Map();
  const mux = (key, a, b) => { let g = muxMemo.get(key); if (g === undefined) { g = B.or([B.and([SHARED, a()]), B.and([NOT_SHARED, b()])]); muxMemo.set(key, g); } return g; };
  const shared = {
    section: id => mux(`s\u0000${id}`, () => terrFacts.section(id), () => own.section(id)),
    base: id => mux(`b\u0000${id}`, () => terrFacts.base(id), () => own.base(id)),
    area: id => mux(`a\u0000${id}`, () => terrFacts.area(id), () => own.area(id)),
    possible: id => mux(`p\u0000${id}`, () => terrFacts.possible(id), () => own.possible(id)),
    entity: memo2((kind, name) => B.and([openEntity(`${kind}\u0000${name}`), mux(`e\u0000${kind}\u0000${name}`, () => terrFacts.rawEntity(kind, name), () => own.rawEntity(kind, name))])),
    triple: memo(key => B.and([openTriple(key), mux(`t\u0000${key}`, () => terrFacts.rawTriple(key), () => own.rawTriple(key))])),
    clue: tier => mux(`c\u0000${tier}`, () => terrFacts.clue(tier), () => own.clue(tier)),
    tripleKeys: () => new Set([...terrFacts.tripleKeys(), ...own.tripleKeys()]),
    monsterNames: () => [...new Set([...terrFacts.monsterNames(), ...own.monsterNames()])],
  };
  // engine availableLocation / ownLocation.
  shared.location = name => /^\d+-\d+$/.test(name) ? shared.section(name) : B.or([shared.base(name), shared.area(name)]);
  own.location = memo(name => /^\d+-\d+$/.test(name) ? own.section(name)
    : B.or([own.area(name), B.and([own.base(name), Pc.baseSections.has(name) ? B.or(Pc.baseSections.get(name).map(id => own.section(id))) : B.TRUE])]));
  // ---- kernel bindings ---------------------------------------------------------
  // Kernel reads (per world node index): own walk W / reached R / typed T, retained
  // accessible A / typed T / sections (W2 naming), the off-slot walk, walking-route
  // gates, and (automatic baselines) the shared access projection per world.
  const nodeGates = (w, map) => { const out = []; for (const [id, g] of map) { const n = T.worlds[w].index.get(id); if (n !== undefined && g !== B.FALSE) out.push(n, g); } return out; };
  const typedBy = slot => id => [slot.tGate.get(id), ...(L.projectedFrom.get(id) ?? []).map(c => slot.tGate.get(c))].filter(g => g !== undefined);
  const slots = members.map(({ own: o, ret }) => ({
    ownW: nodeGates(0, o.walkOnly), ownR: nodeGates(0, o.walked), ownT: nodeGates(0, o.tGate),
    seedK: o.seedK.map(e => ({ N: e.N, K: e.K, typed: typedBy(o)(e.id) })),
    retA: nodeGates(1, ret.acc), retT: nodeGates(1, ret.tGate),
    retSec: nodeGates(2, new Map([...ret.acc.keys()].map(id => [id, sectionGate(ret, Pr)(id)]))),
  }));
  const pairsOf = (routes, pairs) => [...routes].map(([key, g]) => { const [from, to] = key.split('\u0000'); return { gate: g, pairs: pairs(from, to) }; }).filter(r => r.pairs.length && r.gate !== B.FALSE);
  const baseOfId = id => id.split('-')[0];
  const neighbour = (world, a, b) => baseOfId(a) === baseOfId(b) || (world.neighbors.get(baseOfId(a)) ?? []).includes(baseOfId(b));
  const cw = ix.world.cacheWalking, rw = ix.retainedResourceWorld;
  const w2ByBase = new Map();
  T.worlds[2].names.forEach(id => { const b = baseOfId(id); if (!w2ByBase.has(b)) w2ByBase.set(b, []); w2ByBase.get(b).push(id); });
  const pairs3 = (from, to) => Pc.compLoc(from).flatMap(s => Pc.compLoc(to).filter(t => cw.topology.get(baseOfId(t))?.get(t.split('-')[1])?.includes(s)).map(t => [s, t]))
    .filter(([a, b]) => neighbour(ix.world, a, b)).map(([a, b]) => [T.worlds[3].index.get(a), T.worlds[3].index.get(b)]).filter(([a, b]) => a !== undefined && b !== undefined);
  const pairs2 = (from, to) => {
    const out = [];
    for (const a of from.includes('-') ? [from] : w2ByBase.get(from) ?? []) for (const b of to.includes('-') ? [to] : w2ByBase.get(to) ?? [])
      if (neighbour(rw, a, b)) { const x = T.worlds[2].index.get(a), y = T.worlds[2].index.get(b); if (x !== undefined && y !== undefined) out.push([x, y]); }
    return out;
  };
  const sharedComponent = c => mux('w\u0000' + c, () => terr.walked.get(c) ?? B.FALSE, () => focus.own.walked.get(c) ?? B.FALSE);
  const worldRaw = [ix.world, ix.retained.world, ix.retainedResourceWorld];
  const reachLoc = [0, 1, 2].map(w => T.worlds[w].names.flatMap((id, n) => {
    let g;
    if (w === 0) g = Pc.walkIds.has(id) ? sharedComponent(id) : B.FALSE;
    else if (id.includes('-')) g = shared.section(id);
    else g = worldRaw[w].sectionTopology?.get(id)?.has('0') ? B.and([shared.base(id), worldRaw[w].f2p.has(id) ? B.TRUE : MEM]) : B.FALSE;
    return g === B.FALSE ? [] : [n, g];
  }));
  // Every section id the serialized access may list (legacy section nodes and
  // components), per base: reachableBases of the retained worlds.
  const sectionIdsByBase = new Map();
  for (const id of new Set([...L.legacySectionsC, ...Pc.walkIds])) if (id.includes('-')) { const b = baseIndex.get(baseOfId(id)); if (b !== undefined) { if (!sectionIdsByBase.has(b)) sectionIdsByBase.set(b, []); sectionIdsByBase.get(b).push(id); } }
  const anySection = [...sectionIdsByBase].flatMap(([b, ids]) => { const g = B.or(ids.map(shared.section)); return g === B.FALSE ? [] : [b, g]; });
  const transport = { TOFF, TON, sources, slots, offW: nodeGates(0, ownOff.walked),
    kc: kc.map(map => [...map].flat()), kb: kb.map(map => [...map].flat()),
    walk3: pairsOf(walkC, pairs3), walk2: pairsOf(walkR, pairs2), reachLoc, anySection };
  return { own, terr: terrFacts, shared, SHARED, NOT_SHARED, NB, cond, claimArg: (m, base) => m * NB + baseIndex.get(base), tripleKey, transport, T,
    census: { members: maxMembers, bases: NB, accessGates, resourceGates: B.need.length - start - accessGates } };
}
