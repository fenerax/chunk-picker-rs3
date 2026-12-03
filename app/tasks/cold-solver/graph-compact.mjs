// Post-compile gate-graph compaction. Semantics-preserving
// rewrites of the monotone AND / OR / k-of-n graph, then dead-gate removal and
// an order-preserving renumbering:
//   - constant folding (FALSE / TRUE children, unset placeholders, need 0);
//   - alias collapse (single-child OR / AND, including filled placeholders);
//   - AND child dedupe (k-of-n keeps duplicates: the reference counts them);
//   - hash-consing of structurally identical gates (same need, same children);
//   - removal of gates no root reaches (roots: every gate id a pack section or
//     the solver reads, effect gates, solver-owned literals, thresholds).
// Externally fired gates (bound literals, thresholds) are never rewritten.
// Gates 0 (FALSE) and 1 (TRUE) keep their ids.
import { LK } from './pack-format.mjs';

/**
 * graph: { need[], kids[][], effect[], litGate[], litKind[], litArg[] } (mutated: need/kids are rewritten).
 * roots: iterable of gate ids that must stay addressable.
 * sources: iterable of externally fired gate ids besides literals (threshold gates).
 * Returns { map(g) -> new id, G, need, kids, effect, lits: { gate, kind, arg }, census }.
 */
export function compactGraph(graph, roots, sources = []) {
  const { need, kids, effect } = graph, G0 = need.length;
  const FALSE = 0, TRUE = 1;
  const rep = Int32Array.from({ length: G0 }, (_, g) => g);
  const find = g => { let r = g; while (rep[r] !== r) r = rep[r]; while (rep[g] !== r) { const next = rep[g]; rep[g] = r; g = next; } return r; };
  const external = new Uint8Array(G0);
  for (const g of graph.litGate) external[g] = 1;
  for (const g of sources) external[g] = 1;
  external[FALSE] = external[TRUE] = 1;
  const census = { gatesIn: G0, edgesIn: kids.reduce((sum, list) => sum + list.length, 0), sweeps: 0, folded: 0, aliased: 0, consed: 0 };
  // One rewrite of gate g from its canonical children; returns true when g changed.
  const rewrite = g => {
    const n = need[g], list = kids[g];
    if (n <= 0) { if (list.length) { kids[g] = []; return true; } return false; }
    // A gate never supports itself in the least fixpoint: a self child counts as FALSE.
    const children = list.map(c => { const r = find(c); return r === g ? FALSE : r; });
    let k = n, out = [];
    const isAnd = n === list.length && n > 1;
    if (isAnd) {
      const set = new Set();
      for (const c of children) { if (c === FALSE) { k = -1; break; } if (c !== TRUE) set.add(c); }
      out = k === -1 ? null : [...set]; if (out) k = out.length;
    } else if (n === 1) {
      const set = new Set();
      for (const c of children) { if (c === TRUE) { out = null; k = 0; break; } if (c !== FALSE) set.add(c); }
      if (k !== 0) { out = [...set]; k = out.length ? 1 : 2; }   // k 2 with no kids: never fires
    } else {
      let trues = 0;
      for (const c of children) { if (c === TRUE) trues++; else if (c !== FALSE) out.push(c); }
      k = n - trues;
      if (k <= 0) { out = null; k = 0; }
      else if (k > out.length) { out = []; k = 2; }
      else if (k === 1) out = [...new Set(out)];
      else if (k === out.length && new Set(out).size === out.length) { /* plain AND */ }
    }
    // Result classes: k === 0 -> TRUE; out === null (AND with FALSE) -> FALSE; no kids -> FALSE.
    let target = -1;
    if (k === 0) target = TRUE;
    else if (out === null || out.length === 0 || k > out.length) target = FALSE;
    else if (out.length === 1 && (k === 1 || k === out.length)) target = out[0];
    if (target >= 0 && effect[g] < 0) { rep[g] = target; target === TRUE || target === FALSE ? census.folded++ : census.aliased++; return true; }
    // Effect gates keep their identity: a constant becomes need 0 / an empty OR, an alias a one-child OR.
    let nextNeed, nextKids;
    if (target === TRUE) { nextNeed = 0; nextKids = []; }
    else if (target === FALSE) { nextNeed = 1; nextKids = []; }
    else if (target >= 0) { nextNeed = 1; nextKids = [target]; }
    else { nextNeed = k; nextKids = out; }
    const changed = nextNeed !== n || nextKids.length !== list.length || nextKids.some((c, i) => c !== list[i]);
    need[g] = nextNeed; kids[g] = nextKids;
    return changed;
  };
  // Worklist fixpoint: a gate is rewritten again only when one of its children
  // changes representative (fold, alias or hash-cons), so each rewrite is paid
  // for by a gate that disappeared. Parent lists move to the representative.
  const parents = Array.from({ length: G0 }, () => []), lastParent = new Int32Array(G0).fill(-1);
  for (let g = 2; g < G0; g++) if (!external[g]) for (const c of kids[g]) if (lastParent[c] !== g) { lastParent[c] = g; parents[c].push(g); }
  const queued = new Uint8Array(G0), queue = [];
  const enqueue = g => { if (!queued[g] && !external[g] && rep[g] === g) { queued[g] = 1; queue.push(g); } };
  // Hash-consing table: canonical (need, sorted children) -> gate. A key is
  // the (keyNeed[g], keyKids[g]) snapshot taken when g claimed it; buckets
  // are keyed by a 32-bit hash of the key and compared exactly.
  const table = new Map(), keyHash = new Int32Array(G0), keyNeed = new Int32Array(G0), keyKids = new Array(G0);
  const sameKey = (g, n, sorted) => {
    const own = keyKids[g];
    if (keyNeed[g] !== n || own.length !== sorted.length) return false;
    for (let i = 0; i < sorted.length; i++) if (own[i] !== sorted[i]) return false;
    return true;
  };
  const lookup = (hash, n, sorted) => {
    const bucket = table.get(hash);
    if (bucket === undefined) return undefined;
    if (typeof bucket === 'number') return sameKey(bucket, n, sorted) ? bucket : undefined;
    for (const g of bucket) if (sameKey(g, n, sorted)) return g;
    return undefined;
  };
  const claim = (g, hash, n, sorted, owner) => {
    keyHash[g] = hash; keyNeed[g] = n; keyKids[g] = sorted;
    const bucket = table.get(hash);
    if (bucket === undefined) table.set(hash, g);
    else if (typeof bucket === 'number') table.set(hash, bucket === owner ? g : [bucket, g]);
    else { const at = owner === undefined ? -1 : bucket.indexOf(owner); if (at >= 0) bucket[at] = g; else bucket.push(g); }
  };
  const release = g => {
    if (keyKids[g] === undefined) return;
    const hash = keyHash[g], bucket = table.get(hash);
    keyKids[g] = undefined;
    if (bucket === g) table.delete(hash);
    else if (typeof bucket === 'object') {
      const at = bucket.indexOf(g);
      if (at >= 0) { bucket.splice(at, 1); if (bucket.length === 1) table.set(hash, bucket[0]); }
    }
  };
  const retire = g => {
    release(g);
    const target = find(g), list = parents[g];
    parents[g] = [];
    for (const p of list) { enqueue(p); if (target > TRUE) parents[target].push(p); }
  };
  for (let g = 2; g < G0; g++) enqueue(g);
  while (queue.length) {
    census.sweeps++;
    // Process in ascending id order per wave, so hash-consing keeps the
    // lowest-numbered representative of a class first seen in that wave.
    const wave = queue.splice(0).sort((a, b) => a - b);
    for (const g of wave) {
      queued[g] = 0;
      if (rep[g] !== g) continue;
      rewrite(g);
      if (rep[g] !== g) { retire(g); continue; }
      if (effect[g] >= 0 || !kids[g].length) { release(g); continue; }
      const list = kids[g], n = need[g], sorted = new Int32Array(list.length);
      for (let i = 0; i < list.length; i++) sorted[i] = find(list[i]);
      sorted.sort();
      let hash = Math.imul(n, 0x9e3779b1);
      for (let i = 0; i < sorted.length; i++) hash = Math.imul(hash ^ sorted[i], 0x01000193);
      if (keyKids[g] !== undefined && sameKey(g, n, sorted)) continue;
      release(g);
      const first = lookup(hash, n, sorted);
      if (first !== undefined && first !== g && rep[first] === first) { rep[g] = first; census.consed++; retire(g); }
      else claim(g, hash, n, sorted, first);
    }
  }
  // Liveness from the roots over canonical children.
  const live = new Uint8Array(G0), stack = [FALSE, TRUE];
  const mark = g => { g = find(g); if (!live[g]) { live[g] = 1; stack.push(g); } };
  live[FALSE] = live[TRUE] = 1;
  for (const g of roots) if (g >= 0) mark(g);
  for (let g = 0; g < G0; g++) if (effect[g] >= 0 && rep[g] === g) mark(g);
  for (let k = 0; k < graph.litGate.length; k++) if (graph.litKind[k] === LK.ADMITTED || graph.litKind[k] === LK.MULTI_ADMITTED || graph.litKind[k] === LK.COMPLETED) mark(graph.litGate[k]);
  for (const g of sources) mark(g);
  while (stack.length) { const g = stack.pop(); for (const c of kids[g]) mark(c); }
  const newId = new Int32Array(G0).fill(-1);
  let G = 0;
  for (let g = 0; g < G0; g++) if (live[g] && rep[g] === g) newId[g] = G++;
  const map = g => g < 0 ? g : newId[find(g)];
  const outNeed = new Int32Array(G), outEffect = new Int32Array(G), outKids = new Array(G);
  for (let g = 0; g < G0; g++) if (newId[g] >= 0) {
    const n = newId[g];
    outNeed[n] = need[g]; outEffect[n] = effect[g]; outKids[n] = kids[g].map(map);
  }
  const lits = { gate: [], kind: [], arg: [] };
  for (let k = 0; k < graph.litGate.length; k++) {
    const g = graph.litGate[k];
    if (newId[g] < 0) continue;
    lits.gate.push(newId[g]); lits.kind.push(graph.litKind[k]); lits.arg.push(graph.litArg[k]);
  }
  // Prefix count for remapping [first, end) gate ranges (stage attribution).
  const before = new Int32Array(G0 + 1);
  for (let g = 0; g < G0; g++) before[g + 1] = before[g] + (newId[g] >= 0 ? 1 : 0);
  census.gatesOut = G; census.edgesOut = outKids.reduce((sum, list) => sum + list.length, 0);
  census.litsIn = graph.litGate.length; census.litsOut = lits.gate.length;
  return { map, G, need: outNeed, kids: outKids, effect: outEffect, lits, rangeStart: g => before[Math.min(g, G0)], census };
}
