// Monotone gate-graph builder shared by the pack compiler and the access
// validation harness. Gates are AND / OR / k-of-n with Dowling–Gallier
// counters: gate g fires once need[g] of its children have fired.
import { LK } from './pack-format.mjs';

export function createBuilder() {
  const need = [], kids = [], effect = [];
  const raw = (n, children = [], fx = -1) => { need.push(n); kids.push(children); effect.push(fx); return need.length - 1; };
  const FALSE = raw(1), TRUE = raw(0);
  const litGate = [], litKind = [], litArg = [], litCache = new Map();
  const lit = (kind, arg = 0) => {
    if (kind === LK.TRUE) return TRUE;
    if (kind === LK.FALSE) return FALSE;
    const key = `${kind}:${arg}`;
    let g = litCache.get(key);
    if (g === undefined) { g = raw(1); litGate.push(g); litKind.push(kind); litArg.push(arg); litCache.set(key, g); }
    return g;
  };
  const and = children => {
    const set = new Set();
    for (const c of children) { if (c === FALSE) return FALSE; if (c !== TRUE && c !== undefined) set.add(c); }
    if (!set.size) return TRUE;
    if (set.size === 1) return [...set][0];
    return raw(set.size, [...set]);
  };
  const or = children => {
    const set = new Set();
    for (const c of children) { if (c === TRUE) return TRUE; if (c !== FALSE && c !== undefined) set.add(c); }
    if (!set.size) return FALSE;
    if (set.size === 1) return [...set][0];
    return raw(1, [...set]);
  };
  const kofn = (k, children) => {
    let trues = 0; const rest = [];
    for (const c of children) { if (c === TRUE) trues++; else if (c !== FALSE) rest.push(c); }
    k -= trues;
    if (k <= 0) return TRUE;
    if (k > rest.length) return FALSE;
    if (k === 1) return or(rest);
    if (k === rest.length && new Set(rest).size === rest.length) return and(rest);
    return raw(k, rest);   // duplicates kept: reference counts filter().length
  };
  const placeholder = () => raw(1);
  const setAnd = (g, children) => { const list = [...new Set(children.filter(c => c !== TRUE))]; if (list.includes(FALSE)) { need[g] = 1; kids[g] = []; return; } need[g] = list.length; kids[g] = list; };
  const setOr = (g, children) => { const list = [...new Set(children.filter(c => c !== FALSE))]; if (list.includes(TRUE)) { need[g] = 0; kids[g] = []; return; } need[g] = 1; kids[g] = list; };
  const mode = bits => bits === 3 ? TRUE : bits === 0 ? FALSE : lit(LK.MODE, bits); // bit0 ok under f2p, bit1 ok under members
  return { need, kids, effect, raw, FALSE, TRUE, litGate, litKind, litArg, lit, and, or, kofn, placeholder, setAnd, setOr, mode };
}

/** Least fixpoint of a builder graph for given literal values (harness only). */
export function evaluate(builder, litValue) {
  const { need, kids } = builder, G = need.length;
  const parents = Array.from({ length: G }, () => []);
  for (let g = 0; g < G; g++) for (const c of kids[g]) parents[c].push(g);
  const cnt = Int32Array.from(need), fired = new Uint8Array(G), queue = [];
  const fire = g => { if (!fired[g]) { fired[g] = 1; queue.push(g); } };
  for (let g = 0; g < G; g++) if (need[g] === 0) fire(g);
  builder.litGate.forEach((g, k) => { if (litValue(builder.litKind[k], builder.litArg[k])) fire(g); });
  for (let q = 0; q < queue.length; q++) for (const p of parents[queue[q]]) if (!fired[p] && --cnt[p] <= 0) fire(p);
  return fired;
}
