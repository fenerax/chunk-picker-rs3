//! Transport kernel: a re-statement of the reference journey evaluators over
//! the static tables of app/tasks/cold-solver/transport-tables.mjs, decoded
//! from the pack section written by transport-pack.mjs:
//!   rows        core/transport-access.mjs evaluateTransportRoutes
//!               (+ core/teleport-returns.mjs requireTeleportReturns)
//!   paths       transportReachabilityPaths (Pareto journeys, round trips,
//!               lodestone returns, outside-home anchors), same visit orders so
//!               Pareto caps and float sums agree exactly with the reference
//!   expand      expandTransportReachability incl. the automatic no-op proof
//!   connections core/territory.mjs evaluatePartnerConnections
//!   payload / auto_facts / Session::step: the blob payload of
//!               app/tasks/cold-solver/state-bind.mjs and its quiescence loop.
//! Every index read from the pack or the blob is range-checked at decode time;
//! the kernel then indexes without further checks.
use crate::{Error, Pack, EF_REWARD};
use std::collections::HashMap;
use std::rc::Rc;

const TK_MAGIC: i32 = 0x544b_3033;
const CAP: usize = 64;
const RENEWABLE: f64 = 1e12;
const RT_GLOBAL: u32 = 1; const RT_BIDI: u32 = 2; const RT_CONSUMABLE: u32 = 4; const RT_STATIC_UNKNOWN: u32 = 8;
const RT_F2P_UNMET: u32 = 16; const RT_F2P_UNKNOWN: u32 = 32; const RT_LODESTONE: u32 = 64; const RT_CARPET: u32 = 128; const RT_RETURN_KIND: u32 = 256;
const RQ_PERSONAL: i32 = 1; const RQ_KEEP_PHYSICAL: i32 = 2; const RQ_MEMBERSHIP: i32 = 4;
const EP_FROM_FAIL: i32 = 1; const EP_TO_FAIL: i32 = 2; const EP_TO_PLANNING_DROP: i32 = 4; const EP_FROM_NOT_FREE: i32 = 8; const EP_TO_NOT_FREE: i32 = 16; const EP_ROLL_F2P_OK: i32 = 32;
const NF_FREE_P: u8 = 1; const NF_BLOCKED_REGION: u8 = 2; const NF_TOPO_TARGET: u8 = 4; const NF_ZERO_BASE: u8 = 8; const NF_FREE_S: u8 = 16; const NF_NUMERIC: u8 = 64;
const GK_ALWAYS: i32 = 0; const GK_LODE_REACH: i32 = 2;
const REN_RECORD_ITEMS: i32 = 2;
pub const TMODE_AUTO: i32 = 2; const TMODE_F2P: i32 = 4; const TMODE_CONSUMABLE: i32 = 8; const TMODE_SHARED_RULE: i32 = 16; const TMODE_SHARED: i32 = 32;

#[inline] fn at(v: &[u8], n: i32) -> bool { n >= 0 && (n as usize) < v.len() && v[n as usize] != 0 }

// ---- decoded tables ---------------------------------------------------------------
pub struct World { v: usize, flags: Vec<u8>, base: Vec<i32>, dashed: Vec<u8>, topo_order: Vec<usize>, edges: Vec<(usize, usize)>, out_off: Vec<usize>, out_to: Vec<usize>, base_node: Vec<i32> }
struct Req { atom: usize, is_true: bool, need: f64, rq: i32 }
struct Grant { atom: usize, kind: i32, clauses: Vec<Vec<(usize, bool, f64)>> }
struct Land3 { w0: i32, paths: i32, conn: [i32; 2] }
struct Stone { f2p: bool, base: i32, ambiguous2: bool, reviewed: Vec<usize>, land: [Option<Vec<i32>>; 3], land3: Option<Vec<Land3>>, conn_land: [i32; 2] }
struct SeedK { n: usize, k: usize, typed: Vec<usize> }
struct Slot { own_w: Vec<i32>, own_r: Vec<i32>, own_t: Vec<i32>, seed_k: Vec<SeedK>, ret_a: Vec<i32>, ret_t: Vec<i32>, ret_sec: Vec<i32> }
struct Walk { gate: usize, pairs: Vec<(usize, usize)> }
struct RenTask { task: usize, flags: i32, spatial: usize, inputs: Vec<i32> }
/// Stone as seen by paths(): the reviewed routes of T.stones[idx] plus a landing list.
#[derive(Clone)] struct PStone { idx: usize, land: Option<Vec<i32>> }
/// Stone as seen by a connection body.
struct CStone { idx: usize, conn: Option<[i32; 2]>, paths: Option<Vec<i32>> }

pub struct Tk {
    m_slots: usize, nb: usize, r: usize, a: usize, d: usize,
    dim_atom: Vec<usize>, dim_uses: Vec<u8>, r_flags: Vec<u32>, req: Vec<Vec<Req>>, rcost: Vec<Option<Vec<f64>>>, rid: Vec<u32>, grants: Vec<Vec<Grant>>,
    r_from: Vec<i32>, r_to: Vec<i32>, r_end: Vec<i32>, r_roll: Vec<i32>,
    worlds: Vec<World>, stones: Vec<Stone>, conn_edges: [Vec<(usize, usize)>; 2], univ3: Vec<u8>,
    owner_nodes: Vec<Vec<usize>>, surface_seeds: Vec<Vec<usize>>, surface_off: Vec<usize>, surface_to: Vec<usize>, w0to3: Vec<i32>, base_safe: Vec<u8>,
    slots: Vec<Slot>, t_gate: Vec<Vec<u8>>, off_w: Vec<i32>, kc: [Vec<i32>; 2], kb: [Vec<i32>; 2], walk3: Vec<Walk>, walk2: Vec<Walk>,
    reach_loc: [Vec<i32>; 3], any_section: Vec<i32>,
    level_atoms: Vec<i32>, item_atoms: Vec<i32>, coins_atom: i32, coins_item: i32, coins_non_shop: i32, cond: [i32; 4],
    renew: Vec<RenTask>, world_stones: [Vec<PStone>; 3], any_needs_return: bool,
}

/// Pack dimensions the transport streams index into.
pub struct Limits { pub gates: usize, pub tasks: usize, pub items: usize, pub skills: usize }

struct Rd<'a> { i: &'a [i32], f: &'a [f64], p: usize, q: usize }
impl<'a> Rd<'a> {
    fn int(&mut self) -> Result<i32, Error> { let v = *self.i.get(self.p).ok_or(Error::Transport)?; self.p += 1; Ok(v) }
    fn num(&mut self) -> Result<f64, Error> { let v = *self.f.get(self.q).ok_or(Error::Transport)?; self.q += 1; Ok(v) }
    /// A list length: non-negative and no longer than what is left of the stream.
    fn count(&mut self) -> Result<usize, Error> { let n = self.int()?; if n < 0 || n as usize > self.i.len() - self.p { Err(Error::Transport) } else { Ok(n as usize) } }
    /// An index in [0, hi), or -1 when neg.
    fn ix(&mut self, hi: usize, neg: bool) -> Result<i32, Error> { let v = self.int()?; if (v < 0 && !(neg && v == -1)) || (v >= 0 && v as usize >= hi) { Err(Error::Transport) } else { Ok(v) } }
    fn u(&mut self, hi: usize) -> Result<usize, Error> { Ok(self.ix(hi, false)? as usize) }
    fn list(&mut self, hi: usize) -> Result<Vec<usize>, Error> { let n = self.count()?; (0..n).map(|_| self.u(hi)).collect() }
    fn pairs(&mut self, ha: usize, hb: usize) -> Result<Vec<i32>, Error> { let n = self.count()?; let mut v = Vec::with_capacity(2 * n); for _ in 0..n { v.push(self.ix(ha, false)?); v.push(self.ix(hb, false)?); } Ok(v) }
    fn edges(&mut self, hv: usize) -> Result<Vec<(usize, usize)>, Error> { let n = self.count()?; (0..n).map(|_| Ok((self.u(hv)?, self.u(hv)?))).collect() }
    fn opt_list(&mut self, hi: usize) -> Result<Option<Vec<i32>>, Error> {
        let n = self.int()?; if n == -1 { return Ok(None); }
        if n < 0 || n as usize > self.i.len() - self.p { return Err(Error::Transport); }
        (0..n).map(|_| self.ix(hi, false)).collect::<Result<Vec<_>, _>>().map(Some)
    }
}

/// Stable CSR grouping of (key, value) pairs (insertion order kept per key).
fn group<T: Copy>(v: usize, items: &[(usize, T)]) -> (Vec<usize>, Vec<T>) {
    let mut off = vec![0usize; v + 1];
    for &(a, _) in items { off[a + 1] += 1; }
    for i in 0..v { off[i + 1] += off[i]; }
    let mut fill = off[..v].to_vec(); let mut out: Vec<T> = Vec::with_capacity(items.len());
    // Safe fill without uninitialised memory: place by index into a pre-sized vector.
    if let Some(&(_, first)) = items.first() { out.resize(items.len(), first); }
    for &(a, t) in items { out[fill[a]] = t; fill[a] += 1; }
    (off, out)
}

impl Tk {
    pub fn decode(tk_i: &[i32], tk_f: &[f64], lim: &Limits) -> Result<Tk, Error> {
        let mut rd = Rd { i: tk_i, f: tk_f, p: 0, q: 0 };
        let g = lim.gates;
        if rd.int()? != TK_MAGIC { return Err(Error::Transport); }
        let hdr: Vec<i32> = (0..9).map(|_| rd.int()).collect::<Result<_, _>>()?;
        if hdr.iter().any(|&x| x < 0) || hdr.iter().any(|&x| x as usize > tk_i.len()) { return Err(Error::Transport); }
        let (m_slots, nb, r, a, d) = (hdr[0] as usize, hdr[1] as usize, hdr[2] as usize, hdr[3] as usize, hdr[4] as usize);
        let vs = [hdr[5] as usize, hdr[6] as usize, hdr[7] as usize, hdr[8] as usize];
        for _ in 0..a { rd.int()?; }
        let dim_atom: Vec<usize> = (0..d).map(|_| rd.u(a)).collect::<Result<_, _>>()?;
        let dim_uses: Vec<u8> = (0..d).map(|_| rd.int().map(|v| (v != 0) as u8)).collect::<Result<_, _>>()?;
        let r_flags: Vec<u32> = (0..r).map(|_| rd.int().map(|v| v as u32)).collect::<Result<_, _>>()?;
        let (mut req, mut rcost, mut grants) = (Vec::with_capacity(r), Vec::with_capacity(r), Vec::with_capacity(r));
        for _ in 0..r {
            let n = rd.count()?; let mut list = Vec::with_capacity(n);
            for _ in 0..n { let atom = rd.u(a)?; let is_true = rd.int()? != 0; let rq = rd.int()?; let need = rd.num()?; list.push(Req { atom, is_true, need, rq }); }
            req.push(list);
            let n = rd.count()?;
            if n == 0 { rcost.push(None); } else { let mut v = vec![0f64; d]; for _ in 0..n { let dd = rd.u(d)?; let amount = rd.num()?; v[dd] += amount; } rcost.push(Some(v)); }
            let n = rd.count()?; let mut gl = Vec::with_capacity(n);
            for _ in 0..n {
                let atom = rd.u(a)?; let kind = rd.int()?; let nc = rd.count()?; let mut clauses = Vec::with_capacity(nc);
                for _ in 0..nc { let ne = rd.count()?; let mut clause = Vec::with_capacity(ne); for _ in 0..ne { let x = rd.u(a)?; let is_true = rd.int()? != 0; let need = rd.num()?; clause.push((x, is_true, need)); } clauses.push(clause); }
                gl.push(Grant { atom, kind, clauses });
            }
            grants.push(gl);
        }
        let ends = |rd: &mut Rd, kind: u8| -> Result<Vec<i32>, Error> {
            (0..4 * r).map(|k| match kind {
                // rFrom: -2 = global origin (transport-tables.mjs), -1 = unresolved.
                3 => { let v = rd.int()?; if v < -2 || (v >= 0 && v as usize >= vs[k / r]) { Err(Error::Transport) } else { Ok(v) } }
                0 => rd.ix(vs[k / r], true), 1 => rd.int(), _ => rd.ix(nb, true) }).collect()
        };
        let r_from = ends(&mut rd, 3)?; let r_to = ends(&mut rd, 0)?; let r_end = ends(&mut rd, 1)?; let r_roll = ends(&mut rd, 2)?;
        let mut worlds = Vec::with_capacity(4);
        for &v in &vs {
            let flags: Vec<u8> = (0..v).map(|_| rd.int().map(|x| x as u8)).collect::<Result<_, _>>()?;
            let base: Vec<i32> = (0..v).map(|_| rd.ix(nb, true)).collect::<Result<_, _>>()?;
            let dashed: Vec<u8> = (0..v).map(|_| rd.int().map(|x| (x != 0) as u8)).collect::<Result<_, _>>()?;
            let topo_order = rd.list(v)?;
            let edges = rd.edges(v)?;
            let (out_off, out_to) = group(v, &edges);
            let mut base_node = vec![-1i32; nb];
            for n in 0..v { if dashed[n] == 0 && base[n] >= 0 { base_node[base[n] as usize] = n as i32; } }
            worlds.push(World { v, flags, base, dashed, topo_order, edges, out_off, out_to, base_node });
        }
        let n_stones = rd.count()?; let mut stones = Vec::with_capacity(n_stones);
        for _ in 0..n_stones {
            let f2p = rd.int()? == 1; let base = rd.ix(nb, true)?; let ambiguous2 = rd.int()? == 1; let reviewed = rd.list(r)?;
            let land = [rd.opt_list(vs[0])?, rd.opt_list(vs[1])?, rd.opt_list(vs[2])?];
            let n3 = rd.int()?;
            let land3 = if n3 == -1 { None } else {
                if n3 < 0 || n3 as usize > tk_i.len() { return Err(Error::Transport); }
                Some((0..n3).map(|_| Ok(Land3 { w0: rd.ix(vs[0], true)?, paths: rd.ix(vs[3], true)?, conn: [rd.ix(vs[3], true)?, rd.ix(vs[3], true)?] })).collect::<Result<Vec<_>, Error>>()?)
            };
            let conn_land = [rd.ix(vs[2], true)?, rd.ix(vs[2], true)?];
            stones.push(Stone { f2p, base, ambiguous2, reviewed, land, land3, conn_land });
        }
        let _u2 = rd.list(vs[2])?; let e2 = rd.edges(vs[2])?;
        let u3 = rd.list(vs[3])?; let e3 = rd.edges(vs[3])?;
        let mut univ3 = vec![0u8; vs[3]]; for &n in &u3 { univ3[n] = 1; }
        let owner_nodes: Vec<Vec<usize>> = (0..nb).map(|_| rd.list(vs[2])).collect::<Result<_, _>>()?;
        let surface_seeds: Vec<Vec<usize>> = (0..nb).map(|_| rd.list(vs[0])).collect::<Result<_, _>>()?;
        let surface_out = rd.edges(vs[0])?;
        let (surface_off, surface_to) = group(vs[0], &surface_out);
        let w0to3: Vec<i32> = (0..vs[0]).map(|_| rd.ix(vs[3], false)).collect::<Result<_, _>>()?;
        let base_safe: Vec<u8> = (0..nb).map(|_| rd.int().map(|x| (x != 0) as u8)).collect::<Result<_, _>>()?;
        let mut slots = Vec::with_capacity(m_slots);
        for _ in 0..m_slots {
            let own_w = rd.pairs(vs[0], g)?; let own_r = rd.pairs(vs[0], g)?; let own_t = rd.pairs(vs[0], g)?;
            let ns = rd.count()?; let mut seed_k = Vec::with_capacity(ns);
            for _ in 0..ns { let n = rd.u(g)?; let k = rd.u(g)?; let typed = rd.list(g)?; seed_k.push(SeedK { n, k, typed }); }
            let ret_a = rd.pairs(vs[1], g)?; let ret_t = rd.pairs(vs[1], g)?; let ret_sec = rd.pairs(vs[2], g)?;
            slots.push(Slot { own_w, own_r, own_t, seed_k, ret_a, ret_t, ret_sec });
        }
        let off_w = rd.pairs(vs[0], g)?;
        let kc = [rd.pairs(vs[2], g)?, rd.pairs(vs[3], g)?];
        let kb = [rd.pairs(nb, g)?, rd.pairs(nb, g)?];
        let mut walks = Vec::with_capacity(2);
        for hv in [vs[3], vs[2]] { let n = rd.count()?; let mut list = Vec::with_capacity(n); for _ in 0..n { let gate = rd.u(g)?; let pairs = rd.edges(hv)?; list.push(Walk { gate, pairs }); } walks.push(list); }
        let walk2 = walks.pop().unwrap_or_default(); let walk3 = walks.pop().unwrap_or_default();
        let reach_loc = [rd.pairs(vs[0], g)?, rd.pairs(vs[1], g)?, rd.pairs(vs[2], g)?];
        let any_section = rd.pairs(nb, g)?;
        let level_atoms = rd.pairs(a, lim.skills)?; let item_atoms = rd.pairs(a, lim.items)?;
        let coins_atom = rd.ix(a, true)?; let coins_item = rd.ix(lim.items, true)?; let coins_non_shop = rd.ix(g, true)?;
        let cond = [rd.ix(a, true)?, rd.ix(a, true)?, rd.ix(a, true)?, rd.ix(a, true)?];
        let nt = rd.count()?; let mut renew = Vec::with_capacity(nt);
        for _ in 0..nt { let task = rd.u(lim.tasks)?; let flags = rd.int()?; let spatial = rd.u(g)?; let inputs = rd.pairs(lim.items, g)?; renew.push(RenTask { task, flags, spatial, inputs }); }
        if rd.p != tk_i.len() || rd.q != tk_f.len() { return Err(Error::Transport); }
        let mut rid = vec![0u32; r]; let mut next = 1u32;
        for k in 0..r { if rcost[k].is_some() { rid[k] = next; next += 1; } }
        let t_gate = slots.iter().map(|s| { let mut set = vec![0u8; vs[0]]; for k in (0..s.own_t.len()).step_by(2) { set[s.own_t[k] as usize] = 1; } set }).collect();
        let world_stones = [0, 1, 2].map(|w| stones.iter().enumerate().map(|(idx, s)| PStone { idx, land: s.land[w].clone() }).collect());
        let needs = |k: usize| { let f = r_flags[k]; f & (RT_CARPET | RT_GLOBAL) != 0 || (f & RT_RETURN_KIND != 0 && !(f & RT_BIDI != 0 && f & RT_GLOBAL == 0)) };
        let any_needs_return = (0..r).any(needs);
        Ok(Tk { m_slots, nb, r, a, d, dim_atom, dim_uses, r_flags, req, rcost, rid, grants, r_from, r_to, r_end, r_roll, worlds, stones,
            conn_edges: [e2, e3], univ3, owner_nodes, surface_seeds, surface_off, surface_to, w0to3, base_safe, slots, t_gate, off_w, kc, kb, walk3, walk2,
            reach_loc, any_section, level_atoms, item_atoms, coins_atom, coins_item, coins_non_shop, cond, renew, world_stones, any_needs_return })
    }
    fn needs_return(&self, r: usize) -> bool { let f = self.r_flags[r]; f & (RT_CARPET | RT_GLOBAL) != 0 || (f & RT_RETURN_KIND != 0 && !(f & RT_BIDI != 0 && f & RT_GLOBAL == 0)) }
}

// ---- costs ----------------------------------------------------------------------------
/// Cost vectors by id: 0 = null (free), 1..=R' = static route costs, then
/// journey sums. reset() drops the sums between top-level kernel calls.
pub struct Arena { d: usize, data: Vec<f64>, n: u32, base_n: u32 }
impl Arena {
    fn new(t: &Tk) -> Arena {
        let mut ar = Arena { d: t.d, data: Vec::new(), n: 0, base_n: 0 };
        for c in t.rcost.iter().flatten() { ar.data.extend_from_slice(c); ar.n += 1; }
        ar.base_n = ar.n; ar
    }
    fn reset(&mut self) { self.n = self.base_n; self.data.truncate(self.base_n as usize * self.d); }
    #[inline] fn get(&self, id: u32) -> &[f64] { let s = (id as usize - 1) * self.d; &self.data[s..s + self.d] }
    /// JS add(a, b): null operands return the other side unchanged.
    fn add(&mut self, a: u32, b: u32) -> u32 {
        if b == 0 { return a; } if a == 0 { return b; }
        let (sa, sb) = ((a as usize - 1) * self.d, (b as usize - 1) * self.d);
        for k in 0..self.d { let v = self.data[sa + k] + self.data[sb + k]; self.data.push(v); }
        self.n += 1; self.n
    }
    fn pop(&mut self) { self.n -= 1; self.data.truncate(self.n as usize * self.d); }
    fn affordable(&self, c: u32, budget: &[f64]) -> bool { if c == 0 { return true; } let v = self.get(c); (0..self.d).all(|k| !(v[k] > budget[k])) }
    fn affordable2(&self, a: u32, b: u32, budget: &[f64]) -> bool {
        for k in 0..self.d { let x = if a == 0 { 0.0 } else { self.get(a)[k] }; let y = if b == 0 { 0.0 } else { self.get(b)[k] }; if x + y > budget[k] { return false; } }
        true
    }
    fn dominates(&self, a: u32, b: u32) -> bool {
        if a == 0 { return true; }
        let va = self.get(a);
        for k in 0..self.d { let y = if b == 0 { 0.0 } else { self.get(b)[k] }; if va[k] > y { return false; } }
        true
    }
}

/// affordableTransportPaths: Pareto cost lists per node (empty = unreached).
fn pareto(ar: &mut Arena, v: usize, seeds: &[(usize, u32)], budget: &[f64], mut expand: impl FnMut(usize, &mut Vec<(usize, u32)>)) -> Vec<Vec<u32>> {
    let mut paths: Vec<Vec<u32>> = vec![Vec::new(); v];
    let mut queue: Vec<(usize, u32)> = Vec::new();
    fn put(ar: &Arena, paths: &mut [Vec<u32>], queue: &mut Vec<(usize, u32)>, budget: &[f64], id: usize, cost: u32) -> bool {
        if !ar.affordable(cost, budget) { return false; }
        let prior = &paths[id];
        if !prior.is_empty() {
            if prior.iter().any(|&old| ar.dominates(old, cost)) { return false; }
            let mut remaining: Vec<u32> = prior.iter().copied().filter(|&old| !ar.dominates(cost, old)).collect();
            if remaining.len() >= CAP { return false; }
            remaining.push(cost); paths[id] = remaining;
        } else { paths[id] = vec![cost]; }
        queue.push((id, cost));
        true
    }
    for &(id, cost) in seeds { put(ar, &mut paths, &mut queue, budget, id, cost); }
    let mut buf = Vec::new(); let mut q = 0;
    while q < queue.len() {
        let (u, c) = queue[q]; q += 1;
        buf.clear(); expand(u, &mut buf);
        for &(to, ec) in &buf {
            let created = c != 0 && ec != 0;
            if created && !ar.affordable2(c, ec, budget) { continue; }   // same test add() + affordable() would make
            let nc = ar.add(c, ec);
            if !put(ar, &mut paths, &mut queue, budget, to, nc) && created { ar.pop(); }
        }
    }
    paths
}
fn keys(res: &[Vec<u32>]) -> Vec<u8> { res.iter().map(|c| (!c.is_empty()) as u8).collect() }

// ---- solve-time context ---------------------------------------------------------------
pub struct Auto { facts: [Vec<f64>; 3], reach_loc: [Vec<u8>; 3], reach_bases: [Vec<u8>; 3] }
/// reward: per task, 1 when a fired reward edge counts as this member's item
/// evidence (automatic transport; empty otherwise).
pub struct Member { owned: Vec<u8>, pub facts: Vec<f64>, pub reward: Vec<u8>, pub auto: Option<Auto> }
pub struct Ctx { pub f2p: bool, consumable: bool, pub automatic: bool, shared: bool, pub members: Vec<Member> }
impl Ctx {
    fn facts(&self, m: usize, w: usize) -> &[f64] {
        let mem = &self.members[m];
        match (self.automatic, mem.auto.as_ref()) { (true, Some(a)) => &a.facts[w], _ => &mem.facts }
    }
}
/// A blob's transport payload (state-bind.mjs): context + baseline blob ranges.
pub struct Tin { pub ctx: Ctx, pub baselines: Vec<(usize, usize)>, shared_access: bool }

pub fn payload(t: &Tk, b: &[u8], at: usize, tasks: usize) -> Result<Tin, Error> {
    let e = Error::Payload;
    let rd_i = |o: usize| -> Result<i32, Error> {
        let s = at.checked_add(o).ok_or(e)?;
        let stop = s.checked_add(4).ok_or(e)?;
        b.get(s..stop).map(|c| i32::from_le_bytes([c[0], c[1], c[2], c[3]])).ok_or(e)
    };
    let h: Vec<i32> = (0..6).map(|k| rd_i(4 * k)).collect::<Result<_, _>>()?;
    let (mode, m, n_base) = (h[0], h[1], h[2]);
    if m < 1 || m as usize > t.m_slots || n_base < 0 || h[3] as usize != t.a || h[4] as usize != t.nb || h[3] < 0 || h[4] < 0 { return Err(e); }
    let (m, n_base) = (m as usize, n_base as usize);
    let automatic = mode & TMODE_AUTO != 0;
    if if automatic { n_base != m } else { n_base != 0 } { return Err(e); }
    // h[5]: reward mask width, the task count with automatic transport, else 0.
    let r = h[5];
    if r != 0 && (!automatic || r < 0 || r as usize != tasks) { return Err(e); }
    let r = r as usize;
    let facts_at = 24usize;
    let facts_bytes = m.checked_mul(t.a).and_then(|x| x.checked_mul(8)).ok_or(e)?;
    let owned_at = facts_at.checked_add(facts_bytes).ok_or(e)?;
    let owned_bytes = m.checked_mul(t.nb).ok_or(e)?;
    let reward_at = owned_at.checked_add(owned_bytes).ok_or(e)?;
    let end = reward_at.checked_add(m.checked_mul(r).ok_or(e)?).ok_or(e)?;
    if at.checked_add(end).map_or(true, |x| x > b.len()) { return Err(e); }
    let mut members = Vec::with_capacity(m);
    for k in 0..m {
        let facts = (0..t.a).map(|x| { let s = at + facts_at + 8 * (k * t.a + x); f64::from_le_bytes(b[s..s + 8].try_into().unwrap_or([0; 8])) }).collect();
        let owned: Vec<u8> = b[at + owned_at + k * t.nb..at + owned_at + (k + 1) * t.nb].to_vec();
        if owned.iter().any(|&x| x > 1) { return Err(e); }
        let reward: Vec<u8> = b[at + reward_at + k * r..at + reward_at + (k + 1) * r].to_vec();
        if reward.iter().any(|&x| x > 1) { return Err(e); }
        members.push(Member { owned, facts, reward, auto: None });
    }
    let mut off = end.checked_add(7).ok_or(e)? & !7; let mut baselines = Vec::with_capacity(n_base);
    for _ in 0..n_base {
        let len = rd_i(off)?; if len < 0 { return Err(e); }
        let start = at.checked_add(off).and_then(|x| x.checked_add(8)).ok_or(e)?;
        let stop = start.checked_add(len as usize).ok_or(e)?;
        if stop > b.len() { return Err(e); }
        baselines.push((start, len as usize));
        off = off.checked_add(8).and_then(|x| x.checked_add(len as usize)).and_then(|x| x.checked_add(7)).ok_or(e)? & !7;
    }
    Ok(Tin { ctx: Ctx { f2p: mode & TMODE_F2P != 0, consumable: mode & TMODE_CONSUMABLE != 0, automatic, shared: mode & TMODE_SHARED_RULE != 0, members },
        baselines, shared_access: mode & TMODE_SHARED != 0 })
}

impl Tk {
    /// deriveAutomaticTransport for one member from its solved baseline closure.
    /// reward: the member's reward mask (empty: no reward edge counts).
    pub fn auto_facts(&self, p: &Pack, explicit: &[f64], reward: &[u8], f2p_world: bool, fired: &[u8], levels: &[i32], base_has_blob: &[u8]) -> Auto {
        let base_has = |i: usize| base_has_blob[i] == 1 || (p.item_base[i] >= 0 && fired[p.item_base[i] as usize] == 1);
        let edges = |i: usize| (p.item_edge_off[i] as usize..p.item_edge_off[i + 1] as usize).map(|k| p.item_edge[k] as usize);
        let mut ren = vec![0u8; p.t];
        let input_ren = |i: usize, ren: &[u8]| -> bool {
            if base_has(i) { return true; }
            for x in edges(i) {
                if p.edge_flags[x] & EF_REWARD != 0 { continue; }
                let multi = p.edge_multi_pub[x];
                if (fired[p.edge_pub[x] as usize] != 0 || (multi >= 0 && fired[multi as usize] != 0)) && ren[p.edge_task[x] as usize] != 0 { return true; }
            }
            false
        };
        loop {
            let mut changed = false;
            for t in &self.renew {
                if ren[t.task] != 0 || fired[t.spatial] == 0 { continue; }
                let (mut any, mut ok) = (false, true);
                let mut k = 0;
                while k < t.inputs.len() && ok { if fired[t.inputs[k + 1] as usize] != 0 { any = true; if !input_ren(t.inputs[k] as usize, &ren) { ok = false; } } k += 2; }
                if !ok || (t.flags & REN_RECORD_ITEMS != 0 && !any) { continue; }
                ren[t.task] = 1; changed = true;
            }
            if !changed { break; }
        }
        let filtered = |i: usize, renewable_only: bool, non_shop_base: Option<bool>| -> u8 {
            let (mut has, mut renewable) = (false, false);
            if non_shop_base.unwrap_or_else(|| base_has(i)) { has = true; renewable = true; }
            for x in edges(i) {
                if renewable { break; }
                if fired[p.edge_pub[x] as usize] == 0 { continue; }
                // A completed task's one-time reward is evidence, never renewable.
                if p.edge_flags[x] & EF_REWARD != 0 { if reward.get(p.edge_task[x] as usize) == Some(&1) { has = true; } continue; }
                has = true; if ren[p.edge_task[x] as usize] != 0 { renewable = true; }
            }
            if renewable_only { renewable as u8 } else if has { if renewable { 2 } else { 1 } } else { 0 }
        };
        let mut base = explicit.to_vec();
        for k in (0..self.level_atoms.len()).step_by(2) {
            let (a, level) = (self.level_atoms[k] as usize, levels[self.level_atoms[k + 1] as usize]);
            if base[a].is_nan() && level >= 1 { base[a] = level as f64; }
        }
        for k in (0..self.item_atoms.len()).step_by(2) {
            let (a, v) = (self.item_atoms[k] as usize, filtered(self.item_atoms[k + 1] as usize, false, None));
            if v != 0 { let prior = if base[a].is_nan() { 0.0 } else { base[a] }; base[a] = prior.max(if v == 2 { RENEWABLE } else { 1.0 }); }
        }
        if self.coins_atom >= 0 && self.coins_item >= 0 {
            let non_shop = self.coins_non_shop >= 0 && fired[self.coins_non_shop as usize] == 1;
            if filtered(self.coins_item as usize, true, Some(non_shop)) != 0 {
                let a = self.coins_atom as usize; let prior = if base[a].is_nan() { 0.0 } else { base[a] }; base[a] = prior.max(RENEWABLE);
            }
        }
        let [c_origin, c_active, c_book, c_free] = self.cond;
        let mut facts: [Vec<f64>; 3] = Default::default(); let mut reach_loc: [Vec<u8>; 3] = Default::default(); let mut reach_bases: [Vec<u8>; 3] = Default::default();
        for w in 0..3 {
            let wd = &self.worlds[w];
            let (mut loc, mut bases) = (vec![0u8; wd.v], vec![0u8; self.nb]);
            let list = &self.reach_loc[w]; let mut safe = false;
            for k in (0..list.len()).step_by(2) {
                if fired[list[k + 1] as usize] == 0 { continue; }
                let n = list[k] as usize; let b = wd.base[n];
                loc[n] = 1;
                if b >= 0 { bases[b as usize] = 1; if self.base_safe[b as usize] != 0 && wd.flags[n] & NF_NUMERIC != 0 { safe = true; } }
            }
            if w > 0 { for k in (0..self.any_section.len()).step_by(2) { if fired[self.any_section[k + 1] as usize] != 0 { let b = self.any_section[k] as usize; bases[b] = 1; if self.base_safe[b] != 0 { safe = true; } } } }
            let mut f = base.clone();
            if safe && c_origin >= 0 && f[c_origin as usize].is_nan() { f[c_origin as usize] = 1.0; }
            let explicit_active = if c_active >= 0 { f[c_active as usize] } else { f64::NAN };
            let explicit_book = if c_book >= 0 { f[c_book as usize] } else { f64::NAN };
            let book = if !explicit_active.is_nan() { explicit_active } else if !explicit_book.is_nan() { explicit_book } else if f2p_world && safe { 1.0 } else { f64::NAN };
            if !book.is_nan() { for c in [c_active, c_book] { if c >= 0 && f[c as usize].is_nan() { f[c as usize] = book; } } }
            if f2p_world && c_free >= 0 && f[c_free as usize].is_nan() { f[c_free as usize] = 1.0; }
            facts[w] = f; reach_loc[w] = loc; reach_bases[w] = bases;
        }
        Auto { facts, reach_loc, reach_bases }
    }
}

// ---- kernel ---------------------------------------------------------------------------
pub struct Kern { ctx: Ctx, memo: HashMap<(usize, usize, u8), Rc<Vec<u8>>>, ar: Arena }
#[derive(Clone, Copy)]
struct PathOpts<'a> { owned: &'a [u8], initial: &'a [usize], rows: Option<&'a [u8]>, budget: &'a [f64], physical_upper: bool, proof_lower: bool,
    require_return: bool, automatic: bool, f2p: bool, stones: &'a [PStone], zero_cost: bool }
struct PathsOut { reached: Vec<Vec<u32>>, back: Option<Vec<Vec<u32>>> }
#[derive(Clone, Copy, PartialEq, Eq)] enum Bound { None, Lower, Upper }
struct ConnOpts<'a> { owners: Vec<Vec<u8>>, typed: Option<&'a [u8]>, walking: &'a [(usize, usize)], stones: Vec<CStone>, seeds: Option<Vec<i32>>,
    claimed: Vec<u8>, budget: Vec<f64>, bound: Bound, zero_cost: bool }

impl Tk {
    fn budget_of(&self, values: Option<&[f64]>) -> Vec<f64> {
        (0..self.d).map(|d| {
            let v = values.map_or(f64::NAN, |x| x[self.dim_atom[d]]);
            if self.dim_uses[d] != 0 { if v == 1.0 { 2.0 } else { 1.0 } } else if v.is_nan() { 0.0 } else { v }
        }).collect()
    }
    fn claimed_all(&self, ctx: &Ctx) -> Vec<u8> {
        let mut c = vec![0u8; self.nb];
        for m in &ctx.members { for b in 0..self.nb { if m.owned[b] != 0 { c[b] = 1; } } }
        c
    }
    fn grant(&self, list: &[Grant], a: &Auto, to: i32, planning_chunk: i32, w: usize, out: &mut Vec<usize>) {
        for g in list {
            if !a.facts[w][g.atom].is_nan() { continue; }
            let ok = if g.kind == GK_ALWAYS { true }
                else if g.kind == GK_LODE_REACH { (to >= 0 && a.reach_loc[w][to as usize] == 1) || (planning_chunk >= 0 && to < 0 && a.reach_bases[w][planning_chunk as usize] == 1) }
                else { g.clauses.iter().any(|c| c.iter().all(|&(x, is_true, need)| { let v = a.facts[w][x]; !v.is_nan() && if is_true { v == 1.0 } else { v >= need } })) };
            if ok { out.push(g.atom); }
        }
    }
    /// evaluateTransportRoutes before requireTeleportReturns; mode 0 normal, 1 roll planning, 2 physical.
    fn pre_rows(&self, ctx: &Ctx, w: usize, m: usize, mode: u8) -> Vec<u8> {
        let member = &ctx.members[m]; let f2p = ctx.f2p;
        let auto = if ctx.automatic && mode != 2 { member.auto.as_ref() } else { None };
        let facts: &[f64] = match auto { Some(a) => &a.facts[w], None => &member.facts };
        let off = w * self.r; let mut avail = vec![0u8; self.r]; let mut granted: Vec<usize> = Vec::new();
        for r in 0..self.r {
            let flags = self.r_flags[r]; let ep = self.r_end[off + r];
            let mut bad = flags & RT_STATIC_UNKNOWN != 0;
            if !bad && f2p && flags & (RT_F2P_UNMET | RT_F2P_UNKNOWN) != 0 { bad = true; }
            if !bad && flags & RT_CONSUMABLE != 0 && !ctx.consumable { bad = true; }
            let roll = if auto.is_some() && self.r_roll[off + r] >= 0 && (!f2p || ep & EP_ROLL_F2P_OK != 0) { self.r_roll[off + r] } else { -1 };
            let planning = mode == 1 && roll >= 0;
            if !bad && ep & EP_FROM_FAIL != 0 { bad = true; }
            if !bad && ep & EP_TO_FAIL != 0 && !(planning && ep & EP_TO_PLANNING_DROP != 0) { bad = true; }
            if !bad && f2p && ((self.r_from[off + r] >= 0 && ep & EP_FROM_NOT_FREE != 0) || (self.r_to[off + r] >= 0 && ep & EP_TO_NOT_FREE != 0)) { bad = true; }
            if bad { continue; }
            if let Some(a) = auto { granted.clear(); self.grant(&self.grants[r], a, self.r_to[off + r], if planning { roll } else { -1 }, w, &mut granted); }
            for q in &self.req[r] {
                let actual = if q.rq & RQ_MEMBERSHIP != 0 { if f2p { 0.0 } else { 1.0 } } else { let v = facts[q.atom]; if v.is_nan() && granted.contains(&q.atom) { 1.0 } else { v } };
                let fail = if actual.is_nan() { true } else if q.is_true { actual != 1.0 } else { actual < q.need };
                if !fail { continue; }
                if mode == 2 && ((q.rq & RQ_PERSONAL != 0 && q.rq & RQ_KEEP_PHYSICAL == 0) || (q.rq & RQ_MEMBERSHIP != 0 && !f2p)) { continue; }
                bad = true; break;
            }
            if !bad { avail[r] = 1; }
        }
        avail
    }
    /// Rows after requireTeleportReturns (normal / planning); physical rows skip it.
    fn rows(&self, k: &mut Kern, w: usize, m: usize, mode: u8) -> Rc<Vec<u8>> {
        if let Some(v) = k.memo.get(&(w, m, mode)) { return v.clone(); }
        let pre = self.pre_rows(&k.ctx, w, m, mode);
        let avail = if mode != 2 && self.any_needs_return {
            let planning = if k.ctx.automatic && mode == 0 { Some(self.rows(k, w, m, 1)) } else { None };
            self.require_returns(k, w, m, &pre, planning.as_deref().map(|v| &v[..]))
        } else { pre };
        let rc = Rc::new(avail); k.memo.insert((w, m, mode), rc.clone()); rc
    }
    fn surface_reach(&self, owned: &[u8], f2p: bool) -> Vec<usize> {
        let w0 = &self.worlds[0]; let mut reached = vec![0u8; w0.v]; let mut queue: Vec<usize> = Vec::new();
        let eligible = |n: usize| w0.base[n] >= 0 && owned[w0.base[n] as usize] == 1 && w0.flags[n] & NF_BLOCKED_REGION == 0 && (!f2p || w0.flags[n] & NF_FREE_S != 0);
        for b in 0..self.nb { if owned[b] != 0 { for &n in &self.surface_seeds[b] { if reached[n] == 0 && eligible(n) { reached[n] = 1; queue.push(n); } } } }
        let mut q = 0;
        while q < queue.len() { let u = queue[q]; q += 1; for i in self.surface_off[u]..self.surface_off[u + 1] { let n = self.surface_to[i]; if reached[n] == 0 && eligible(n) { reached[n] = 1; queue.push(n); } } }
        queue
    }
    fn require_returns(&self, k: &mut Kern, w: usize, m: usize, pre: &[u8], planning: Option<&[u8]>) -> Vec<u8> {
        let (rn, nb) = (self.r, self.nb); let off = w * rn; let wd = &self.worlds[w];
        let ctx = &k.ctx; let ar = &mut k.ar;
        let member = &ctx.members[m]; let f2p = ctx.f2p;
        let auto = if ctx.automatic { member.auto.as_ref() } else { None };
        let owned = &member.owned;
        let claimed: Vec<u8> = if ctx.shared { self.claimed_all(ctx) } else { owned.clone() };
        let mut initial: Vec<usize> = if w == 0 { self.surface_reach(owned, f2p) } else {
            (0..nb).filter(|&b| owned[b] != 0).filter_map(|b| { let n = wd.base_node[b]; if n >= 0 && wd.flags[n as usize] & NF_ZERO_BASE != 0 { Some(n as usize) } else { None } }).collect()
        };
        if let Some(a) = auto { for n in 0..wd.v { if a.reach_loc[w][n] != 0 && wd.base[n] >= 0 && owned[wd.base[n] as usize] != 0 { initial.push(n); } } }
        let has_roots = !initial.is_empty();
        let mut estimated_home = false;
        if let Some(a) = auto {
            for list in [Some(pre), planning].into_iter().flatten() {
                for r in 0..rn {
                    if estimated_home { break; }
                    if list[r] == 0 || self.r_flags[r] & RT_LODESTONE == 0 || self.r_to[off + r] >= 0 { continue; }
                    let roll = self.r_roll[off + r];
                    if roll >= 0 && (!f2p || self.r_end[off + r] & EP_ROLL_F2P_OK != 0) && claimed[roll as usize] != 0 && a.reach_bases[w][roll as usize] != 0 { estimated_home = true; }
                }
            }
        }
        let budget = self.budget_of(Some(match auto { Some(a) => &a.facts[w], None => &member.facts }));
        let stones = &self.world_stones[w];
        let common = PathOpts { owned: &claimed, initial: &initial, rows: Some(pre), budget: &budget, physical_upper: false, proof_lower: false,
            require_return: true, automatic: ctx.automatic, f2p, stones, zero_cost: false };
        let mut home: Option<Vec<Vec<u32>>> = None; let mut by_base: HashMap<i32, Vec<Vec<u32>>> = HashMap::new();
        let mut back_to = |to: usize, ar: &mut Arena| -> Vec<u32> {
            let b = wd.base[to];
            if b >= 0 && claimed[b as usize] != 0 {
                if home.is_none() { home = Some(self.paths(ar, w, &common).back.unwrap_or_default()); }
                return home.as_ref().map_or_else(Vec::new, |h| h[to].clone());
            }
            if !by_base.contains_key(&b) {
                let mut owned2 = claimed.clone(); if b >= 0 { owned2[b as usize] = 1; }
                let back = self.paths(ar, w, &PathOpts { owned: &owned2, ..common }).back.unwrap_or_default();
                by_base.insert(b, back);
            }
            by_base.get(&b).map_or_else(Vec::new, |x| x[to].clone())
        };
        let mut escape: Vec<u32> = Vec::new();
        for r in 0..rn {
            if pre[r] != 0 && self.r_flags[r] & RT_GLOBAL != 0 && self.r_to[off + r] >= 0 {
                let to = self.r_to[off + r] as usize;
                for c in back_to(to, ar) { let s = ar.add(self.rid[r], c); escape.push(s); }
            }
        }
        let mut out = vec![0u8; rn];
        for r in 0..rn {
            if pre[r] == 0 { continue; }
            if !self.needs_return(r) { out[r] = 1; continue; }
            let rc = self.rid[r];
            let mut back = has_roots && ((estimated_home && ar.affordable(rc, &budget)) || escape.iter().any(|&c| ar.affordable2(rc, c, &budget)));
            let to = self.r_to[off + r];
            if !back && to >= 0 { back = back_to(to as usize, ar).iter().any(|&c| ar.affordable2(rc, c, &budget)); }
            if back { out[r] = 1; }
        }
        out
    }
    fn lodestone_usable(&self, idx: usize, to: usize, avail: Option<&[u8]>, off: usize, lower: bool) -> bool {
        let s = &self.stones[idx]; let mut any = !s.reviewed.is_empty(); let mut usable = false;
        if let Some(a) = avail {
            for &r in &s.reviewed { if a[r] != 0 { usable = true; } }
            for r in 0..self.r { if self.r_flags[r] & RT_LODESTONE != 0 && self.r_to[off + r] == to as i32 { any = true; if a[r] != 0 { usable = true; } } }
        }
        !any || (!lower && usable)
    }

    /// transportReachabilityPaths: { reached (round trips, or outward), back }.
    fn paths(&self, ar: &mut Arena, w: usize, o: &PathOpts) -> PathsOut {
        let wd = &self.worlds[w]; let v = wd.v; let rn = self.r; let off = w * rn; let f2p = o.f2p; let avail = o.rows;
        let cache = w == 0;
        let cost = |r: usize| -> u32 { if o.zero_cost { 0 } else { self.rid[r] } };
        let admitted: Option<Vec<u8>> = if cache { avail.map(|a| {
            let mut ad = vec![0u8; self.nb];
            for r in 0..rn { if a[r] != 0 { for n in [self.r_from[off + r], self.r_to[off + r]] { if n >= 0 && wd.base[n as usize] >= 0 { ad[wd.base[n as usize] as usize] = 1; } } } }
            ad
        }) } else { None };
        let mut elig = vec![0u8; v];
        for n in 0..v {
            let b = wd.base[n]; let fl = wd.flags[n];
            elig[n] = (b >= 0 && o.owned[b as usize] == 1 && (!cache || fl & NF_BLOCKED_REGION == 0 || admitted.as_ref().map_or(false, |a| a[b as usize] == 1))
                && (!f2p || fl & NF_FREE_P != 0)) as u8;
        }
        let mut in0 = vec![0u8; v];
        for &n in o.initial { in0[n] = 1; }
        for n in 0..v { if elig[n] != 0 && wd.flags[n] & NF_TOPO_TARGET != 0 { in0[n] = 1; } }
        for u in 0..v { if elig[u] != 0 { for i in wd.out_off[u]..wd.out_off[u + 1] { let t = wd.out_to[i]; if elig[t] != 0 { in0[u] = 1; in0[t] = 1; } } } }
        let mut legs_out: Vec<(usize, (usize, usize))> = Vec::new();
        if let Some(a) = avail {
            for r in 0..rn {
                if a[r] == 0 || self.r_flags[r] & RT_GLOBAL != 0 { continue; }
                let (x, y) = (self.r_from[off + r], self.r_to[off + r]);
                if x < 0 || y < 0 { continue; }
                let mut leg = |p: usize, q: usize| { if elig[p] == 0 || elig[q] == 0 { return; } in0[p] = 1; in0[q] = 1; legs_out.push((p, (q, r))); };
                leg(x as usize, y as usize);
                if self.r_flags[r] & RT_BIDI != 0 { leg(y as usize, x as usize); }
            }
        }
        let (lo_off, lo) = group(v, &legs_out);
        let mut globals: Vec<(usize, usize)> = Vec::new(); let mut g_first = vec![-1i32; v];
        if let Some(a) = avail {
            for r in 0..rn {
                if a[r] == 0 || self.r_flags[r] & RT_GLOBAL == 0 { continue; }
                let b = self.r_to[off + r];
                if b < 0 || elig[b as usize] == 0 { continue; }
                let b = b as usize; let gi = globals.len(); globals.push((r, b));
                if in0[b] == 0 && g_first[b] < 0 { g_first[b] = gi as i32; }
            }
        }
        let in_nodes = |n: usize| in0[n] == 1 || g_first[n] >= 0;
        let allowed = |u: usize, gi: usize| elig[u] == 1 && (in0[u] == 1 || (g_first[u] >= 0 && g_first[u] as usize <= gi));
        let seeds: Vec<(usize, u32)> = o.initial.iter().filter(|&&n| elig[n] != 0).map(|&n| (n, 0)).collect();
        let budget = o.budget;
        let outward = pareto(ar, v, &seeds, budget, |u, out| {
            if elig[u] != 0 { for i in wd.out_off[u]..wd.out_off[u + 1] { let t = wd.out_to[i]; if elig[t] != 0 { out.push((t, 0)); } } }
            for &(t, r) in &lo[lo_off[u]..lo_off[u + 1]] { out.push((t, cost(r))); }
            for (gi, &(r, t)) in globals.iter().enumerate() { if allowed(u, gi) { out.push((t, cost(r))); } }
        });
        if o.physical_upper || (!o.require_return && !o.automatic) { return PathsOut { reached: outward, back: None }; }
        let landing = |list: &[i32]| -> i32 { let (mut hit, mut count) = (-1i32, 0); for &n in list { if n >= 0 && in_nodes(n as usize) && elig[n as usize] != 0 { hit = n; count += 1; } } if count == 1 { hit } else { -1 } };
        let mut returns: Vec<usize> = Vec::new();
        for st in o.stones {
            if f2p && !self.stones[st.idx].f2p { continue; }
            let Some(land) = st.land.as_ref() else { continue };
            let to = landing(land);
            if to >= 0 && !outward[to as usize].is_empty() && self.lodestone_usable(st.idx, to as usize, avail, off, o.proof_lower) { returns.push(to as usize); }
        }
        // Match transport-access.mjs reverse graph order: preserve exact `nodes` Set
        // insertion order (initial -> topology targets & incoming edges -> legs ->
        // globals) and `graph` Map insertion order (walking edges -> legs -> globals
        // -> returns), emitting each `from`'s edges in forward order.
        let mut seen_node = vec![0u8; v]; let mut node_order: Vec<usize> = Vec::new();
        let mut touch_node = |u: usize| { if seen_node[u] == 0 { seen_node[u] = 1; node_order.push(u); } };
        for &n in o.initial { touch_node(n); }
        let mut seen_graph = vec![0u8; v]; let mut graph_order: Vec<usize> = Vec::new();
        let mut touch_graph = |u: usize| { if seen_graph[u] == 0 { seen_graph[u] = 1; graph_order.push(u); } };
        let mut ei = 0usize;
        for &to in &wd.topo_order {
            if elig[to] != 0 { touch_node(to); }
            while ei < wd.edges.len() && wd.edges[ei].1 == to {
                let src = wd.edges[ei].0; ei += 1;
                if elig[src] != 0 && elig[to] != 0 { touch_node(src); touch_node(to); touch_graph(src); }
            }
        }
        while ei < wd.edges.len() {
            let (src, to) = wd.edges[ei]; ei += 1;
            if elig[src] != 0 && elig[to] != 0 { touch_node(src); touch_node(to); touch_graph(src); }
        }
        for &(u, (t, _)) in &legs_out { touch_node(u); touch_node(t); touch_graph(u); }
        drop(touch_node);
        for (gi, &(_, b)) in globals.iter().enumerate() {
            let mut added = false;
            let mut ni = 0usize;
            while ni < node_order.len() {
                let u = node_order[ni]; ni += 1;
                if elig[u] != 0 && allowed(u, gi) {
                    touch_graph(u);
                    if !added { added = true; if seen_node[b] == 0 { seen_node[b] = 1; node_order.push(b); } }
                }
            }
        }
        if !returns.is_empty() { for &u in &node_order { if elig[u] != 0 { touch_graph(u); } } }
        let mut rev: Vec<Vec<(usize, u32)>> = vec![Vec::new(); v];
        for &u in &graph_order {
            if elig[u] != 0 { for i in wd.out_off[u]..wd.out_off[u + 1] { let t = wd.out_to[i]; if elig[t] != 0 { rev[t].push((u, 0)); } } }
            for &(t, r) in &lo[lo_off[u]..lo_off[u + 1]] { rev[t].push((u, cost(r))); }
            for (gi, &(r, t)) in globals.iter().enumerate() { if allowed(u, gi) { rev[t].push((u, cost(r))); } }
            if in_nodes(u) && elig[u] != 0 { for &to in &returns { rev[to].push((u, 0)); } }
        }
        let mut return_seeds = seeds.clone();
        if !o.require_return { if let Some(a) = avail {
            for r in 0..rn {
                if a[r] == 0 || self.r_flags[r] & RT_GLOBAL == 0 { continue; }
                let to = self.r_to[off + r];
                if to < 0 { continue; }
                let to = to as usize; let b = wd.base[to];
                if b >= 0 && o.owned[b as usize] != 0 { continue; }
                let mut owned2 = o.owned.to_vec(); if b >= 0 { owned2[b as usize] = 1; }
                let anchor = self.paths(ar, w, &PathOpts { owned: &owned2, require_return: true, ..*o });
                let back_to: Vec<u32> = anchor.back.as_ref().map_or_else(Vec::new, |x| x[to].clone());
                for c in back_to { let s = ar.add(cost(r), c); for n in 0..v { if in_nodes(n) { return_seeds.push((n, s)); } } }
            }
        } }
        let back = pareto(ar, v, &return_seeds, budget, |x, out| {
            out.extend_from_slice(&rev[x]);
        });
        let mut reached: Vec<Vec<u32>> = vec![Vec::new(); v];
        for n in 0..v {
            if outward[n].is_empty() { continue; }
            reached[n] = outward[n].iter().copied().filter(|&oc| back[n].iter().any(|&bc| ar.affordable2(oc, bc, budget))).collect();
        }
        PathsOut { reached, back: Some(back) }
    }

    /// expandTransportReachability (+ automatic no-op proof).
    fn expand(&self, k: &mut Kern, w: usize, m: usize, initial: &[usize], owned: &[u8]) -> Vec<u8> {
        let (automatic, f2p) = (k.ctx.automatic, k.ctx.f2p); let stones = &self.world_stones[w];
        let base = PathOpts { owned, initial, rows: None, budget: &[], physical_upper: false, proof_lower: false, require_return: false, automatic, f2p, stones, zero_cost: false };
        if automatic {
            let empty = self.budget_of(None);
            let lower = keys(&self.paths(&mut k.ar, w, &PathOpts { budget: &empty, proof_lower: true, ..base }).reached);
            let up_rows = self.rows(k, w, m, 2);
            let upper = keys(&self.paths(&mut k.ar, w, &PathOpts { rows: Some(&up_rows), budget: &empty, physical_upper: true, zero_cost: true, ..base }).reached);
            if lower == upper { return lower; }
        }
        let budget = self.budget_of(Some(k.ctx.facts(m, w)));
        let rows = self.rows(k, w, m, 0);
        keys(&self.paths(&mut k.ar, w, &PathOpts { rows: Some(&rows), budget: &budget, ..base }).reached)
    }

    /// evaluatePartnerConnections body: retained (w = 2) or component (w = 3). Returns (connected, reachable).
    fn connection_body(&self, ar: &mut Arena, automatic: bool, f2p: bool, w: usize, o: &ConnOpts) -> (Vec<u8>, Vec<u8>) {
        let wd = &self.worlds[w]; let v = wd.v; let rn = self.r; let off = w * rn; let avail = o.typed;
        let cost = |r: usize| -> u32 { if o.zero_cost { 0 } else { self.rid[r] } };
        let (mut nodes, mut personal) = (vec![0u8; v], vec![0u8; v]);
        for (i, owner) in o.owners.iter().enumerate() { for n in 0..v { if owner[n] != 0 { nodes[n] = 1; if i == 0 { personal[n] = 1; } } } }
        let mut out_list: Vec<(usize, (usize, i32))> = Vec::new(); let mut in_list: Vec<(usize, (usize, i32))> = Vec::new();
        {
            let mut edge = |x: usize, y: usize, r: i32| { if nodes[x] == 0 || nodes[y] == 0 { return; } out_list.push((x, (y, r))); in_list.push((y, (x, r))); };
            for &(x, y) in &self.conn_edges[if w == 2 { 0 } else { 1 }] { edge(x, y, -1); }
            for &(x, y) in o.walking { edge(x, y, -1); }
            if let Some(a) = avail {
                for r in 0..rn {
                    if a[r] == 0 || self.r_flags[r] & RT_GLOBAL != 0 { continue; }
                    let (x, y) = (self.r_from[off + r], self.r_to[off + r]);
                    if x >= 0 && y >= 0 { edge(x as usize, y as usize, r as i32); if self.r_flags[r] & RT_BIDI != 0 { edge(y as usize, x as usize, r as i32); } }
                }
            }
        }
        // Teleports keep catalogue order among the typed rows (globals interleave with legs in the JS loop, but only legs feed edge()).
        let mut teleports: Vec<(usize, usize)> = Vec::new();
        if let Some(a) = avail { for r in 0..rn { if a[r] != 0 && self.r_flags[r] & RT_GLOBAL != 0 { let b = self.r_to[off + r]; if b >= 0 && nodes[b as usize] != 0 { teleports.push((b as usize, r)); } } } }
        let (oa_off, oa) = group(v, &out_list); let (ia_off, ia) = group(v, &in_list);
        let any_personal = personal.iter().any(|&x| x != 0);
        let mut out = vec![0u8; v]; let mut queue: Vec<usize> = Vec::new();
        for n in 0..v { if personal[n] != 0 && out[n] == 0 { out[n] = 1; queue.push(n); } }
        if any_personal { for &(t, _) in &teleports { if out[t] == 0 { out[t] = 1; queue.push(t); } } }
        let mut q = 0;
        while q < queue.len() { let u = queue[q]; q += 1; for &(t, _) in &oa[oa_off[u]..oa_off[u + 1]] { if out[t] == 0 { out[t] = 1; queue.push(t); } } }
        let budget = &o.budget[..];
        let node_list: Vec<usize> = (0..v).filter(|&n| nodes[n] != 0).collect();
        let mut journey_roots: Vec<usize> = Vec::new();
        if let Some(seeds) = o.seeds.as_ref() { let mut s = vec![0u8; v]; for &n in seeds { if at(&personal, n) && s[n as usize] == 0 { s[n as usize] = 1; journey_roots.push(n as usize); } } }
        else { journey_roots = (0..v).filter(|&n| personal[n] != 0).collect(); }
        let journeys = (avail.is_some() && rn > 0) || automatic;
        let mut home_returns: Option<Vec<Vec<u32>>> = None;
        if o.bound == Bound::None && automatic { if let Some(a) = avail {
            let outside = (0..rn).any(|r| a[r] != 0 && self.r_flags[r] & RT_GLOBAL != 0 && self.r_to[off + r] >= 0 && nodes[self.r_to[off + r] as usize] == 0);
            if outside {
                let stones: Vec<PStone> = o.stones.iter().map(|s| PStone { idx: s.idx, land: s.paths.clone() }).collect();
                home_returns = self.paths(ar, w, &PathOpts { owned: &o.claimed, initial: &journey_roots, rows: avail, budget, physical_upper: false, proof_lower: false,
                    require_return: false, automatic: true, f2p, stones: &stones, zero_cost: o.zero_cost }).back;
            }
        } }
        let seeds0: Vec<(usize, u32)> = journey_roots.iter().map(|&n| (n, 0)).collect();
        let outward = if journeys { Some(pareto(ar, v, &seeds0, budget, |u, emit| {
            for &(t, r) in &oa[oa_off[u]..oa_off[u + 1]] { emit.push((t, if r >= 0 { cost(r as usize) } else { 0 })); }
            if any_personal && nodes[u] != 0 { for &(t, r) in &teleports { emit.push((t, cost(r))); } }
        })) } else { None };
        if let Some(ow) = outward.as_ref() { for n in 0..v { if out[n] != 0 && ow[n].is_empty() { out[n] = 0; } } }
        let mut back = vec![0u8; v]; let mut rq: Vec<usize> = Vec::new();
        for n in 0..v { if personal[n] != 0 && back[n] == 0 { back[n] = 1; rq.push(n); } }
        let mut q = 0;
        while q < rq.len() { let x = rq[q]; q += 1; for &(u, _) in &ia[ia_off[x]..ia_off[x + 1]] { if back[u] == 0 { back[u] = 1; rq.push(u); } } }
        if let Some(h) = home_returns.as_ref() { for n in 0..v { if out[n] != 0 && !h[n].is_empty() && back[n] == 0 { back[n] = 1; } } }
        let mut activated: Vec<usize> = Vec::new();
        for s in &o.stones {
            if f2p && !self.stones[s.idx].f2p { continue; }
            let Some([c0, c1]) = s.conn else { continue };
            let to = if at(&nodes, c0) { c0 } else if c1 >= 0 && at(&nodes, c1) { c1 } else { -1 };
            if to >= 0 && out[to as usize] != 0 && (!automatic || self.lodestone_usable(s.idx, to as usize, avail, off, o.bound == Bound::Lower)) { activated.push(to as usize); }
        }
        let mut return_leg = activated.iter().copied().find(|&t| back[t] != 0);
        if return_leg.is_none() { return_leg = teleports.iter().map(|&(t, _)| t).find(|&t| back[t] != 0); }
        if return_leg.is_some() { for n in 0..v { if out[n] != 0 { back[n] = 1; } } }
        let mut stone_to = vec![0u8; v]; for &t in &activated { stone_to[t] = 1; }
        let tele_list: Vec<(usize, usize)> = if any_personal { teleports.clone() } else { Vec::new() };
        let (tt_off, tt) = group(v, &tele_list);
        let mut return_seeds = seeds0.clone();
        if let Some(h) = home_returns.as_ref() { for n in 0..v { if !h[n].is_empty() && nodes[n] != 0 { for &c in &h[n] { return_seeds.push((n, c)); } } } }
        let return_paths = if journeys { Some(pareto(ar, v, &return_seeds, budget, |x, emit| {
            for &(u, r) in &ia[ia_off[x]..ia_off[x + 1]] { emit.push((u, if r >= 0 { cost(r as usize) } else { 0 })); }
            for &r in &tt[tt_off[x]..tt_off[x + 1]] { for &u in &node_list { emit.push((u, cost(r))); } }
            if stone_to[x] != 0 { for &u in &node_list { emit.push((u, 0)); } }
        })) } else { None };
        let mut connected = vec![0u8; v];
        for n in 0..v {
            if out[n] == 0 || back[n] == 0 { continue; }
            let ok = match (outward.as_ref(), return_paths.as_ref()) {
                (Some(ow), Some(rp)) => ow[n].iter().any(|&oc| rp[n].iter().any(|&bc| ar.affordable2(oc, bc, budget))),
                _ => true,
            };
            if ok { connected[n] = 1; }
        }
        (connected, out)
    }
    fn focused_reach(&self, k: &mut Kern, w: usize, seeds: &[usize], claimed: &[u8], typed: &[u8], bound: Bound) -> Vec<u8> {
        if bound == Bound::None { return self.expand(k, w, 0, seeds, claimed); }
        let empty = self.budget_of(None);
        keys(&self.paths(&mut k.ar, w, &PathOpts { owned: claimed, initial: seeds, rows: Some(typed), budget: &empty, physical_upper: bound == Bound::Upper,
            proof_lower: bound == Bound::Lower, zero_cost: bound == Bound::Upper, require_return: false, automatic: k.ctx.automatic, f2p: k.ctx.f2p, stones: &self.world_stones[w] }).reached)
    }
    fn wrap0(&self, k: &mut Kern, o: &C0, typed: Option<&[u8]>, bound: Bound) -> (Vec<u8>, Vec<u8>) {
        let (v0, v3) = (self.worlds[0].v, self.worlds[3].v); let flags0 = &self.worlds[0].flags; let base0 = &self.worlds[0].base;
        let mut admitted = vec![0u8; v0];
        if let Some(t) = typed { for r in 0..self.r { if t[r] != 0 { for n in [self.r_from[r], self.r_to[r]] { if n >= 0 { admitted[n as usize] = 1; } } } } }
        let m_n = k.ctx.members.len();
        let mut canonical: Vec<Vec<u8>> = (0..m_n).map(|m| {
            let c = &o.comps[m];
            (0..v0).map(|n| (c[n] != 0 && at(&self.univ3, self.w0to3[n]) && (flags0[n] & NF_BLOCKED_REGION == 0 || admitted[n] != 0)) as u8).collect()
        }).collect();
        let claimed = self.claimed_all(&k.ctx);
        if let Some(t) = typed {
            let reach = self.focused_reach(k, 0, &o.seeds, &claimed, t, bound);
            for m in 1..m_n { let owned = &k.ctx.members[m].owned; for n in 0..v0 { if reach[n] != 0 && base0[n] >= 0 && owned[base0[n] as usize] != 0 { canonical[m][n] = 1; } } }
        }
        let mut all = vec![0u8; v0];
        for s in &canonical { for n in 0..v0 { if s[n] != 0 { all[n] = 1; } } }
        let mut stones = Vec::new();
        for (idx, s) in self.stones.iter().enumerate() {
            if let Some(cand) = s.land3.as_ref().and_then(|l| l.iter().find(|c| at(&all, c.w0))) { stones.push(CStone { idx, conn: Some(cand.conn), paths: Some(vec![cand.paths]) }); }
        }
        let owners: Vec<Vec<u8>> = (0..m_n).map(|m| {
            let owned = &k.ctx.members[m].owned; let mut s = vec![0u8; v3];
            for n in 0..v0 { if canonical[m][n] != 0 && base0[n] >= 0 && owned[base0[n] as usize] != 0 { s[self.w0to3[n] as usize] = 1; } }
            s
        }).collect();
        let mut seeds: Vec<i32> = o.seeds.iter().map(|&n| self.w0to3[n]).collect();
        let w3 = &self.worlds[3];
        for b in 0..self.nb { if k.ctx.members[0].owned[b] != 0 { let n = w3.base_node[b]; if n >= 0 && w3.flags[n as usize] & NF_ZERO_BASE != 0 { seeds.push(n); } } }
        let budget = if bound != Bound::None || typed.is_none() { self.budget_of(None) } else { self.budget_of(Some(k.ctx.facts(0, 0))) };
        let (automatic, f2p) = (k.ctx.automatic, k.ctx.f2p);
        self.connection_body(&mut k.ar, automatic, f2p, 3, &ConnOpts { owners, typed, walking: &o.walking, stones, seeds: Some(seeds), claimed, budget, bound, zero_cost: bound == Bound::Upper })
    }
    fn connections0(&self, k: &mut Kern, o: &C0) -> Vec<u8> {
        if k.ctx.automatic {
            let lower = self.wrap0(k, o, None, Bound::Lower);
            let rows = self.rows(k, 0, 0, 2);
            let upper = self.wrap0(k, o, Some(&rows), Bound::Upper);
            if lower == upper { return lower.0; }
        }
        let rows = self.rows(k, 0, 0, 0);
        self.wrap0(k, o, Some(&rows), Bound::None).0
    }
    fn wrap2(&self, k: &mut Kern, o: &C2, typed: Option<&[u8]>, bound: Bound) -> (Vec<u8>, Vec<u8>) {
        let w2 = &self.worlds[2]; let v = w2.v; let claimed = self.claimed_all(&k.ctx);
        let mut seed_mask = o.secs[0].clone();
        for b in 0..self.nb { if k.ctx.members[0].owned[b] != 0 { let n = w2.base_node[b]; if n >= 0 && w2.flags[n as usize] & NF_ZERO_BASE != 0 { seed_mask[n as usize] = 1; } } }
        let seeds: Vec<usize> = (0..v).filter(|&n| seed_mask[n] != 0).collect();
        let reach = typed.map(|t| self.focused_reach(k, 2, &seeds, &claimed, t, bound));
        let owners: Vec<Vec<u8>> = k.ctx.members.iter().enumerate().map(|(m, member)| {
            let mut s = vec![0u8; v]; let secs = &o.secs[m];
            for b in 0..self.nb { if member.owned[b] != 0 { for &n in &self.owner_nodes[b] {
                if w2.dashed[n] == 0 || secs[n] != 0 || (m > 0 && reach.as_ref().map_or(false, |r| r[n] != 0)) { s[n] = 1; }
            } } }
            s
        }).collect();
        let stones = self.stones.iter().enumerate().map(|(idx, s)| CStone { idx, conn: if s.land[2].is_some() { Some(s.conn_land) } else { None }, paths: s.land[2].clone() }).collect();
        let budget = if bound != Bound::None || typed.is_none() { self.budget_of(None) } else { self.budget_of(Some(k.ctx.facts(0, 2))) };
        let (automatic, f2p) = (k.ctx.automatic, k.ctx.f2p);
        self.connection_body(&mut k.ar, automatic, f2p, 2, &ConnOpts { owners, typed, walking: &o.walking, stones, seeds: None, claimed, budget, bound, zero_cost: bound == Bound::Upper })
    }
    fn connections2(&self, k: &mut Kern, o: &C2) -> Vec<u8> {
        if k.ctx.automatic {
            let claimed = self.claimed_all(&k.ctx); let f2p = k.ctx.f2p;
            let ambiguous = self.stones.iter().any(|s| (!f2p || s.f2p) && s.base >= 0 && claimed[s.base as usize] != 0 && s.ambiguous2);
            if !ambiguous {
                let lower = self.wrap2(k, o, None, Bound::Lower);
                let rows = self.rows(k, 2, 0, 2);
                let upper = self.wrap2(k, o, Some(&rows), Bound::Upper);
                if lower == upper { return lower.0; }
            }
        }
        let rows = self.rows(k, 2, 0, 0);
        self.wrap2(k, o, Some(&rows), Bound::None).0
    }
}
struct C0 { comps: Vec<Vec<u8>>, seeds: Vec<usize>, walking: Vec<(usize, usize)> }
struct C2 { secs: Vec<Vec<u8>>, walking: Vec<(usize, usize)> }

// ---- session (quiescence loop) --------------------------------------------------------
/// The solver's gate state as seen by the transport loop.
pub trait Gates { fn on(&self, g: usize) -> bool; fn fire(&mut self, g: usize); }

pub struct Session { tk: Rc<Tk>, k: Kern, cache: HashMap<Vec<i32>, Rc<Vec<u8>>>, shared_access: bool }
impl Session {
    pub fn new(tk: Rc<Tk>, tin: Tin) -> Session {
        let ar = Arena::new(&tk);
        Session { k: Kern { ctx: tin.ctx, memo: HashMap::new(), ar }, cache: HashMap::new(), shared_access: tin.shared_access, tk }
    }
    fn nodes_of(pairs: &[i32], g: &dyn Gates, keep: impl Fn(usize) -> bool) -> Vec<usize> {
        let mut out = Vec::new();
        for k in (0..pairs.len()).step_by(2) { if g.on(pairs[k + 1] as usize) && keep(pairs[k] as usize) { out.push(pairs[k] as usize); } }
        out
    }
    fn cached(&mut self, key: Vec<i32>, f: impl FnOnce(&Tk, &mut Kern) -> Vec<u8>) -> Rc<Vec<u8>> {
        if let Some(v) = self.cache.get(&key) { return v.clone(); }
        self.k.ar.reset();
        let v = Rc::new(f(&self.tk, &mut self.k));
        self.cache.insert(key, v.clone()); v
    }
    /// One step: seed K gates, typed own / retained expansions, partner connections.
    pub fn step(&mut self, g: &mut dyn Gates, untyped: &mut u32) -> bool {
        let tk = self.tk.clone(); let t = &*tk; let m_n = self.k.ctx.members.len();
        let mut any = false;
        for m in 0..m_n { for e in &t.slots[m].seed_k {
            if !g.on(e.n) || g.on(e.k) { continue; }
            if !e.typed.iter().any(|&x| g.on(x)) { g.fire(e.k); any = true; }
        } }
        if any { return true; }
        let (v0, v1) = (t.worlds[0].v, t.worlds[1].v);
        for m in 0..m_n {
            let s = &t.slots[m]; let owned = self.k.ctx.members[m].owned.clone();
            let walked = Self::nodes_of(&s.own_w, g, |_| true);
            let mut key = vec![0, m as i32]; key.extend(walked.iter().map(|&n| n as i32));
            let own = self.cached(key, |t, k| t.expand(k, 0, m, &walked, &owned));
            let mut mask = vec![0u8; v0]; for &n in &walked { mask[n] = 1; }
            for k in (0..s.own_t.len()).step_by(2) { let (n, gate) = (s.own_t[k] as usize, s.own_t[k + 1] as usize); if own[n] != 0 && mask[n] == 0 && !g.on(gate) { g.fire(gate); any = true; } }
            for n in 0..v0 { if own[n] != 0 && mask[n] == 0 && t.t_gate[m][n] == 0 { *untyped += 1; } }
            let mut mask = vec![0u8; v1];
            for k in (0..s.ret_t.len()).step_by(2) { if g.on(s.ret_t[k + 1] as usize) { mask[s.ret_t[k] as usize] = 1; } }
            let roots = Self::nodes_of(&s.ret_a, g, |n| mask[n] == 0);
            let mut key = vec![1, m as i32]; key.extend(roots.iter().map(|&n| n as i32));
            let ret = self.cached(key, |t, k| t.expand(k, 1, m, &roots, &owned));
            let mut mask = vec![0u8; v1]; for &n in &roots { mask[n] = 1; }
            for k in (0..s.ret_t.len()).step_by(2) { let (n, gate) = (s.ret_t[k] as usize, s.ret_t[k + 1] as usize); if ret[n] != 0 && mask[n] == 0 && !g.on(gate) { g.fire(gate); any = true; } }
        }
        if any { return true; }
        if !self.shared_access { return false; }
        let v2 = t.worlds[2].v;
        let mut comps = Vec::with_capacity(m_n); let mut secs = Vec::with_capacity(m_n);
        let (mut key0, mut key2) = (vec![2], vec![3]);
        for m in 0..m_n {
            let mut c = vec![0u8; v0]; key0.push(-1); for n in Self::nodes_of(&t.slots[m].own_r, g, |_| true) { c[n] = 1; }
            for n in 0..v0 { if c[n] != 0 { key0.push(n as i32); } } comps.push(c);
            let mut r = vec![0u8; v2]; key2.push(-1); for n in Self::nodes_of(&t.slots[m].ret_sec, g, |_| true) { r[n] = 1; }
            for n in 0..v2 { if r[n] != 0 { key2.push(n as i32); } } secs.push(r);
        }
        let seeds = Self::nodes_of(&t.off_w, g, |_| true);
        key0.push(-2); key0.extend(seeds.iter().map(|&n| n as i32));
        let mut walk3 = Vec::new(); for route in &t.walk3 { if g.on(route.gate) { walk3.extend_from_slice(&route.pairs); } }
        let mut walk2 = Vec::new(); for route in &t.walk2 { if g.on(route.gate) { walk2.extend_from_slice(&route.pairs); } }
        key0.push(-3); for &(x, y) in &walk3 { key0.push(x as i32); key0.push(y as i32); }
        key2.push(-3); for &(x, y) in &walk2 { key2.push(x as i32); key2.push(y as i32); }
        let c0in = C0 { comps, seeds, walking: walk3 };
        let c0 = self.cached(key0, |t, k| t.connections0(k, &c0in));
        let c2in = C2 { secs, walking: walk2 };
        let c2 = self.cached(key2, |t, k| t.connections2(k, &c2in));
        for (conn, w, kc, kb) in [(&c0, 3usize, &t.kc[1], &t.kb[1]), (&c2, 2usize, &t.kc[0], &t.kb[0])] {
            let mut base_hit = vec![0u8; t.nb];
            for n in 0..conn.len() { if conn[n] != 0 && t.worlds[w].base[n] >= 0 { base_hit[t.worlds[w].base[n] as usize] = 1; } }
            for k in (0..kc.len()).step_by(2) { let gate = kc[k + 1] as usize; if conn[kc[k] as usize] != 0 && !g.on(gate) { g.fire(gate); any = true; } }
            for k in (0..kb.len()).step_by(2) { let gate = kb[k + 1] as usize; if base_hit[kb[k] as usize] != 0 && !g.on(gate) { g.fire(gate); any = true; } }
        }
        any
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn synthetic_tk(v: usize, nb: usize, topo_order: Vec<usize>, edges: Vec<(usize, usize)>,
        r_flags: Vec<u32>, r_from_w0: Vec<i32>, r_to_w0: Vec<i32>, rcost: Vec<Option<Vec<f64>>>) -> Tk {
        let r = r_flags.len();
        let d = rcost.iter().flatten().next().map_or(0, |c| c.len());
        let mut rid = vec![0u32; r]; let mut next = 1u32;
        for k in 0..r { if rcost[k].is_some() { rid[k] = next; next += 1; } }
        let (out_off, out_to) = group(v, &edges);
        let base: Vec<i32> = (0..v).map(|n| n as i32).collect();
        let flags = vec![NF_FREE_P | NF_TOPO_TARGET; v];
        let dashed = vec![1u8; v];
        let base_node = vec![-1i32; nb];
        let empty_world = || World { v: 0, flags: vec![], base: vec![], dashed: vec![], topo_order: vec![], edges: vec![], out_off: vec![0], out_to: vec![], base_node: vec![] };
        let worlds = vec![World { v, flags, base, dashed, topo_order, edges, out_off, out_to, base_node }, empty_world(), empty_world(), empty_world()];
        let mut r_from = vec![-1i32; 4 * r]; let mut r_to = vec![-1i32; 4 * r];
        r_from[..r].copy_from_slice(&r_from_w0); r_to[..r].copy_from_slice(&r_to_w0);
        Tk {
            m_slots: 1, nb, r, a: 0, d, dim_atom: vec![0; d], dim_uses: vec![0; d], r_flags,
            req: (0..r).map(|_| vec![]).collect(), rcost, rid, grants: (0..r).map(|_| vec![]).collect(),
            r_from, r_to, r_end: vec![0; 4 * r], r_roll: vec![-1; 4 * r], worlds, stones: vec![],
            conn_edges: [vec![], vec![]], univ3: vec![], owner_nodes: vec![vec![]; nb], surface_seeds: vec![vec![]; nb],
            surface_off: vec![0], surface_to: vec![], w0to3: vec![], base_safe: vec![0; nb], slots: vec![], t_gate: vec![],
            off_w: vec![], kc: [vec![], vec![]], kb: [vec![], vec![]], walk3: vec![], walk2: vec![],
            reach_loc: [vec![], vec![], vec![]], any_section: vec![], level_atoms: vec![], item_atoms: vec![],
            coins_atom: -1, coins_item: -1, coins_non_shop: -1, cond: [-1; 4], renew: vec![],
            world_stones: [vec![], vec![], vec![]], any_needs_return: false,
        }
    }

    #[test]
    fn pareto_cap_65_keeps_affordable_return_in_reference_order() {
        // Nodes: 0=150-0, 1=200-0, 2=100-0, 3=250-0, 4=300-0
        // Topology incoming: 150<-200, 100<-250, 200<-300 => edges (1,0), (3,2), (4,1)
        let mut r_flags = vec![0u32, 0u32];
        let mut r_from = vec![2, 1];
        let mut r_to = vec![4, 2];
        let mut rcost = vec![Some(vec![70.0, 0.0]), Some(vec![1.0, 65.0])];
        for i in 0..64 {
            r_flags.push(0u32); r_from.push(4); r_to.push(3);
            rcost.push(Some(vec![61.0 + i as f64, 64.0 - i as f64]));
        }
        let tk = synthetic_tk(5, 5, vec![0, 2, 1, 3, 4], vec![(1, 0), (3, 2), (4, 1)], r_flags, r_from, r_to, rcost);
        let mut ar = Arena::new(&tk);
        let owned = vec![1u8; 5]; let rows = vec![1u8; tk.r]; let budget = [130.0, 130.0];
        let out = tk.paths(&mut ar, 0, &PathOpts {
            owned: &owned, initial: &[2], rows: Some(&rows), budget: &budget, require_return: true,
            automatic: false, physical_upper: false, proof_lower: false, zero_cost: false, f2p: true, stones: &[],
        });
        assert!(!out.reached[4].is_empty(), "Rust Tk::paths should retain the affordable return under 64-label Pareto cap");
    }

    #[test]
    fn global_route_reverse_order_respects_node_insertion_order() {
        // Nodes: 0 (low index), 1 (high index, enters `nodes` before 0 via topo_order [1, 0, 2]),
        // 2 (initial seed), 3 (NOT a topo target — admitted into `nodes` only by G2 AFTER G1!).
        //   G1: *->2 (free, runs before 3 is in `nodes`, so 3 has NO direct G1 edge to 2)
        //   G2: *->3 (outward, 70 coins; admits 3 to `nodes`)
        //   G3: *->1 (cheap return, 1 coin + 65 tokens)
        //   G4..G67: 64 expensive returns *->0 (61+i coins, 64-i tokens)
        // Under reference `nodes` insertion order [2, 1, 0], reverse[2] pops 1 before 0,
        // so 3 receives (1, 65) first and retains the affordable round trip (71 <= 130).
        // Under numeric 0..V-1 order [0, 1, 2], 0 pops first, fills all 64 slots on 3, and drops (1, 65).
        let mut r_flags = vec![RT_GLOBAL, RT_GLOBAL, RT_GLOBAL];
        let mut r_from = vec![-2, -2, -2];
        let mut r_to = vec![2, 3, 1];
        let mut rcost = vec![None, Some(vec![70.0, 0.0]), Some(vec![1.0, 65.0])];
        for i in 0..64 {
            r_flags.push(RT_GLOBAL); r_from.push(-2); r_to.push(0);
            rcost.push(Some(vec![61.0 + i as f64, 64.0 - i as f64]));
        }
        let mut tk = synthetic_tk(4, 4, vec![1, 0, 2], vec![], r_flags, r_from, r_to, rcost);
        tk.worlds[0].flags[3] = NF_FREE_P; // node 3 is NOT a topo target -> outside N0 until G2
        let mut ar = Arena::new(&tk);
        let owned = vec![1u8; 4]; let rows = vec![1u8; tk.r]; let budget = [130.0, 130.0];
        let out = tk.paths(&mut ar, 0, &PathOpts {
            owned: &owned, initial: &[2], rows: Some(&rows), budget: &budget, require_return: true,
            automatic: false, physical_upper: false, proof_lower: false, zero_cost: false, f2p: true, stones: &[],
        });
        assert!(!out.reached[3].is_empty(), "Rust Tk::paths should preserve reference node insertion order for global reverse edges");
        // Verify node 3 actually hit the 64-label Pareto cap in `back` (not bypassed by a direct 0-cost edge).
        assert_eq!(out.back.as_ref().unwrap()[3].len(), CAP, "node 3 should saturate the 64-label Pareto cap");
    }

    #[test]
    fn payload_rejects_checked_add_overflow() {
        let tk = synthetic_tk(1, 1, vec![0], vec![], vec![], vec![], vec![], vec![]);
        let bytes = [0u8; 32];
        assert!(matches!(payload(&tk, &bytes, usize::MAX - 2, 0), Err(Error::Payload)));
    }
}
