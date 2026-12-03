// Transport pack sections: the static kernel tables (transport-tables.mjs)
// and their gate bindings, serialized as one Int32 stream ('tkI') plus one
// Float64 stream ('tkF') read sequentially. rust/cold-solver/src/transport.rs reads
// the same streams in the same order; any change here is an ABI change.
//
// Stream order (I = Int32 stream, F = Float64 stream; list = count, items):
//   header   I: MAGIC, M, NB, R, A, D, V0, V1, V2, V3
//   atoms    I: field[A]
//   dims     I: dimAtom[D], dimUses[D]
//   routes   I: rFlags[R]; per route: req list (atom, needIsTrue, rq) + F need;
//               cost list (dim) + F amount; grants list (atom, kind, clauses list
//               (atoms list (atom, needIsTrue) + F need))
//            I: rFrom[4R], rTo[4R], rEnd[4R], rRoll[4R]
//   worlds   per w 0..3 — I: flags[V], base[V], dashed[V], topoOrder list, pathEdges list (a, b)
//   stones   I: list; per stone: f2p, base, ambiguous2, reviewed list,
//               land[0..2] (-1 | list), land[3] (-1 | list of (w0, paths, conn0, conn1)), connLand[2]
//   conn     per w in (2, 3) — I: universe list, edges list (a, b)
//   bases    I: per base ownerNodes list; per base surfaceSeeds list; surfaceOut list (a, b);
//               w0to3[V0]; baseSafe[NB]
//   binding  per slot: ownW, ownR, ownT pairs (node, gate); seedK list (N, K, typed list);
//               retA, retT (W1), retSec (W2) pairs
//            offW pairs; kc2, kc3 pairs (node, gate); kb2, kb3 pairs (base, gate);
//            walk3, walk2 lists (gate, pairs list (a, b)); reachLoc[0..2] pairs; anySection pairs (base, gate)
//   facts    levelAtoms list (atom, skill); itemAtoms list (atom, item); coinsAtom, coinsItem, coinsNonShop;
//            condAtoms[4] (teleport-origin-permitted, standard-spellbook-active, standard-spellbook, free-to-play-world)
//   renew    tasks list (task, flags, spatial gate, inputs pairs (item, gate))
// Pairs lists are flat (count of pairs, then a, b, ...).
export const TK_MAGIC = 0x544b3033;
export const COND_KEYS = ['teleport-origin-permitted', 'standard-spellbook-active', 'standard-spellbook', 'free-to-play-world'];
export const REN = { QDA: 1, RECORD_ITEMS: 2 };

export function encodeTransport(T, bind, facts, renew) {
  const I = [], Fv = [];
  const int = v => { if (!Number.isInteger(v)) throw new Error(`transport pack: non-integer ${v}`); I.push(v); };
  const ints = list => { int(list.length); for (const v of list) int(v); };
  const pairs = list => { int(list.length / 2); for (const v of list) int(v); };
  const edgeList = list => { int(list.length); for (const [a, b] of list) { int(a); int(b); } };
  const V = T.worlds.map(w => w.names.length);
  [TK_MAGIC, bind.slots.length, T.NB, T.R, T.atoms.length, T.dims.length, ...V].forEach(int);
  for (const [field] of T.atoms) int(field);
  for (const a of T.dimAtom) int(a);
  for (const u of T.dimUses) int(u);
  for (const f of T.rFlags) int(f);
  for (let r = 0; r < T.R; r++) {
    int(T.req[r].length); for (const [atom, need, rq] of T.req[r]) { int(atom); int(need === true ? 1 : 0); int(rq); Fv.push(need === true ? 1 : need); }
    int(T.cost[r].length); for (const [d, n] of T.cost[r]) { int(d); Fv.push(n); }
    int(T.grants[r].length);
    for (const [atom, kind, clauses] of T.grants[r]) {
      int(atom); int(kind); int(clauses.length);
      for (const clause of clauses) { int(clause.length); for (const [a, need] of clause) { int(a); int(need === true ? 1 : 0); Fv.push(need === true ? 1 : need); } }
    }
  }
  for (const array of [T.rFrom, T.rTo, T.rEnd, T.rRoll]) for (const v of array) int(v);
  T.worlds.forEach(w => {
    for (const f of w.flags) int(f);
    for (const b of w.base) int(b);
    for (const id of w.names) int(id.includes('-') ? 1 : 0);
    ints(w.topoOrder);
    edgeList(w.pathEdges);
  });
  int(T.stones.length);
  for (const s of T.stones) {
    int(s.f2p ? 1 : 0); int(s.base); int(s.ambiguous2 ? 1 : 0); ints(s.reviewed);
    for (let w = 0; w < 3; w++) { if (!s.land[w]) int(-1); else ints(s.land[w]); }
    if (!s.land[3]) int(-1); else { int(s.land[3].length); for (const c of s.land[3]) { int(c.w0); int(c.paths); int(c.conn[0]); int(c.conn[1]); } }
    int(s.connLand[0]); int(s.connLand[1]);
  }
  for (const w of [2, 3]) { ints(T.connEdges[w].universe); edgeList(T.connEdges[w].edges); }
  for (const list of T.ownerNodes) ints(list);
  for (const list of T.surfaceSeeds) ints(list);
  edgeList(T.surfaceOut);
  for (const v of T.w0to3) int(v);
  for (const v of T.baseSafe) int(v);
  for (const slot of bind.slots) {
    pairs(slot.ownW); pairs(slot.ownR); pairs(slot.ownT);
    int(slot.seedK.length); for (const e of slot.seedK) { int(e.N); int(e.K); ints(e.typed); }
    pairs(slot.retA); pairs(slot.retT); pairs(slot.retSec);
  }
  pairs(bind.offW); pairs(bind.kc[0]); pairs(bind.kc[1]); pairs(bind.kb[0]); pairs(bind.kb[1]);
  for (const walk of [bind.walk3, bind.walk2]) { int(walk.length); for (const route of walk) { int(route.gate); edgeList(route.pairs); } }
  for (const list of bind.reachLoc) pairs(list);
  pairs(bind.anySection);
  pairs(facts.levelAtoms); pairs(facts.itemAtoms); int(facts.coinsAtom); int(facts.coinsItem); int(facts.coinsNonShop);
  for (const a of facts.condAtoms) int(a);
  int(renew.tasks.length);
  for (const t of renew.tasks) { int(t.task); int(t.flags); int(t.spatial); pairs(t.inputs); }
  return { tkI: Int32Array.from(I), tkF: Float64Array.from(Fv) };
}

/** Decodes the streams into the kernel's table shape (createKernel) plus bindings. */
export function decodeTransport(tkI, tkF) {
  let i = 0, f = 0;
  const int = () => { if (i >= tkI.length) throw new Error('transport pack: truncated'); return tkI[i++]; };
  const num = () => { if (f >= tkF.length) throw new Error('transport pack: truncated F'); return tkF[f++]; };
  const ints = () => { const n = int(); const out = new Int32Array(n); for (let k = 0; k < n; k++) out[k] = int(); return out; };
  const pairs = () => { const n = int(); const out = new Int32Array(2 * n); for (let k = 0; k < 2 * n; k++) out[k] = int(); return out; };
  const edgeList = () => { const n = int(), out = new Array(n); for (let k = 0; k < n; k++) out[k] = [int(), int()]; return out; };
  if (int() !== TK_MAGIC) throw new Error('transport pack: bad magic');
  const M = int(), NB = int(), R = int(), A = int(), D = int(), V = [int(), int(), int(), int()];
  const atoms = Array.from({ length: A }, () => [int(), '']);
  const dimAtom = Int32Array.from({ length: D }, int), dimUses = Uint8Array.from({ length: D }, int);
  const rFlags = Uint32Array.from({ length: R }, int);
  const req = [], cost = [], grants = [];
  for (let r = 0; r < R; r++) {
    req.push(Array.from({ length: int() }, () => { const atom = int(), isTrue = int(), rq = int(), need = num(); return [atom, isTrue ? true : need, rq]; }));
    cost.push(Array.from({ length: int() }, () => [int(), num()]));
    grants.push(Array.from({ length: int() }, () => {
      const atom = int(), kind = int();
      const clauses = Array.from({ length: int() }, () => Array.from({ length: int() }, () => { const a = int(), isTrue = int(), need = num(); return [a, isTrue ? true : need]; }));
      return [atom, kind, clauses];
    }));
  }
  const rFrom = Int32Array.from({ length: 4 * R }, int), rTo = Int32Array.from({ length: 4 * R }, int);
  const rEnd = Int32Array.from({ length: 4 * R }, int), rRoll = Int32Array.from({ length: 4 * R }, int);
  const worlds = V.map(n => {
    const flags = Uint8Array.from({ length: n }, int), base = Int32Array.from({ length: n }, int), dashed = Uint8Array.from({ length: n }, int);
    return { flags, base, dashed, topoOrder: ints(), pathEdges: edgeList() };
  });
  const stones = Array.from({ length: int() }, () => {
    const f2p = int() === 1, base = int(), ambiguous2 = int() === 1, reviewed = Array.from(ints());
    const land = [0, 1, 2].map(() => { const n = int(); if (n < 0) return null; return Array.from({ length: n }, int); });
    const n3 = int();
    land.push(n3 < 0 ? null : Array.from({ length: n3 }, () => ({ w0: int(), paths: int(), conn: [int(), int()] })));
    return { f2p, base, ambiguous2, reviewed, land, connLand: [int(), int()] };
  });
  const connEdges = {};
  for (const w of [2, 3]) connEdges[w] = { universe: Array.from(ints()), edges: edgeList() };
  const ownerNodes = Array.from({ length: NB }, () => Array.from(ints()));
  const surfaceSeeds = Array.from({ length: NB }, () => Array.from(ints()));
  const surfaceOut = edgeList();
  const w0to3 = Int32Array.from({ length: V[0] }, int);
  const baseSafe = Uint8Array.from({ length: NB }, int);
  const slots = Array.from({ length: M }, () => {
    const ownW = pairs(), ownR = pairs(), ownT = pairs();
    const seedK = Array.from({ length: int() }, () => ({ N: int(), K: int(), typed: ints() }));
    return { ownW, ownR, ownT, seedK, retA: pairs(), retT: pairs(), retSec: pairs() };
  });
  const offW = pairs(), kc = [pairs(), pairs()], kb = [pairs(), pairs()];
  const walks = [0, 1].map(() => Array.from({ length: int() }, () => ({ gate: int(), pairs: edgeList() })));
  const reachLoc = [pairs(), pairs(), pairs()], anySection = pairs();
  const facts = { levelAtoms: pairs(), itemAtoms: pairs(), coinsAtom: int(), coinsItem: int(), coinsNonShop: int(), condAtoms: Int32Array.from({ length: 4 }, int) };
  const renew = { tasks: Array.from({ length: int() }, () => ({ task: int(), flags: int(), spatial: int(), inputs: pairs() })) };
  if (i !== tkI.length || f !== tkF.length) throw new Error('transport pack: trailing data');
  const T = { atoms, dims: Array.from({ length: D }), dimAtom, dimUses, rFlags, req, cost, grants, rFrom, rTo, rEnd, rRoll, worlds, stones, connEdges,
    ownerNodes, surfaceSeeds, surfaceOut, w0to3, baseSafe, R, NB };
  return { T, M, bind: { slots, offW, kc, kb, walk3: walks[0], walk2: walks[1], reachLoc, anySection }, facts, renew };
}
