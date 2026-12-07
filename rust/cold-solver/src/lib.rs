//! Processing-closure solver over the flat pack compiled by
//! app/tasks/cold-solver/pack-compiler.mjs (ABI: pack-format.mjs). It mirrors
//! app/tasks/engine.mjs computeEligibility's discovery rounds over the pack's
//! monotone gate graph and reports, per task, readiness, validity,
//! availability, admitted recipes and Multi Step admissions.
//! No external crates. Builds natively (rlib, for cargo test) and for
//! wasm32-unknown-unknown (cdylib with the extern "C" exports at the bottom).
//! Malformed packs and blobs are rejected with error codes; nothing panics on
//! input (the release profile aborts on panic).

mod transport;
use std::rc::Rc;
use transport::{Session, Tk};

// ---- pack ABI (pack-format.mjs SECTIONS / DIMS order) -------------------
const MAGIC: u32 = 0x4b50_5343;
const VERSION: u32 = 4;
const SECTION_COUNT: usize = 69;
mod sec {
    pub const DIMS: usize = 0; pub const G_NEED8: usize = 1; pub const EFF_PAIRS: usize = 2; pub const PAR_COUNT8: usize = 3; pub const PAR_VARINT: usize = 4;
    pub const LIT_GATE: usize = 5; pub const LIT_KIND: usize = 6; pub const LIT_ARG: usize = 7;
    pub const THR_OFF: usize = 8; pub const THR_VAL: usize = 9; pub const THR_GATE: usize = 10;
    pub const TASK_READY: usize = 11; pub const TASK_VALID: usize = 12; pub const TASK_FLAGS: usize = 13; pub const TASK_CAT: usize = 14; pub const TASK_LEVEL: usize = 15;
    pub const TASK_QP: usize = 16; pub const TASK_KUDOS: usize = 17; pub const TASK_CS: usize = 18;
    pub const XP_OFF: usize = 19; pub const XP_SKILL: usize = 20; pub const XP_AMT: usize = 21;
    pub const TASK_SET: usize = 22; pub const TASK_SET_PRIO: usize = 23; pub const TASK_PRIM_SEL: usize = 24;
    pub const CAP_F2P: usize = 25; pub const CAP_MEM: usize = 26; pub const INIT_F2P: usize = 27; pub const INIT_MEM: usize = 28; pub const TRAINED_GATE: usize = 29; pub const EXP_TABLE: usize = 30;
    pub const ITEM_EDGE_OFF: usize = 32; pub const ITEM_EDGE: usize = 33;
    pub const EDGE_TASK: usize = 34; pub const EDGE_PUB: usize = 35; pub const EDGE_FLAGS: usize = 36;
    pub const ROW_TASK: usize = 37; pub const ROW_FLAGS: usize = 38; pub const ROW_PRIO: usize = 39;
    pub const ROW_TOK_OFF: usize = 40; pub const TOK_COUNT: usize = 41; pub const TOK_NAME_OFF: usize = 42; pub const TOK_ITEM: usize = 43; pub const TOK_TOOL: usize = 44; pub const TOK_ORD: usize = 45;
    pub const ROW_OUT_OFF: usize = 46; pub const ROW_OUT: usize = 47; pub const ROW_DEP_OFF: usize = 48; pub const ROW_DEP: usize = 49;
    pub const PROD_IN_OFF: usize = 50; pub const PROD_IN: usize = 51; pub const ITEM_TOOL: usize = 58;
    pub const ITEM_BASE: usize = 59; pub const TASK_OBL: usize = 60; pub const ROW_BOOST_OFF: usize = 61; pub const ROW_BOOST: usize = 62;
    pub const EDGE_MULTI_PUB: usize = 63; pub const BIG_NEED: usize = 64; pub const BIG_COUNT: usize = 65;
    pub const TK_I: usize = 66; pub const TK_F: usize = 67; pub const TASK_AVAIL: usize = 68;
}
mod dim {
    pub const TASKS: usize = 0; pub const ITEMS: usize = 1; pub const GATES: usize = 2; pub const SKILLS: usize = 3; pub const ROWS: usize = 10;
    pub const VARS: usize = 13; pub const CATEGORIES: usize = 14; pub const SKILL_COMBAT: usize = 20; pub const CAT_MAGIC: usize = 24;
}
const LK_ADMITTED: i32 = 17; const LK_MULTI_ADMITTED: i32 = 20;
// Personal progress literals (state-bind.mjs createPersonalBinder): COMPLETED/PERSONAL arg = task, RECORDED arg = recorded name.
const LK_COMPLETED: i32 = 25; const LK_PERSONAL: i32 = 26; const LK_RECORDED: i32 = 27;
/// Highest bound initial passive level the blob may carry (Combat included).
const MAX_PASSIVE: i32 = 1000;
/// Gate effects (bits 24..31 kind, bits 0..23 arg): 1 task XP/points, 2 skill
/// trained, 3 release the blob's skill lock (engine releaseSlayerLock).
const FX_TASK: u32 = 1; const FX_TRAINED: u32 = 2; const FX_RELEASE: u32 = 3;
/// Highest skill-lock level the blob may carry (validateSlayerLock).
const MAX_LOCK: i32 = 120;
const TF_RECIPE: u32 = 1; const TF_EXTRA_SET: u32 = 2; const TF_PROC_ROW: u32 = 4;
const RF_RECIPE: i32 = 1; const RF_SOURCE: i32 = 2; const RF_NOXP: i32 = 4; const RF_DASH: i32 = 8; const RF_NEVERSHOW: i32 = 16;
const RF_MILESTONE: i32 = 32; const RF_NOTPROC: i32 = 64; const RF_PRIMARY: i32 = 128; const RF_PROCSKILL: i32 = 256;
const EF_REWARD: i32 = 1; const EF_EXPNS: i32 = 2; const EF_FARM_NOTOKEN: i32 = 4; const EF_PROCSKILL: i32 = 8; const EF_NONSKILL: i32 = 16;
pub const ST_READY: u8 = 1; pub const ST_VALID: u8 = 2; pub const ST_AVAILABLE: u8 = 4; pub const ST_ADMITTED: u8 = 8; pub const ST_MULTI: u8 = 16;
/// Own-origin obligation (computeObligation): the task's taskObl gate fired.
pub const ST_OBL: u8 = 32;
/// Blob header: f2p, highest, multi, farming, fire count, literal count, item
/// count, transport payload offset, passive count, then the skill lock: level
/// (0 = none), skill, and the passive level a release raises to (before the cap).
pub const HEADER_INTS: usize = 12;

/// Load/solve failures are codes, never panics.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Error {
    Header = -1, SectionCount = -2, SectionType = -3, SectionBounds = -4, Dims = -5, Length = -6, Csr = -7, Index = -8,
    BlobHeader = -9, BlobBounds = -10, BlobIndex = -11, NotLoaded = -12, Transport = -13, Payload = -14,
}
impl Error { pub fn code(self) -> i32 { self as i32 } }

fn rd_u32(b: &[u8], at: usize) -> Option<u32> { b.get(at..at.checked_add(4)?).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])) }

const DATA_START: usize = 16 + SECTION_COUNT * 16;

struct Table<'a> { b: &'a [u8] }
impl<'a> Table<'a> {
    fn entry(&self, k: usize, dtype: u32, size: usize) -> Result<(usize, usize), Error> {
        let at = 16 + k * 16;
        if rd_u32(self.b, at).ok_or(Error::SectionBounds)? != dtype { return Err(Error::SectionType); }
        let n = rd_u32(self.b, at + 4).ok_or(Error::SectionBounds)? as usize;
        let o = rd_u32(self.b, at + 8).ok_or(Error::SectionBounds)? as usize;
        if o < DATA_START || o % 8 != 0 { return Err(Error::SectionBounds); }
        let end = n.checked_mul(size).and_then(|bytes| o.checked_add(bytes)).ok_or(Error::SectionBounds)?;
        if end > self.b.len() { return Err(Error::SectionBounds); }
        Ok((n, o))
    }
    fn i32s(&self, k: usize) -> Result<Vec<i32>, Error> { let (n, o) = self.entry(k, 1, 4)?; Ok(self.b[o..o + 4 * n].chunks_exact(4).map(|c| i32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()) }
    fn u32s(&self, k: usize) -> Result<Vec<u32>, Error> { let (n, o) = self.entry(k, 4, 4)?; Ok(self.b[o..o + 4 * n].chunks_exact(4).map(|c| u32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect()) }
    fn f64s(&self, k: usize) -> Result<Vec<f64>, Error> { let (n, o) = self.entry(k, 3, 8)?; Ok(self.b[o..o + 8 * n].chunks_exact(8).map(|c| f64::from_le_bytes([c[0], c[1], c[2], c[3], c[4], c[5], c[6], c[7]])).collect()) }
    fn u8s(&self, k: usize) -> Result<Vec<u8>, Error> { let (n, o) = self.entry(k, 2, 1)?; Ok(self.b[o..o + n].to_vec()) }
}
/// Compact gate graph (pack-format.mjs encodeGraph) -> (g_need, g_effect, par_off, par).
fn decode_graph(tb: &Table, g: usize) -> Result<(Vec<i32>, Vec<i32>, Vec<i32>, Vec<i32>), Error> {
    let need8 = tb.u8s(sec::G_NEED8)?; let eff = tb.i32s(sec::EFF_PAIRS)?; let count8 = tb.u8s(sec::PAR_COUNT8)?;
    let (nv, ov) = tb.entry(sec::PAR_VARINT, 2, 1)?; let bytes = &tb.b[ov..ov + nv];
    let big_need = tb.i32s(sec::BIG_NEED)?; let big_count = tb.i32s(sec::BIG_COUNT)?;
    if need8.len() != g || count8.len() != g || eff.len() % 2 != 0 || big_need.len() % 2 != 0 || big_count.len() % 2 != 0 { return Err(Error::Length); }
    let mut need: Vec<i32> = need8.iter().map(|&v| v as i32).collect();
    for pair in big_need.chunks_exact(2) { let at = pair[0]; if at < 0 || at as usize >= g || need8[at as usize] != 255 || pair[1] < 0 { return Err(Error::Index); } need[at as usize] = pair[1]; }
    let mut effect = vec![-1i32; g];
    for pair in eff.chunks_exact(2) { let at = pair[0]; if at < 0 || at as usize >= g { return Err(Error::Index); } effect[at as usize] = pair[1]; }
    let mut off = vec![0i32; g + 1];
    for k in 0..g { off[k + 1] = count8[k] as i32; }
    for pair in big_count.chunks_exact(2) { let at = pair[0]; if at < 0 || at as usize >= g || count8[at as usize] != 255 || pair[1] < 0 { return Err(Error::Index); } off[at as usize + 1] = pair[1]; }
    for k in 0..g { off[k + 1] = off[k].checked_add(off[k + 1]).ok_or(Error::Csr)?; }
    let total = off[g] as usize;
    if total > bytes.len() { return Err(Error::Csr); }   // every parent takes at least one byte
    let mut par = vec![0i32; total]; let mut at = 0usize;
    let mut leb = || -> Result<u64, Error> { let (mut v, mut shift) = (0u64, 0u32); loop { if at >= bytes.len() || shift > 28 { return Err(Error::Csr); } let b = bytes[at]; at += 1; v |= ((b & 0x7f) as u64) << shift; shift += 7; if b & 0x80 == 0 { return Ok(v); } } };
    for c in 0..g {
        let mut prev = 0i64;
        for k in off[c] as usize..off[c + 1] as usize {
            let v = leb()? as i64;
            let p = if k == off[c] as usize { c as i64 + if v % 2 == 1 { -(v + 1) / 2 } else { v / 2 } } else { prev + v };
            if p < 0 || p >= g as i64 { return Err(Error::Index); }
            par[k] = p as i32; prev = p;
        }
    }
    if at != bytes.len() { return Err(Error::Csr); }
    Ok((need, effect, off, par))
}
fn len_is<T>(v: &[T], n: usize) -> Result<(), Error> { if v.len() == n { Ok(()) } else { Err(Error::Length) } }
/// Every value in [lo, hi) (negative values only when lo is negative).
fn idx(v: &[i32], lo: i32, hi: usize) -> Result<(), Error> { if v.iter().all(|&x| x >= lo && (x < 0 || (x as usize) < hi)) { Ok(()) } else { Err(Error::Index) } }
/// CSR offsets: n + 1 entries, starting at 0, nondecreasing, ending at target.
fn csr(off: &[i32], n: usize, target: usize) -> Result<(), Error> {
    if off.len() != n + 1 || off[0] != 0 || off[n] < 0 || off[n] as usize != target || off.windows(2).any(|w| w[1] < w[0]) { return Err(Error::Csr); }
    Ok(())
}

pub struct Pack {
    t: usize, g: usize, s: usize, items: usize, rows: usize, vars: usize, cats: usize, combat: usize, magic_cat: i32,
    g_need: Vec<i32>, g_effect: Vec<i32>, par_off: Vec<i32>, par: Vec<i32>,
    lit_gate: Vec<i32>, lit_kind: Vec<i32>, lit_arg: Vec<i32>,
    thr_off: Vec<i32>, thr_val: Vec<f64>, thr_gate: Vec<i32>,
    task_ready: Vec<i32>, task_valid: Vec<i32>, task_avail: Vec<i32>, task_flags: Vec<u32>, task_cat: Vec<i32>, task_level: Vec<i32>,
    task_qp: Vec<f64>, task_kudos: Vec<f64>, task_cs: Vec<f64>, xp_off: Vec<i32>, xp_skill: Vec<i32>, xp_amt: Vec<f64>,
    task_set: Vec<i32>, task_set_prio: Vec<f64>, task_prim_sel: Vec<i32>,
    cap_f2p: Vec<i32>, cap_mem: Vec<i32>, init_f2p: Vec<i32>, init_mem: Vec<i32>, trained_gate: Vec<i32>, exp_table: Vec<f64>,
    item_edge_off: Vec<i32>, item_edge: Vec<i32>, edge_task: Vec<i32>, edge_pub: Vec<i32>, edge_flags: Vec<i32>,
    row_task: Vec<i32>, row_flags: Vec<i32>, row_prio: Vec<f64>, row_tok_off: Vec<i32>, tok_count: Vec<i32>, tok_name_off: Vec<i32>,
    tok_item: Vec<i32>, tok_tool: Vec<u8>, tok_ord: Vec<i32>, row_out_off: Vec<i32>, row_out: Vec<i32>, row_dep_off: Vec<i32>, row_dep: Vec<i32>,
    prod_in_off: Vec<i32>, prod_in: Vec<i32>, item_tool: Vec<u8>,
    item_base: Vec<i32>, task_obl: Vec<i32>, row_boost_off: Vec<i32>, row_boost: Vec<i32>, edge_multi_pub: Vec<i32>,
    /// Transport tables (None when the pack carries no catalogue).
    tk: Option<Rc<Tk>>,
}

impl Pack {
    pub fn parse(b: &[u8]) -> Result<Pack, Error> {
        if rd_u32(b, 0) != Some(MAGIC) || rd_u32(b, 4) != Some(VERSION) { return Err(Error::Header); }
        if rd_u32(b, 8) != Some(SECTION_COUNT as u32) || b.len() < DATA_START { return Err(Error::SectionCount); }
        let mut cursor = DATA_START;
        for k in 0..SECTION_COUNT {
            let at = 16 + k * 16;
            let dtype = rd_u32(b, at).ok_or(Error::SectionBounds)?;
            let size = match dtype { 1 | 4 => 4usize, 2 => 1, 3 => 8, _ => return Err(Error::SectionType) };
            let n = rd_u32(b, at + 4).ok_or(Error::SectionBounds)? as usize;
            let o = rd_u32(b, at + 8).ok_or(Error::SectionBounds)? as usize;
            if o < cursor || o % 8 != 0 { return Err(Error::SectionBounds); }
            let end = n.checked_mul(size).and_then(|bytes| o.checked_add(bytes)).ok_or(Error::SectionBounds)?;
            if end > b.len() { return Err(Error::SectionBounds); }
            cursor = end;
        }
        let tb = Table { b };
        let dims = tb.i32s(sec::DIMS)?;
        if dims.len() <= dim::CAT_MAGIC { return Err(Error::Dims); }
        let d = |k: usize| -> Result<usize, Error> { if dims[k] < 0 { Err(Error::Dims) } else { Ok(dims[k] as usize) } };
        let (t, g, s, items, rows, vars, cats) = (d(dim::TASKS)?, d(dim::GATES)?, d(dim::SKILLS)?, d(dim::ITEMS)?, d(dim::ROWS)?, d(dim::VARS)?, d(dim::CATEGORIES)?);
        let combat = d(dim::SKILL_COMBAT)?;
        if combat >= s || vars != 2 * s + 5 || cats < s { return Err(Error::Dims); }
        let (g_need, g_effect, par_off, par) = decode_graph(&tb, g)?;
        let mut p = Pack {
            t, g, s, items, rows, vars, cats, combat, magic_cat: dims[dim::CAT_MAGIC],
            g_need, g_effect, par_off, par,
            lit_gate: tb.i32s(sec::LIT_GATE)?, lit_kind: tb.i32s(sec::LIT_KIND)?, lit_arg: tb.i32s(sec::LIT_ARG)?,
            thr_off: tb.i32s(sec::THR_OFF)?, thr_val: tb.f64s(sec::THR_VAL)?, thr_gate: tb.i32s(sec::THR_GATE)?,
            task_ready: tb.i32s(sec::TASK_READY)?, task_valid: tb.i32s(sec::TASK_VALID)?, task_avail: tb.i32s(sec::TASK_AVAIL)?, task_flags: tb.u32s(sec::TASK_FLAGS)?, task_cat: tb.i32s(sec::TASK_CAT)?, task_level: tb.i32s(sec::TASK_LEVEL)?,
            task_qp: tb.f64s(sec::TASK_QP)?, task_kudos: tb.f64s(sec::TASK_KUDOS)?, task_cs: tb.f64s(sec::TASK_CS)?,
            xp_off: tb.i32s(sec::XP_OFF)?, xp_skill: tb.i32s(sec::XP_SKILL)?, xp_amt: tb.f64s(sec::XP_AMT)?,
            task_set: tb.i32s(sec::TASK_SET)?, task_set_prio: tb.f64s(sec::TASK_SET_PRIO)?, task_prim_sel: tb.i32s(sec::TASK_PRIM_SEL)?,
            cap_f2p: tb.i32s(sec::CAP_F2P)?, cap_mem: tb.i32s(sec::CAP_MEM)?, init_f2p: tb.i32s(sec::INIT_F2P)?, init_mem: tb.i32s(sec::INIT_MEM)?,
            trained_gate: tb.i32s(sec::TRAINED_GATE)?, exp_table: tb.f64s(sec::EXP_TABLE)?,
            item_edge_off: tb.i32s(sec::ITEM_EDGE_OFF)?, item_edge: tb.i32s(sec::ITEM_EDGE)?, edge_task: tb.i32s(sec::EDGE_TASK)?, edge_pub: tb.i32s(sec::EDGE_PUB)?, edge_flags: tb.i32s(sec::EDGE_FLAGS)?,
            row_task: tb.i32s(sec::ROW_TASK)?, row_flags: tb.i32s(sec::ROW_FLAGS)?, row_prio: tb.f64s(sec::ROW_PRIO)?, row_tok_off: tb.i32s(sec::ROW_TOK_OFF)?, tok_count: tb.i32s(sec::TOK_COUNT)?,
            tok_name_off: tb.i32s(sec::TOK_NAME_OFF)?, tok_item: tb.i32s(sec::TOK_ITEM)?, tok_tool: tb.u8s(sec::TOK_TOOL)?, tok_ord: tb.i32s(sec::TOK_ORD)?,
            row_out_off: tb.i32s(sec::ROW_OUT_OFF)?, row_out: tb.i32s(sec::ROW_OUT)?, row_dep_off: tb.i32s(sec::ROW_DEP_OFF)?, row_dep: tb.i32s(sec::ROW_DEP)?,
            prod_in_off: tb.i32s(sec::PROD_IN_OFF)?, prod_in: tb.i32s(sec::PROD_IN)?, item_tool: tb.u8s(sec::ITEM_TOOL)?,
            item_base: tb.i32s(sec::ITEM_BASE)?, task_obl: tb.i32s(sec::TASK_OBL)?, row_boost_off: tb.i32s(sec::ROW_BOOST_OFF)?, row_boost: tb.i32s(sec::ROW_BOOST)?, edge_multi_pub: tb.i32s(sec::EDGE_MULTI_PUB)?, tk: None,
        };
        p.validate()?;
        let (tk_i, tk_f) = (tb.i32s(sec::TK_I)?, tb.f64s(sec::TK_F)?);
        if !tk_i.is_empty() { p.tk = Some(Rc::new(Tk::decode(&tk_i, &tk_f, &transport::Limits { gates: g, tasks: t, items, skills: s })?)); }
        else if !tk_f.is_empty() { return Err(Error::Transport); }
        Ok(p)
    }

    /// Every length, CSR and index the solver dereferences.
    fn validate(&self) -> Result<(), Error> {
        let (t, g, s, items, rows, vars, cats) = (self.t, self.g, self.s, self.items, self.rows, self.vars, self.cats);
        let lits = self.lit_gate.len();
        len_is(&self.g_need, g)?; len_is(&self.g_effect, g)?;
        csr(&self.par_off, g, self.par.len())?; idx(&self.par, 0, g)?;
        len_is(&self.lit_kind, lits)?; len_is(&self.lit_arg, lits)?; idx(&self.lit_gate, 0, g)?;
        for k in 0..lits {
            let (kind, arg) = (self.lit_kind[k], self.lit_arg[k]);
            if matches!(kind, LK_ADMITTED | LK_MULTI_ADMITTED | LK_COMPLETED | LK_PERSONAL) && (arg < 0 || arg as usize >= t) { return Err(Error::Index); }
            if kind == LK_RECORDED && arg < 0 { return Err(Error::Index); }
        }
        for &fx in &self.g_effect { if fx >= 0 { let (kind, arg) = ((fx as u32) >> 24, (fx & 0xff_ffff) as usize); if (kind == FX_TASK && arg >= t) || ((kind == FX_TRAINED || kind == FX_RELEASE) && arg >= s) || kind == 0 || kind > FX_RELEASE { return Err(Error::Index); } } }
        csr(&self.thr_off, vars, self.thr_val.len())?; len_is(&self.thr_gate, self.thr_val.len())?; idx(&self.thr_gate, 0, g)?;
        for v in [&self.task_ready, &self.task_valid, &self.task_avail] { len_is(v, t)?; idx(v, 0, g)?; }
        len_is(&self.task_prim_sel, t)?; idx(&self.task_prim_sel, -1, g)?;
        len_is(&self.task_flags, t)?; len_is(&self.task_cat, t)?; idx(&self.task_cat, 0, cats)?; len_is(&self.task_level, t)?;
        len_is(&self.task_qp, t)?; len_is(&self.task_kudos, t)?; len_is(&self.task_cs, t)?;
        csr(&self.xp_off, t, self.xp_skill.len())?; len_is(&self.xp_amt, self.xp_skill.len())?; idx(&self.xp_skill, 0, s)?;
        len_is(&self.task_set, t)?; len_is(&self.task_set_prio, t)?; idx(&self.task_set, -1, t.max(1))?;
        // Extra-set rows index set_winner: their set must be a real (non-negative) set id.
        for k in 0..t { if self.task_flags[k] & TF_EXTRA_SET != 0 && self.task_set[k] < 0 { return Err(Error::Index); } }
        for v in [&self.cap_f2p, &self.cap_mem, &self.init_f2p, &self.init_mem] { len_is(v, s)?; }
        len_is(&self.trained_gate, s)?; idx(&self.trained_gate, 0, g)?;
        if self.exp_table.len() < 121 { return Err(Error::Length); }
        let e = self.edge_task.len();
        csr(&self.item_edge_off, items, self.item_edge.len())?; idx(&self.item_edge, 0, e)?;
        len_is(&self.edge_pub, e)?; len_is(&self.edge_flags, e)?; idx(&self.edge_task, 0, t)?; idx(&self.edge_pub, 0, g)?; len_is(&self.edge_multi_pub, e)?; idx(&self.edge_multi_pub, -1, g)?;
        len_is(&self.row_task, rows)?; len_is(&self.row_flags, rows)?; len_is(&self.row_prio, rows)?; idx(&self.row_task, 0, t)?;
        let toks = self.tok_count.len();
        csr(&self.row_tok_off, rows, toks)?; csr(&self.tok_name_off, toks, self.tok_item.len())?;
        len_is(&self.tok_tool, self.tok_item.len())?; len_is(&self.tok_ord, self.tok_item.len())?; idx(&self.tok_item, 0, items)?; idx(&self.tok_ord, 0, g)?;
        csr(&self.row_out_off, rows, self.row_out.len())?; idx(&self.row_out, 0, items)?;
        csr(&self.row_dep_off, rows, self.row_dep.len())?; idx(&self.row_dep, -1, t)?;
        csr(&self.prod_in_off, t, self.prod_in.len())?; idx(&self.prod_in, 0, items)?;
        len_is(&self.item_tool, items)?;
        len_is(&self.item_base, items)?; idx(&self.item_base, -1, g)?;
        len_is(&self.task_obl, t)?; idx(&self.task_obl, -1, g)?;
        // Row boosts: pairs (gate, amount).
        if self.row_boost.len() % 2 != 0 { return Err(Error::Length); }
        csr(&self.row_boost_off, rows, self.row_boost.len() / 2)?;
        for k in 0..self.row_boost.len() / 2 { let gate = self.row_boost[2 * k]; if gate < 0 || gate as usize >= g { return Err(Error::Index); } }
        Ok(())
    }
}

/// passive: the focused member's bound initial passive levels (empty = the pack's init_f2p / init_mem).
/// lock: (skill, level, release passive) of the focused member's skill lock.
pub struct Input<'a> { f2p: bool, highest: bool, multi: bool, farming: bool, fire: Vec<i32>, passive: Vec<i32>, lock: Option<(usize, i32, i32)>, lit_true: &'a [u8], base_has: &'a [u8] }

impl<'a> Input<'a> {
    pub fn decode(b: &'a [u8], p: &Pack) -> Result<Input<'a>, Error> {
        let h: Vec<i32> = (0..HEADER_INTS).map(|k| rd_u32(b, 4 * k).map(|v| v as i32)).collect::<Option<_>>().ok_or(Error::BlobHeader)?;
        if h[4] < 0 || h[5] < 0 || h[6] < 0 || h[5] as usize != p.lit_gate.len() || h[6] as usize != p.items { return Err(Error::BlobHeader); }
        if h[8] != 0 && (h[8] < 0 || h[8] as usize != p.s) { return Err(Error::BlobHeader); }
        // A lock binds the passive block (its init is the locked one) and names a pack skill.
        let lock = if h[9] == 0 { if h[10] != 0 || h[11] != 0 { return Err(Error::BlobHeader); } None }
            else if !(1..=MAX_LOCK).contains(&h[9]) || h[8] == 0 || h[10] < 0 || h[10] as usize >= p.s || !(1..=MAX_PASSIVE).contains(&h[11]) { return Err(Error::BlobHeader); }
            else { Some((h[10] as usize, h[9], h[11])) };
        let n_fire = h[4] as usize; let lits = h[5] as usize; let items = h[6] as usize; let n_passive = h[8] as usize;
        let fire_end = n_fire.checked_mul(4).and_then(|n| n.checked_add(HEADER_INTS * 4)).ok_or(Error::BlobBounds)?;
        let lit_start = fire_end.checked_add(n_passive * 4).ok_or(Error::BlobBounds)?;
        if lit_start.checked_add(lits + items).map_or(true, |end| end > b.len()) { return Err(Error::BlobBounds); }
        let words = |from: usize, to: usize| -> Vec<i32> { b[from..to].chunks_exact(4).map(|c| i32::from_le_bytes([c[0], c[1], c[2], c[3]])).collect() };
        let fire = words(HEADER_INTS * 4, fire_end);
        idx(&fire, 0, p.g).map_err(|_| Error::BlobIndex)?;
        let passive = words(fire_end, lit_start);
        if passive.iter().any(|&v| !(1..=MAX_PASSIVE).contains(&v)) { return Err(Error::BlobIndex); }
        // A locked skill starts exactly at min(lock, cap) (the binder raises it to
        // the lock and caps it), and its release level lies between that and the
        // cap: any other combination is a contradictory blob.
        if let Some((skill, level, release)) = lock {
            let cap = if h[0] != 0 { p.cap_f2p[skill] } else { p.cap_mem[skill] };
            let held = level.min(cap);
            if passive[skill] != held || release < held || release > cap { return Err(Error::BlobHeader); }
        }
        let lit_true = &b[lit_start..lit_start + lits];
        let base_has = &b[lit_start + lits..lit_start + lits + items];
        if lit_true.iter().any(|&v| v > 1) || base_has.iter().any(|&v| v > 1) { return Err(Error::BlobIndex); }
        Ok(Input { f2p: h[0] != 0, highest: h[1] != 0, multi: h[2] != 0, farming: h[3] != 0, fire, passive, lock,
            lit_true, base_has })
    }
}

#[derive(Default, Clone, Copy)]
/// `noxp_dup`: the final selection excluded a NoXp recipe whose output has an
/// independent source (selectProcessingSources `sourceExclusions`); the caller fails closed.
pub struct Stats { pub rounds: u32, pub resets: u32, pub resumes: u32, pub fired: u32, pub cycle: u32, pub restarts: u32, pub limit: u32, pub tk_steps: u32, pub tk_untyped: u32, pub baselines: u32, pub noxp_dup: u32 }
pub const STAT_WORDS: usize = 11;
impl Stats { pub fn words(&self) -> [u32; STAT_WORDS] { [self.rounds, self.resets, self.resumes, self.fired, self.cycle, self.restarts, self.limit, self.tk_steps, self.tk_untyped, self.baselines, self.noxp_dup] } }

/// The solver gate state handed to the transport loop.
struct GateView<'a> { fired: &'a mut [u8], queue: &'a mut [i32], tail: &'a mut usize }
impl transport::Gates for GateView<'_> {
    fn on(&self, g: usize) -> bool { self.fired[g] != 0 }
    fn fire(&mut self, g: usize) { if self.fired[g] == 0 { self.fired[g] = 1; self.queue[*self.tail] = g as i32; *self.tail += 1; } }
}

/// Root expansion frame (iterative DFS; see Solver::root_inputs).
#[derive(Clone, Copy)]
struct Frame { item: usize, k: usize, m: usize, mend: usize }

pub struct Solver {
    pub p: Pack,
    zero_gates: Vec<i32>, admitted_gate: Vec<i32>, multi_gate: Vec<i32>, completed_lit: Vec<i32>, row_of_task: Vec<i32>, recipe_count: usize,
    cnt: Vec<i32>, fired: Vec<u8>, queue: Vec<i32>, q_head: usize, q_tail: usize,
    xp: Vec<f64>, passive: Vec<i32>, levels: Vec<i32>, trained: Vec<u8>, var_val: Vec<f64>, thr_ptr: Vec<i32>,
    f2p: bool, total_level: f64, total_virtual: f64,
    /// The blob's skill lock (skill, level, release passive) and whether it was released.
    lock: Option<(usize, i32, i32)>, lifted: bool,
    admitted: Vec<u8>, next: Vec<u8>, multi_adm: Vec<u8>, next_multi: Vec<u8>, full: bool, retained: bool,
    row_avail: Vec<u8>, row_elig: Vec<u8>, row_cand: Vec<u8>, row_cond: Vec<u8>, row_multi: Vec<u8>, row_grouped: Vec<u8>,
    group_stamp: Vec<i32>, group_winner: Vec<i32>, group_last: Vec<i32>, group_keys: Vec<i32>, group_count: usize, stamp: i32,
    on_path: Vec<u8>, root_out: Vec<i32>, root_seen: Vec<i32>, root_len: usize, root_stamp: i32, frames: Vec<Frame>,
    frontier: Vec<i32>, multi_frontier: Vec<i32>, set_winner: Vec<i32>, history: Vec<(Vec<u8>, Vec<u8>)>,
    pub status: Vec<u8>, pub stats: Stats, snap: Snapshot, session: Option<Session>,
}
/// Base-layer closure of the blob's own seeds .
#[derive(Default)]
struct Snapshot { valid: bool, cnt: Vec<i32>, fired: Vec<u8>, tail: usize, xp: Vec<f64>, passive: Vec<i32>, levels: Vec<i32>, trained: Vec<u8>,
    var_val: Vec<f64>, thr_ptr: Vec<i32>, total_level: f64, total_virtual: f64, lifted: bool }

impl Solver {
    pub fn new(p: Pack) -> Solver {
        let (t, g, s, items, rows, cats) = (p.t, p.g, p.s, p.items, p.rows, p.cats);
        let zero_gates = (0..g as i32).filter(|&k| p.g_need[k as usize] == 0).collect();
        let mut admitted_gate = vec![-1; t]; let mut multi_gate = vec![-1; t]; let mut completed_lit = vec![-1; t];
        for k in 0..p.lit_gate.len() {
            if p.lit_kind[k] == LK_ADMITTED { admitted_gate[p.lit_arg[k] as usize] = p.lit_gate[k]; }
            if p.lit_kind[k] == LK_MULTI_ADMITTED { multi_gate[p.lit_arg[k] as usize] = p.lit_gate[k]; }
            if p.lit_kind[k] == LK_COMPLETED { completed_lit[p.lit_arg[k] as usize] = k as i32; }
        }
        let mut row_of_task = vec![-1; t];
        for r in 0..rows { row_of_task[p.row_task[r] as usize] = r as i32; }
        let sets = p.task_set.iter().map(|&x| (x + 1) as usize).max().unwrap_or(0).max(1);
        let recipe_count = p.task_flags.iter().filter(|&&f| f & TF_RECIPE != 0).count();
        Solver {
            zero_gates, admitted_gate, multi_gate, completed_lit, row_of_task, recipe_count,
            cnt: vec![0; g], fired: vec![0; g], queue: vec![0; g], q_head: 0, q_tail: 0,
            xp: vec![0.0; s], passive: vec![0; s], levels: vec![0; s], trained: vec![0; s], var_val: vec![0.0; p.vars], thr_ptr: vec![0; p.vars],
            f2p: false, total_level: 0.0, total_virtual: 0.0, lock: None, lifted: false,
            admitted: vec![0; t], next: vec![0; t], multi_adm: vec![0; t], next_multi: vec![0; t], full: false, retained: false,
            row_avail: vec![0; rows], row_elig: vec![0; rows], row_cand: vec![0; rows], row_cond: vec![0; rows], row_multi: vec![0; rows], row_grouped: vec![0; rows],
            group_stamp: vec![0; cats * items], group_winner: vec![0; cats * items], group_last: vec![0; cats * items], group_keys: vec![0; cats * items], group_count: 0, stamp: 0,
            on_path: vec![0; items], root_out: vec![0; items], root_seen: vec![0; items], root_len: 0, root_stamp: 0, frames: Vec::new(),
            frontier: vec![0; cats], multi_frontier: vec![0; cats], set_winner: vec![-1; sets], history: Vec::new(),
            status: vec![0; t], stats: Stats::default(), snap: Snapshot::default(), session: None, p,
        }
    }

    #[inline] fn fire(&mut self, g: i32) { let gu = g as usize; if self.fired[gu] == 0 { self.fired[gu] = 1; self.queue[self.q_tail] = g; self.q_tail += 1; } }
    #[inline] fn on(&self, g: i32) -> bool { g >= 0 && self.fired[g as usize] != 0 }
    #[inline] fn unlocked_cap(&self, s: usize) -> i32 { if self.f2p { self.p.cap_f2p[s] } else { self.p.cap_mem[s] } }
    /// engine caps: the locked skill's cap is min(cap, lock level) until released.
    #[inline] fn cap(&self, s: usize) -> i32 {
        let c = self.unlocked_cap(s);
        match self.lock { Some((skill, level, _)) if skill == s && !self.lifted => c.min(level), _ => c }
    }
    fn bump(&mut self, v: usize) {
        let end = self.p.thr_off[v + 1] as usize; let mut k = self.thr_ptr[v] as usize; let value = self.var_val[v];
        while k < end && self.p.thr_val[k] <= value { let g = self.p.thr_gate[k]; self.fire(g); k += 1; }
        self.thr_ptr[v] = k as i32;
    }
    #[inline] fn vcontrib(&self, s: usize) -> f64 { if self.trained[s] != 0 && !self.f2p { 120.0 } else { self.levels[s] as f64 } }
    fn exp_level(&self, amount: f64) -> i32 { for level in 1..120 { if self.p.exp_table[level] > amount { return level as i32; } } 120 }
    fn set_level(&mut self, s: usize, value: i32) {
        if value <= self.levels[s] { return; }
        let ss = self.p.s;
        if s != self.p.combat { self.total_level += (value - self.levels[s]) as f64; self.total_virtual -= self.vcontrib(s); }
        self.levels[s] = value;
        if s != self.p.combat {
            self.total_virtual += self.vcontrib(s);
            self.var_val[2 * ss + 3] = self.total_level; self.var_val[2 * ss + 4] = self.total_virtual; self.bump(2 * ss + 3); self.bump(2 * ss + 4);
        }
        self.var_val[s] = value as f64; self.bump(s);
    }
    fn effect(&mut self, fx: i32) {
        let kind = (fx as u32) >> 24; let arg = (fx & 0xff_ffff) as usize; let ss = self.p.s;
        if kind == FX_TASK {
            let t = arg;
            if self.p.task_qp[t] != 0.0 { self.var_val[2 * ss] += self.p.task_qp[t]; self.bump(2 * ss); }
            if self.p.task_kudos[t] != 0.0 { self.var_val[2 * ss + 1] += self.p.task_kudos[t]; self.bump(2 * ss + 1); }
            if self.p.task_cs[t] != 0.0 { self.var_val[2 * ss + 2] += self.p.task_cs[t]; self.bump(2 * ss + 2); }
            for k in self.p.xp_off[t] as usize..self.p.xp_off[t + 1] as usize {
                let s = self.p.xp_skill[k] as usize; self.xp[s] += self.p.xp_amt[k];
                let level = self.cap(s).min(self.exp_level(self.xp[s]));
                if level > self.passive[s] { self.passive[s] = level; self.var_val[ss + s] = level as f64; self.bump(ss + s); if self.trained[s] == 0 { self.set_level(s, level); } }
            }
        } else if kind == FX_TRAINED {
            let s = arg;
            if s != self.p.combat { self.total_virtual -= self.vcontrib(s); }
            self.trained[s] = 1;
            if s != self.p.combat { self.total_virtual += self.vcontrib(s); self.var_val[2 * ss + 4] = self.total_virtual; self.bump(2 * ss + 4); }
            let c = self.cap(s); self.set_level(s, c);
        } else if kind == FX_RELEASE {
            // releaseSlayerLock + refreshSlayerLevel: the cap lifts, the passive
            // level rises to min(cap, release passive), and updatePoints then
            // re-reads the skill's XP under the lifted cap.
            let s = arg;
            let Some((skill, _, release)) = self.lock else { return };
            if skill != s || self.lifted { return; }
            self.lifted = true;
            let c = self.cap(s);
            let level = c.min(release).max(c.min(self.exp_level(self.xp[s])));
            if level > self.passive[s] { self.passive[s] = level; self.var_val[ss + s] = level as f64; self.bump(ss + s); }
            let target = if self.trained[s] != 0 { c } else { self.passive[s] };
            self.set_level(s, target);
        }
    }
    fn propagate(&mut self) {
        while self.q_head < self.q_tail {
            let g = self.queue[self.q_head] as usize; self.q_head += 1;
            let fx = self.p.g_effect[g];
            if fx >= 0 { self.effect(fx); }
            let (a, b) = (self.p.par_off[g] as usize, self.p.par_off[g + 1] as usize);
            for k in a..b {
                let q = self.p.par[k] as usize;
                if self.fired[q] == 0 { self.cnt[q] -= 1; if self.cnt[q] <= 0 { self.fired[q] = 1; self.queue[self.q_tail] = q as i32; self.q_tail += 1; } }
            }
        }
        self.stats.fired = self.q_tail as u32;
    }
    fn reset(&mut self, input: &Input) {
        self.stats.resets += 1;
        if self.snap.valid {
            let sn = &self.snap;
            self.cnt.copy_from_slice(&sn.cnt); self.fired.copy_from_slice(&sn.fired); self.q_head = sn.tail; self.q_tail = sn.tail;
            self.xp.copy_from_slice(&sn.xp); self.passive.copy_from_slice(&sn.passive); self.levels.copy_from_slice(&sn.levels); self.trained.copy_from_slice(&sn.trained);
            self.var_val.copy_from_slice(&sn.var_val); self.thr_ptr.copy_from_slice(&sn.thr_ptr); self.total_level = sn.total_level; self.total_virtual = sn.total_virtual;
            self.lifted = sn.lifted;
            self.fire_admitted();
            return;
        }
        self.cnt.copy_from_slice(&self.p.g_need); self.fired.fill(0); self.q_head = 0; self.q_tail = 0;
        self.xp.fill(0.0); self.trained.fill(0); self.lifted = false;
        let ss = self.p.s;
        for s in 0..ss { let v = if !input.passive.is_empty() { input.passive[s] } else if self.f2p { self.p.init_f2p[s] } else { self.p.init_mem[s] }; self.passive[s] = v; self.levels[s] = v; }
        self.var_val.fill(0.0); self.total_level = 0.0; self.total_virtual = 0.0;
        for s in 0..ss { self.var_val[s] = self.levels[s] as f64; self.var_val[ss + s] = self.passive[s] as f64; if s != self.p.combat { self.total_level += self.levels[s] as f64; self.total_virtual += self.vcontrib(s); } }
        self.var_val[2 * ss + 3] = self.total_level; self.var_val[2 * ss + 4] = self.total_virtual;
        for v in 0..self.p.vars { self.thr_ptr[v] = self.p.thr_off[v]; }
        for k in 0..self.zero_gates.len() { let g = self.zero_gates[k]; self.fire(g); }
        for k in 0..input.lit_true.len() { let kind = self.p.lit_kind[k]; if input.lit_true[k] != 0 && kind != LK_ADMITTED && kind != LK_MULTI_ADMITTED { let g = self.p.lit_gate[k]; self.fire(g); } }
        for &g in input.fire.iter() { self.fire(g); }
        for v in 0..self.p.vars { self.bump(v); }
        self.propagate();
        let sn = &mut self.snap;
        sn.cnt.clone_from(&self.cnt); sn.fired.clone_from(&self.fired); sn.tail = self.q_tail;
        sn.xp.clone_from(&self.xp); sn.passive.clone_from(&self.passive); sn.levels.clone_from(&self.levels); sn.trained.clone_from(&self.trained);
        sn.var_val.clone_from(&self.var_val); sn.thr_ptr.clone_from(&self.thr_ptr); sn.total_level = self.total_level; sn.total_virtual = self.total_virtual; sn.lifted = self.lifted; sn.valid = true;
        self.fire_admitted();
    }
    fn fire_admitted(&mut self) {
        for t in 0..self.p.t {
            if self.admitted[t] != 0 && self.admitted_gate[t] >= 0 { let g = self.admitted_gate[t]; self.fire(g); }
            if self.multi_adm[t] != 0 && self.multi_gate[t] >= 0 { let g = self.multi_gate[t]; self.fire(g); }
        }
        self.propagate();
        self.run_tk();
    }
    /// Transport quiescence loop .
    fn run_tk(&mut self) {
        let Some(mut session) = self.session.take() else { return };
        loop {
            self.stats.tk_steps += 1;
            let mut untyped = self.stats.tk_untyped;
            let any = session.step(&mut GateView { fired: &mut self.fired, queue: &mut self.queue, tail: &mut self.q_tail }, &mut untyped);
            self.stats.tk_untyped = untyped;
            if !any { break; }
            self.propagate();
        }
        self.session = Some(session);
    }

    #[inline] fn base_has(&self, input: &Input, i: usize) -> bool { input.base_has[i] != 0 || self.on(self.p.item_base[i]) }
    fn has_sources(&self, input: &Input, i: usize) -> bool {
        if self.base_has(input, i) { return true; }
        for k in self.p.item_edge_off[i] as usize..self.p.item_edge_off[i + 1] as usize { if self.fired[self.p.edge_pub[self.p.item_edge[k] as usize] as usize] != 0 { return true; } }
        false
    }
    /// Distinct roots (the reference returns a Set): dedupe on insertion.
    #[inline] fn push_root(&mut self, i: usize) { if self.root_seen[i] != self.root_stamp { self.root_seen[i] = self.root_stamp; self.root_out[self.root_len] = i as i32; self.root_len += 1; } }
    /// Leaf handling for item i; true when i must be expanded (on_path set).
    fn enter(&mut self, input: &Input, i: usize) -> bool {
        if self.on_path[i] != 0 { return false; }
        if self.base_has(input, i) { self.push_root(i); return false; }
        let mut expanded = false;
        for k in self.p.item_edge_off[i] as usize..self.p.item_edge_off[i + 1] as usize {
            let edge = self.p.item_edge[k] as usize;
            if self.fired[self.p.edge_pub[edge] as usize] == 0 { continue; }
            let f = self.p.edge_flags[edge];
            if f & EF_REWARD != 0 { self.push_root(i); return false; }
            if f & EF_EXPNS != 0 { expanded = true; continue; }
            if f & EF_FARM_NOTOKEN != 0 && !input.farming { continue; }
            if f & EF_PROCSKILL != 0 && !input.multi { continue; }
            self.push_root(i); return false;
        }
        if !expanded { return false; }
        self.on_path[i] = 1;
        true
    }
    /// Iterative mirror of the JS recursive rootInputs (same visit order and
    /// path-local cycle handling; no recursion depth limit).
    fn root_inputs(&mut self, input: &Input, start: usize, r: usize) {
        self.frames.clear();
        if self.enter(input, start) { let k = self.p.item_edge_off[start] as usize; self.frames.push(Frame { item: start, k, m: 0, mend: 0 }); }
        while let Some(&top) = self.frames.last() {
            let depth = self.frames.len() - 1;
            if top.m < top.mend {
                self.frames[depth].m += 1;
                let x = self.p.prod_in[top.m] as usize;
                if self.enter(input, x) { let k = self.p.item_edge_off[x] as usize; self.frames.push(Frame { item: x, k, m: 0, mend: 0 }); }
                continue;
            }
            let end = self.p.item_edge_off[top.item + 1] as usize;
            let mut k = top.k; let mut found = false;
            while k < end {
                let edge = self.p.item_edge[k] as usize; k += 1;
                if self.fired[self.p.edge_pub[edge] as usize] == 0 || self.p.edge_flags[edge] & EF_EXPNS == 0 { continue; }
                let producer = self.p.edge_task[edge] as usize;
                if self.p.task_flags[producer] & TF_PROC_ROW == 0 { self.row_elig[r] = 1; continue; }
                self.frames[depth].m = self.p.prod_in_off[producer] as usize; self.frames[depth].mend = self.p.prod_in_off[producer + 1] as usize;
                found = true; break;
            }
            self.frames[depth].k = k;
            if !found { self.on_path[top.item] = 0; self.frames.pop(); }
        }
    }
    /// processingLevel: max(1, requirement - best fired boost).
    #[inline] fn level(&self, r: usize) -> i32 {
        let mut best = 0;
        for k in self.p.row_boost_off[r] as usize..self.p.row_boost_off[r + 1] as usize { if self.fired[self.p.row_boost[2 * k] as usize] != 0 && self.p.row_boost[2 * k + 1] > best { best = self.p.row_boost[2 * k + 1]; } }
        (self.p.task_level[self.p.row_task[r] as usize] - best).max(1)
    }
    #[inline] fn is_primary(&self, r: usize) -> bool { self.p.row_flags[r] & RF_PRIMARY != 0 && self.row_avail[r] == 1 && self.on(self.p.task_prim_sel[self.p.row_task[r] as usize]) }
    fn promotion_deps(&self, r: usize) -> bool {
        for k in self.p.row_dep_off[r] as usize..self.p.row_dep_off[r + 1] as usize {
            let t = self.p.row_dep[k]; let rr = if t < 0 { -1 } else { self.row_of_task[t as usize] };
            if rr < 0 || self.row_elig[rr as usize] == 0 { return false; }
        }
        true
    }
    fn select(&mut self, input: &Input) {
        let rows = self.p.rows; let items = self.p.items;
        self.row_elig.fill(0); self.row_cand.fill(0); self.row_cond.fill(0); self.row_multi.fill(0); self.row_grouped.fill(0);
        self.stamp += 1; self.group_count = 0; self.stats.noxp_dup = 0;
        for r in 0..rows { self.row_avail[r] = self.fired[self.p.task_ready[self.p.row_task[r] as usize] as usize]; }
        for r in 0..rows {
            // selectProcessingSources: a recorded personal completion is eligible
            // before availability, duplicate-output or ingredient checks.
            let cl = self.completed_lit[self.p.row_task[r] as usize];
            if cl >= 0 && input.lit_true[cl as usize] != 0 { self.row_elig[r] = 1; continue; }
            if self.row_avail[r] == 0 { continue; }
            let t = self.p.row_task[r] as usize; let flags = self.p.row_flags[r];
            if flags & RF_NOXP != 0 {
                let mut duplicate = false;
                'outs: for k in self.p.row_out_off[r] as usize..self.p.row_out_off[r + 1] as usize {
                    let i = self.p.row_out[k] as usize;
                    if self.base_has(input, i) { duplicate = true; break; }
                    for m in self.p.item_edge_off[i] as usize..self.p.item_edge_off[i + 1] as usize {
                        let edge = self.p.item_edge[m] as usize;
                        if self.fired[self.p.edge_pub[edge] as usize] != 0 && self.p.edge_task[edge] as usize != t { duplicate = true; break 'outs; }
                    }
                }
                if duplicate { self.stats.noxp_dup = 1; continue; }
            }
            if flags & RF_SOURCE != 0 {
                let mut ordinary = true;
                for k in self.p.row_tok_off[r] as usize..self.p.row_tok_off[r + 1] as usize {
                    let mut have = 0;
                    for m in self.p.tok_name_off[k] as usize..self.p.tok_name_off[k + 1] as usize { if self.fired[self.p.tok_ord[m] as usize] != 0 { have += 1; } }
                    if have < self.p.tok_count[k] { ordinary = false; break; }
                }
                if !ordinary { self.row_cand[r] = 1; self.row_cond[r] = 1; continue; }
            }
            if flags & RF_RECIPE == 0 { self.row_elig[r] = 1; continue; }
            if flags & RF_DASH != 0 { self.row_elig[r] = 1; continue; }
            let cat = self.p.task_cat[t];
            for k in self.p.row_tok_off[r] as usize..self.p.row_tok_off[r + 1] as usize {
                for m in self.p.tok_name_off[k] as usize..self.p.tok_name_off[k + 1] as usize {
                    if self.p.tok_tool[m] != 0 { continue; }
                    let i = self.p.tok_item[m] as usize;
                    if !self.has_sources(input, i) { continue; }
                    self.root_len = 0; self.root_stamp += 1;
                    self.root_inputs(input, i, r);
                    for q in 0..self.root_len {
                        let root = self.root_out[q] as usize; let tool = self.p.item_tool[root];
                        if tool & 1 != 0 || (cat == self.p.magic_cat && tool & 2 != 0) { continue; }
                        let key = cat as usize * items + root;
                        if self.group_stamp[key] != self.stamp { self.group_stamp[key] = self.stamp; self.group_winner[key] = -1; self.group_last[key] = -1; self.group_keys[self.group_count] = key as i32; self.group_count += 1; }
                        if self.group_last[key] != r as i32 {
                            self.group_last[key] = r as i32; self.row_grouped[r] = 1;
                            if flags & RF_NEVERSHOW == 0 {
                                let w = self.group_winner[key];
                                if w < 0 { self.group_winner[key] = r as i32; }
                                else {
                                    let wu = w as usize; let (lr, lw) = (self.level(r), self.level(wu));
                                    if lr < lw || (lr == lw && !self.is_primary(wu) && self.p.row_prio[r] < self.p.row_prio[wu]) { self.group_winner[key] = r as i32; }
                                }
                            }
                        }
                        self.row_cand[r] = 1;
                    }
                    if self.root_len == 0 && flags & RF_NOTPROC == 0 {
                        let mut other = self.base_has(input, i);
                        if !other { for q in self.p.item_edge_off[i] as usize..self.p.item_edge_off[i + 1] as usize { let edge = self.p.item_edge[q] as usize; if self.fired[self.p.edge_pub[edge] as usize] != 0 && self.p.edge_flags[edge] & EF_NONSKILL == 0 { other = true; break; } } }
                        if other { self.row_multi[r] = 1; }
                    }
                }
            }
        }
        if input.highest { for r in 0..rows { if self.row_grouped[r] != 0 { self.row_elig[r] = 1; } } }
        else { for k in 0..self.group_count { let w = self.group_winner[self.group_keys[k] as usize]; if w >= 0 { self.row_elig[w as usize] = 1; } } }
        self.frontier.fill(0); self.multi_frontier.fill(0);
        for r in 0..rows { if self.row_elig[r] != 0 && self.p.row_flags[r] & RF_PROCSKILL != 0 && self.p.row_flags[r] & RF_MILESTONE == 0 { let c = self.p.task_cat[self.p.row_task[r] as usize] as usize; let l = self.level(r); if l > self.frontier[c] { self.frontier[c] = l; } } }
        for s in 0..self.p.s { if self.frontier[s] > 0 && self.passive[s] > self.frontier[s] { self.frontier[s] = self.passive[s]; } }
        for r in 0..rows { if self.row_cand[r] != 0 && self.row_cond[r] == 0 && self.row_elig[r] == 0 && self.level(r) <= self.frontier[self.p.task_cat[self.p.row_task[r] as usize] as usize] && self.promotion_deps(r) { self.row_elig[r] = 1; } }
        for r in 0..rows {
            if self.row_elig[r] != 0 && self.p.row_flags[r] & RF_PROCSKILL != 0 && self.p.row_flags[r] & RF_MILESTONE == 0 {
                let t = self.p.row_task[r] as usize; let c = self.p.task_cat[t] as usize;
                let v = self.p.task_level[t].max(if c < self.p.s { self.passive[c] } else { 1 });
                if v > self.multi_frontier[c] { self.multi_frontier[c] = v; }
            }
        }
        for r in 0..rows { let t = self.p.row_task[r] as usize; if self.row_multi[r] != 0 && self.row_elig[r] == 0 && self.p.task_level[t] <= self.multi_frontier[self.p.task_cat[t] as usize] && self.promotion_deps(r) { self.row_elig[r] = 1; } }
        self.next.fill(0); self.next_multi.fill(0);
        for r in 0..rows { let t = self.p.row_task[r] as usize; if self.row_elig[r] != 0 && self.p.task_flags[t] & TF_RECIPE != 0 { self.next[t] = 1; } }
        if input.multi {
            for r in 0..rows {
                let t = self.p.row_task[r] as usize; let c = self.p.task_cat[t] as usize;
                if self.row_cand[r] != 0 && self.row_elig[r] == 0 && self.p.task_flags[t] & TF_RECIPE != 0 && c < self.p.s && self.fired[self.p.trained_gate[c] as usize] != 0 { self.next_multi[t] = 1; }
            }
        }
    }

    fn restart_full_discovery(&mut self, input: &Input) {
        self.stats.restarts += 1;
        self.full = true; self.retained = false;
        self.admitted.fill(0); self.multi_adm.fill(0); self.history.clear();
        self.reset(input);
    }
    #[inline] fn converged(&self) -> bool { self.next == self.admitted && self.next_multi == self.multi_adm }

    /// A transport payload (header[7]) runs the kernel loop; automatic
    /// transport first solves each member's transport-off baseline blob and
    /// derives its facts (core/automatic-transport.mjs baseline evaluation).
    pub fn solve(&mut self, blob: &[u8]) -> Result<&[u8], Error> {
        let at = rd_u32(blob, 28).ok_or(Error::BlobHeader)? as usize;
        if at == 0 { self.solve_one(blob, None)?; return Ok(&self.status); }
        let tk = self.p.tk.clone().ok_or(Error::Payload)?;
        let mut tin = transport::payload(&tk, blob, at, self.p.t)?;
        let mut base_cycle = 0u32;
        let mut base_limit = 0u32;
        let mut base_restarts = 0u32;
        if tin.ctx.automatic {
            for m in 0..tin.baselines.len() {
                let (start, len) = tin.baselines[m]; let base = &blob[start..start + len];
                self.solve_one(base, None)?;
                base_cycle |= self.stats.cycle;
                base_limit |= self.stats.limit;
                base_restarts += self.stats.restarts;
                let input = Input::decode(base, &self.p)?;
                let auto = tk.auto_facts(&self.p, &tin.ctx.members[m].facts, &tin.ctx.members[m].reward, tin.ctx.f2p, &self.fired, &self.levels, input.base_has);
                tin.ctx.members[m].auto = Some(auto);
            }
        }
        let baselines = tin.baselines.len() as u32;
        self.solve_one(blob, Some(Session::new(tk, tin)))?;
        self.stats.baselines = baselines;
        self.stats.cycle |= base_cycle;
        self.stats.limit |= base_limit;
        self.stats.restarts += base_restarts;
        Ok(&self.status)
    }
    /// computeEligibility control flow for one blob .
    fn solve_one(&mut self, blob: &[u8], session: Option<Session>) -> Result<(), Error> {
        let input = Input::decode(blob, &self.p)?;
        self.f2p = input.f2p; self.lock = input.lock;
        self.stats = Stats::default();
        self.session = session;
        self.history.clear(); self.full = false; self.retained = false; self.snap.valid = false;
        self.admitted.fill(0); self.multi_adm.fill(0);
        self.reset(&input);
        let bound = self.recipe_count as i64 + 2;
        let mut done = false;
        let mut pass: i64 = 0;
        while pass <= bound {
            self.stats.rounds += 1;
            self.select(&input);
            if self.converged() {
                if !self.full || self.retained { self.reset(&input); }
                self.select(&input);
                if !self.full && !self.converged() { self.restart_full_discovery(&input); pass = 0; continue; }
                done = true; break;
            }
            let seen_at = self.history.iter().position(|(n, m)| *n == self.next && *m == self.next_multi);
            if let Some(seen_at) = seen_at {
                if !self.full { self.restart_full_discovery(&input); pass = 0; continue; }
                for t in 0..self.p.t { let mut keep = self.next[t]; for h in seen_at..self.history.len() { if keep == 0 { break; } keep = self.history[h].0[t]; } self.admitted[t] = keep; }
                self.multi_adm.fill(0);
                self.stats.cycle = 1; self.stats.noxp_dup = 0; self.reset(&input); done = true; break;
            }
            if pass == bound && !self.full { self.restart_full_discovery(&input); pass = 0; continue; }
            self.history.push((self.next.clone(), self.next_multi.clone()));
            let grows = !self.full && self.next_multi == self.multi_adm && (0..self.p.t).all(|t| self.admitted[t] == 0 || self.next[t] != 0);
            self.admitted.copy_from_slice(&self.next); self.multi_adm.copy_from_slice(&self.next_multi);
            if grows {
                self.stats.resumes += 1; self.retained = true;
                for t in 0..self.p.t { if self.admitted[t] != 0 && self.admitted_gate[t] >= 0 { let g = self.admitted_gate[t]; self.fire(g); } }
                self.propagate();
                self.run_tk();
            } else { self.retained = false; self.reset(&input); }
            pass += 1;
        }
        if !done { self.stats.limit = 1; self.stats.noxp_dup = 0; self.admitted.fill(0); self.multi_adm.fill(0); self.reset(&input); }
        // Status projection: Extra-set winners need validity and obligation.
        self.set_winner.fill(-1);
        for t in 0..self.p.t {
            if self.p.task_flags[t] & TF_EXTRA_SET != 0 && self.fired[self.p.task_valid[t] as usize] != 0 && (self.p.task_obl[t] < 0 || self.on(self.p.task_obl[t])) {
                let set = self.p.task_set[t] as usize; let w = self.set_winner[set];
                if w < 0 || self.p.task_set_prio[t] < self.p.task_set_prio[w as usize] { self.set_winner[set] = t as i32; }
            }
        }
        for t in 0..self.p.t {
            let ready = self.fired[self.p.task_ready[t] as usize] != 0; let valid = self.fired[self.p.task_valid[t] as usize] != 0;
            // Final rows: a valid task reports only membership blockers (task_avail
            // adds completed, membership-allowed tasks to the ready ones).
            let avail = self.fired[self.p.task_avail[t] as usize] != 0;
            let w = if self.p.task_flags[t] & TF_EXTRA_SET != 0 { self.set_winner[self.p.task_set[t] as usize] } else { -1 };
            let outclassed = valid && w >= 0 && w != t as i32; // no winner outclasses nothing
            let obligated = self.p.task_obl[t] < 0 || self.on(self.p.task_obl[t]);
            self.status[t] = (if ready { ST_READY } else { 0 }) | (if valid { ST_VALID } else { 0 }) | (if avail && !outclassed { ST_AVAILABLE } else { 0 }) | (if self.admitted[t] != 0 { ST_ADMITTED } else { 0 }) | (if self.multi_adm[t] != 0 { ST_MULTI } else { 0 }) | (if obligated { ST_OBL } else { 0 });
        }
        self.session = None;
        Ok(())
    }
    /// Fired flag of every gate (diagnostics: levels / access probes).
    pub fn fired(&self) -> &[u8] { &self.fired }
    pub fn levels(&self) -> (&[i32], &[i32]) { (&self.levels, &self.passive) }
    /// Final skill state of the last solve, one entry per pack skill.
    pub fn skills(&self) -> (&[u8], &[f64]) { (&self.trained, &self.xp) }
    /// Final value of every threshold variable (levels, passive levels, points).
    pub fn vars(&self) -> &[f64] { &self.var_val }
}

// ---- wasm32 exports -----------------------------------------------------------
// Single-owner handle API (no static mut): cs_load returns an opaque handle that
// owns the solver, the reusable input buffer and the stats words; cs_drop frees
// it. The pack buffer from cs_alloc is released by the caller with cs_free
// after cs_load (the solver copies what it needs).
#[cfg(target_arch = "wasm32")]
mod wasm {
    use super::*;
    pub struct Handle { solver: Solver, blob: Vec<u8>, stats: [u32; STAT_WORDS], error: i32 }

    #[no_mangle] pub extern "C" fn cs_alloc(len: usize) -> *mut u8 { let mut v = core::mem::ManuallyDrop::new(Vec::<u8>::with_capacity(len.max(8))); v.as_mut_ptr() }
    /// # Safety: ptr/len must come from cs_alloc(len).
    #[no_mangle] pub unsafe extern "C" fn cs_free(ptr: *mut u8, len: usize) { drop(Vec::from_raw_parts(ptr, 0, len.max(8))); }
    /// Parses the pack; returns a handle, or null (see cs_load_error) on failure.
    /// # Safety: ptr/len must describe readable memory.
    #[no_mangle] pub unsafe extern "C" fn cs_load(ptr: *const u8, len: usize, error: *mut i32) -> *mut Handle {
        let bytes = core::slice::from_raw_parts(ptr, len);
        match Pack::parse(bytes) {
            Ok(p) => Box::into_raw(Box::new(Handle { solver: Solver::new(p), blob: Vec::new(), stats: [0; STAT_WORDS], error: 0 })),
            Err(e) => { if !error.is_null() { *error = e.code(); } core::ptr::null_mut() }
        }
    }
    /// # Safety: h must come from cs_load and not be dropped.
    #[no_mangle] pub unsafe extern "C" fn cs_tasks(h: *const Handle) -> i32 { (*h).solver.p.t as i32 }
    /// Reusable, handle-owned input buffer of at least len bytes (no leak on growth).
    /// # Safety: h must come from cs_load.
    #[no_mangle] pub unsafe extern "C" fn cs_input(h: *mut Handle, len: usize) -> *mut u8 { let h = &mut *h; h.blob.resize(len, 0); h.blob.as_mut_ptr() }
    /// Solves the len bytes written to cs_input; returns the status pointer or null (error in cs_error).
    /// # Safety: h must come from cs_load.
    #[no_mangle] pub unsafe extern "C" fn cs_solve(h: *mut Handle, len: usize) -> *const u8 {
        let h = &mut *h;
        let blob = core::mem::take(&mut h.blob);
        let out = match h.solver.solve(&blob[..len.min(blob.len())]) { Ok(status) => { h.error = 0; status.as_ptr() } Err(e) => { h.error = e.code(); core::ptr::null() } };
        h.blob = blob;
        h.stats = h.solver.stats.words();
        out
    }
    /// # Safety: h must come from cs_load.
    #[no_mangle] pub unsafe extern "C" fn cs_error(h: *const Handle) -> i32 { (*h).error }
    /// # Safety: h must come from cs_load.
    #[no_mangle] pub unsafe extern "C" fn cs_stats(h: *const Handle) -> *const u32 { (*h).stats.as_ptr() }
    // O(1) views of the last solve's final state. Each pointer stays valid
    // until the next cs_solve or cs_drop; JS re-reads it after memory growth.
    /// # Safety (all views): h must come from cs_load.
    #[no_mangle] pub unsafe extern "C" fn cs_gates(h: *const Handle) -> i32 { (*h).solver.fired().len() as i32 }
    #[no_mangle] pub unsafe extern "C" fn cs_fired(h: *const Handle) -> *const u8 { (*h).solver.fired().as_ptr() }
    #[no_mangle] pub unsafe extern "C" fn cs_skills(h: *const Handle) -> i32 { (*h).solver.levels().0.len() as i32 }
    #[no_mangle] pub unsafe extern "C" fn cs_levels(h: *const Handle) -> *const i32 { (*h).solver.levels().0.as_ptr() }
    #[no_mangle] pub unsafe extern "C" fn cs_passive(h: *const Handle) -> *const i32 { (*h).solver.levels().1.as_ptr() }
    #[no_mangle] pub unsafe extern "C" fn cs_trained(h: *const Handle) -> *const u8 { (*h).solver.skills().0.as_ptr() }
    #[no_mangle] pub unsafe extern "C" fn cs_xp(h: *const Handle) -> *const f64 { (*h).solver.skills().1.as_ptr() }
    #[no_mangle] pub unsafe extern "C" fn cs_vars(h: *const Handle) -> i32 { (*h).solver.vars().len() as i32 }
    #[no_mangle] pub unsafe extern "C" fn cs_var_val(h: *const Handle) -> *const f64 { (*h).solver.vars().as_ptr() }
    /// # Safety: h must come from cs_load and is invalid afterwards.
    #[no_mangle] pub unsafe extern "C" fn cs_drop(h: *mut Handle) { if !h.is_null() { drop(Box::from_raw(h)); } }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Section dtypes in ABI order (app/tasks/cold-solver/pack-format.mjs SECTIONS).
    const I: u32 = 1; const B: u32 = 2; const F: u32 = 3; const U: u32 = 4;
    const DTYPES: [u32; SECTION_COUNT] = [
        I, B, I, B, B, I, I, I, I, F, I, I, I, U, I, I, F, F, F, I, I, F, I, F, I,
        I, I, I, I, I, F, I, I, I, I, I, I, I, I, F, I, I, I, I, B, I, I, I, I, I, I, I,
        B, I, I, B, B, B, B, I, I, I, I, I, I, I, I, F, I,
    ];
    enum Data { I(Vec<i32>), U(Vec<u32>), F(Vec<f64>), B(Vec<u8>) }
    impl Data {
        fn count(&self) -> usize { match self { Data::I(v) => v.len(), Data::U(v) => v.len(), Data::F(v) => v.len(), Data::B(v) => v.len() } }
        fn bytes(&self) -> Vec<u8> {
            match self {
                Data::I(v) => v.iter().flat_map(|x| x.to_le_bytes()).collect(),
                Data::U(v) => v.iter().flat_map(|x| x.to_le_bytes()).collect(),
                Data::F(v) => v.iter().flat_map(|x| x.to_le_bytes()).collect(),
                Data::B(v) => v.clone(),
            }
        }
    }

    /// One task on two gates (0 = FALSE, 1 = TRUE): READY and VALID are TRUE.
    fn sections() -> Vec<Data> {
        let mut out: Vec<Data> = DTYPES.iter().map(|&d| match d { I => Data::I(vec![]), U => Data::U(vec![]), F => Data::F(vec![]), _ => Data::B(vec![]) }).collect();
        let mut dims = vec![0i32; 25];
        dims[dim::TASKS] = 1; dims[dim::GATES] = 2; dims[dim::SKILLS] = 1; dims[dim::VARS] = 7; dims[dim::CATEGORIES] = 1; dims[dim::CAT_MAGIC] = -1;
        out[sec::DIMS] = Data::I(dims);
        out[sec::G_NEED8] = Data::B(vec![1, 0]); out[sec::PAR_COUNT8] = Data::B(vec![0, 0]);
        out[sec::THR_OFF] = Data::I(vec![0; 8]);
        out[sec::TASK_READY] = Data::I(vec![1]); out[sec::TASK_VALID] = Data::I(vec![1]); out[sec::TASK_AVAIL] = Data::I(vec![1]); out[sec::TASK_FLAGS] = Data::U(vec![0]);
        out[sec::TASK_CAT] = Data::I(vec![0]); out[sec::TASK_LEVEL] = Data::I(vec![0]);
        for k in [sec::TASK_QP, sec::TASK_KUDOS, sec::TASK_CS, sec::TASK_SET_PRIO] { out[k] = Data::F(vec![0.0]); }
        out[sec::XP_OFF] = Data::I(vec![0, 0]); out[sec::TASK_SET] = Data::I(vec![-1]); out[sec::TASK_PRIM_SEL] = Data::I(vec![-1]);
        for k in [sec::CAP_F2P, sec::CAP_MEM, sec::INIT_F2P, sec::INIT_MEM] { out[k] = Data::I(vec![99]); }
        out[sec::TRAINED_GATE] = Data::I(vec![0]); out[sec::EXP_TABLE] = Data::F((0..121).map(|k| (k * 100) as f64).collect());
        for k in [sec::ITEM_EDGE_OFF, sec::ROW_TOK_OFF, sec::TOK_NAME_OFF, sec::ROW_OUT_OFF, sec::ROW_DEP_OFF, sec::ROW_BOOST_OFF] { out[k] = Data::I(vec![0]); }
        out[sec::PROD_IN_OFF] = Data::I(vec![0, 0]); out[sec::TASK_OBL] = Data::I(vec![-1]);
        out
    }
    fn write(sections: &[Data]) -> Vec<u8> {
        let mut b = vec![0u8; 16 + SECTION_COUNT * 16];
        b[0..4].copy_from_slice(&MAGIC.to_le_bytes()); b[4..8].copy_from_slice(&VERSION.to_le_bytes());
        b[8..12].copy_from_slice(&(SECTION_COUNT as u32).to_le_bytes());
        for (k, data) in sections.iter().enumerate() {
            while b.len() % 8 != 0 { b.push(0); }
            let (at, offset) = (16 + k * 16, b.len() as u32);
            b[at..at + 4].copy_from_slice(&DTYPES[k].to_le_bytes());
            b[at + 4..at + 8].copy_from_slice(&(data.count() as u32).to_le_bytes());
            b[at + 8..at + 12].copy_from_slice(&offset.to_le_bytes());
            b.extend(data.bytes());
        }
        b
    }
    /// Header ints padded with zeros to HEADER_INTS (no lock), then the tail.
    fn blob(header: &[i32], tail: &[u8]) -> Vec<u8> {
        let mut b: Vec<u8> = header.iter().chain(std::iter::repeat(&0)).take(HEADER_INTS).flat_map(|x| x.to_le_bytes()).collect();
        b.extend_from_slice(tail); b
    }
    fn err<T>(result: Result<T, Error>) -> Error { match result { Err(e) => e, Ok(_) => panic!("expected an error") } }

    #[test]
    fn minimal_pack_solves_and_marks_the_task_valid() {
        let mut solver = Solver::new(Pack::parse(&write(&sections())).expect("minimal pack"));
        let status = solver.solve(&blob(&[0; HEADER_INTS], &[])).expect("empty blob").to_vec();
        assert_eq!(status.len(), 1);
        assert_ne!(status[0] & ST_VALID, 0);
        assert_ne!(status[0] & ST_READY, 0);
    }

    #[test]
    fn malformed_packs_are_rejected_with_codes() {
        let good = write(&sections());
        assert_eq!(err(Pack::parse(&[])), Error::Header);
        assert_eq!(err(Pack::parse(&[0xff; 64])), Error::Header);
        let mut version = good.clone(); version[4] = 9;
        assert_eq!(err(Pack::parse(&version)), Error::Header);
        let mut count = good.clone(); count[8] = 3;
        assert_eq!(err(Pack::parse(&count)), Error::SectionCount);
        assert_eq!(err(Pack::parse(&good[..100])), Error::SectionCount);
        assert_eq!(err(Pack::parse(&good[..good.len() - 8])), Error::SectionBounds);
        let mut dtype = good.clone(); dtype[16] = 2;   // dims declared as u8
        assert_eq!(err(Pack::parse(&dtype)), Error::SectionType);
        let mut s = sections(); s[sec::TASK_READY] = Data::I(vec![7]);   // gate out of range
        assert_eq!(err(Pack::parse(&write(&s))), Error::Index);
        let mut s = sections(); s[sec::XP_OFF] = Data::I(vec![0, 1]);    // CSR end past xpSkill
        assert_eq!(err(Pack::parse(&write(&s))), Error::Csr);
        let mut s = sections(); s[sec::TASK_CAT] = Data::I(vec![]);      // per-task length
        assert_eq!(err(Pack::parse(&write(&s))), Error::Length);
        let mut s = sections(); if let Data::I(d) = &mut s[sec::DIMS] { d[dim::VARS] = 8; }
        assert_eq!(err(Pack::parse(&write(&s))), Error::Dims);
        let mut s = sections(); s[sec::TK_F] = Data::F(vec![1.0]);         // transport floats without tables
        assert_eq!(err(Pack::parse(&write(&s))), Error::Transport);
    }

    #[test]
    fn malformed_blobs_are_rejected_with_codes() {
        let mut solver = Solver::new(Pack::parse(&write(&sections())).unwrap());
        assert_eq!(err(solver.solve(&[0; 12])), Error::BlobHeader);
        assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, -1, 0, 0, 0, 0], &[]))), Error::BlobHeader);
        assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, 0, 3, 0, 0, 0], &[0; 3]))), Error::BlobHeader);   // literal count differs
        assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, 2, 0, 0, 0, 0], &[0; 4]))), Error::BlobBounds);  // fire list truncated
        assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, 1, 0, 0, 0, 0], &9i32.to_le_bytes()))), Error::BlobIndex);
        assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, 0, 0, 0, 64, 0], &[]))), Error::Payload);         // transport payload, pack has no tables
        assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, 0, 0, 0, 0, 2], &[0; 8]))), Error::BlobHeader);   // passive count is not the skill count
        assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, 0, 0, 0, 0, -1], &[]))), Error::BlobHeader);
        assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, 0, 0, 0, 0, 1], &[]))), Error::BlobBounds);       // passive block truncated
        assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, 0, 0, 0, 0, 1], &0i32.to_le_bytes()))), Error::BlobIndex);   // level below 1
        assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, 0, 0, 0, 0, 1], &1001i32.to_le_bytes()))), Error::BlobIndex);
        // The solver stays usable after a rejected input.
        assert!(solver.solve(&blob(&[0; HEADER_INTS], &[])).is_ok());
    }

    #[test]
    fn bound_passive_levels_replace_the_pack_initial_levels() {
        let mut solver = Solver::new(Pack::parse(&write(&sections())).unwrap());
        solver.solve(&blob(&[0, 0, 0, 0, 0, 0, 0, 0, 1], &42i32.to_le_bytes())).unwrap();
        assert_eq!(solver.levels().1, &[42]);
        // No passive block: the pack's initial level (and a fresh snapshot).
        solver.solve(&blob(&[0; HEADER_INTS], &[])).unwrap();
        assert_eq!(solver.levels().1, &[99]);
    }

    /// One processing recipe row whose task is never ready; gate 2 is its
    /// COMPLETED literal and its final availability.
    fn completed_row_sections(kind: i32, arg: i32) -> Vec<Data> {
        let mut s = sections();
        if let Data::I(d) = &mut s[sec::DIMS] { d[dim::GATES] = 3; d[dim::ROWS] = 1; }
        s[sec::G_NEED8] = Data::B(vec![1, 0, 1]); s[sec::PAR_COUNT8] = Data::B(vec![0, 0, 0]);
        s[sec::LIT_GATE] = Data::I(vec![2]); s[sec::LIT_KIND] = Data::I(vec![kind]); s[sec::LIT_ARG] = Data::I(vec![arg]);
        s[sec::TASK_READY] = Data::I(vec![0]); s[sec::TASK_VALID] = Data::I(vec![2]); s[sec::TASK_AVAIL] = Data::I(vec![2]);
        s[sec::TASK_FLAGS] = Data::U(vec![TF_RECIPE | TF_PROC_ROW]);
        s[sec::ROW_TASK] = Data::I(vec![0]); s[sec::ROW_FLAGS] = Data::I(vec![RF_RECIPE]); s[sec::ROW_PRIO] = Data::F(vec![0.0]);
        for k in [sec::ROW_TOK_OFF, sec::ROW_OUT_OFF, sec::ROW_DEP_OFF, sec::ROW_BOOST_OFF] { s[k] = Data::I(vec![0, 0]); }
        s
    }

    #[test]
    fn a_completed_row_is_admitted_and_available_without_readiness() {
        let mut solver = Solver::new(Pack::parse(&write(&completed_row_sections(LK_COMPLETED, 0))).unwrap());
        let header = [0, 0, 0, 0, 0, 1, 0, 0, 0];
        let done = solver.solve(&blob(&header, &[1])).unwrap().to_vec();
        assert_eq!(done[0] & (ST_READY | ST_VALID | ST_AVAILABLE | ST_ADMITTED), ST_VALID | ST_AVAILABLE | ST_ADMITTED);
        let open = solver.solve(&blob(&header, &[0])).unwrap().to_vec();
        assert_eq!(open[0] & (ST_VALID | ST_AVAILABLE | ST_ADMITTED), 0);
        // Boolean literal/base bytes must be strictly 0 or 1.
        assert_eq!(err(solver.solve(&blob(&header, &[2]))), Error::BlobIndex);
    }

    #[test]
    fn the_obligation_bit_follows_the_task_obligation_gate() {
        for (obl, expected) in [(-1, ST_OBL), (0, 0), (1, ST_OBL)] {
            let mut s = sections(); s[sec::TASK_OBL] = Data::I(vec![obl]);
            let mut solver = Solver::new(Pack::parse(&write(&s)).unwrap());
            let status = solver.solve(&blob(&[0; HEADER_INTS], &[])).unwrap().to_vec();
            assert_eq!(status[0] & ST_OBL, expected, "taskObl {obl}");
            assert_eq!(solver.stats.noxp_dup, 0);
        }
        // The final-state views cover every gate, skill and threshold variable.
        let mut solver = Solver::new(Pack::parse(&write(&sections())).unwrap());
        solver.solve(&blob(&[0; HEADER_INTS], &[])).unwrap();
        assert_eq!(solver.fired(), &[0, 1]);
        assert_eq!((solver.skills().0.len(), solver.skills().1.len(), solver.vars().len()), (1, 1, 7));
    }

    /// One ready NoXp recipe row producing item 0 (no ingredients).
    fn noxp_sections() -> Vec<Data> {
        let mut s = completed_row_sections(LK_COMPLETED, 0);
        if let Data::I(d) = &mut s[sec::DIMS] { d[dim::ITEMS] = 1; }
        s[sec::TASK_READY] = Data::I(vec![1]); s[sec::TASK_VALID] = Data::I(vec![1]); s[sec::TASK_AVAIL] = Data::I(vec![1]);
        s[sec::ROW_FLAGS] = Data::I(vec![RF_RECIPE | RF_NOXP]);
        s[sec::ROW_OUT_OFF] = Data::I(vec![0, 1]); s[sec::ROW_OUT] = Data::I(vec![0]);
        s[sec::ITEM_EDGE_OFF] = Data::I(vec![0, 0]); s[sec::ITEM_TOOL] = Data::B(vec![0]); s[sec::ITEM_BASE] = Data::I(vec![-1]);
        s
    }

    #[test]
    fn a_noxp_duplicate_output_exclusion_is_reported() {
        let mut solver = Solver::new(Pack::parse(&write(&noxp_sections())).expect("noxp pack"));
        let header = [0, 0, 0, 0, 0, 1, 1, 0, 0];
        // Item 0 already has an independent base source: the recipe is excluded.
        solver.solve(&blob(&header, &[0, 1])).unwrap();
        assert_eq!(solver.stats.noxp_dup, 1);
        assert_eq!(solver.stats.words()[STAT_WORDS - 1], 1);
        // No other source: nothing is excluded, and the flag resets per solve.
        solver.solve(&blob(&header, &[0, 0])).unwrap();
        assert_eq!(solver.stats.noxp_dup, 0);
    }

    #[test]
    fn a_cycle_exit_clears_noxp_dup_after_terminal_reset() {
        // Two ready NoXp recipes producing item 0 with no base source oscillate
        // between both admitted and neither admitted, terminating via cycle exit.
        let mut s = sections();
        if let Data::I(d) = &mut s[sec::DIMS] {
            d[dim::TASKS] = 2; d[dim::GATES] = 4; d[dim::ITEMS] = 1; d[dim::ROWS] = 2;
        }
        // Gates: 0=FALSE, 1=TRUE, 2=ADMITTED(0), 3=ADMITTED(1)
        s[sec::G_NEED8] = Data::B(vec![1, 0, 1, 1]);
        s[sec::PAR_COUNT8] = Data::B(vec![0, 0, 0, 0]);
        s[sec::LIT_GATE] = Data::I(vec![2, 3]);
        s[sec::LIT_KIND] = Data::I(vec![LK_ADMITTED, LK_ADMITTED]);
        s[sec::LIT_ARG] = Data::I(vec![0, 1]);
        s[sec::TASK_READY] = Data::I(vec![1, 1]);
        s[sec::TASK_VALID] = Data::I(vec![1, 1]);
        s[sec::TASK_AVAIL] = Data::I(vec![1, 1]);
        s[sec::TASK_FLAGS] = Data::U(vec![TF_RECIPE, TF_RECIPE]);
        s[sec::TASK_CAT] = Data::I(vec![0, 0]);
        s[sec::TASK_LEVEL] = Data::I(vec![1, 1]);
        s[sec::TASK_QP] = Data::F(vec![0.0, 0.0]);
        s[sec::TASK_KUDOS] = Data::F(vec![0.0, 0.0]);
        s[sec::TASK_CS] = Data::F(vec![0.0, 0.0]);
        s[sec::TASK_SET_PRIO] = Data::F(vec![0.0, 0.0]);
        s[sec::TASK_SET] = Data::I(vec![-1, -1]);
        s[sec::TASK_PRIM_SEL] = Data::I(vec![-1, -1]);
        s[sec::TASK_OBL] = Data::I(vec![-1, -1]);
        s[sec::XP_OFF] = Data::I(vec![0, 0, 0]);
        s[sec::ITEM_TOOL] = Data::B(vec![0]);
        s[sec::ITEM_BASE] = Data::I(vec![-1]);
        s[sec::ITEM_EDGE_OFF] = Data::I(vec![0, 2]);
        s[sec::ITEM_EDGE] = Data::I(vec![0, 1]);
        s[sec::EDGE_PUB] = Data::I(vec![2, 3]);
        s[sec::EDGE_MULTI_PUB] = Data::I(vec![-1, -1]);
        s[sec::EDGE_TASK] = Data::I(vec![0, 1]);
        s[sec::EDGE_FLAGS] = Data::B(vec![0, 0]);
        s[sec::ROW_TASK] = Data::I(vec![0, 1]);
        s[sec::ROW_FLAGS] = Data::I(vec![RF_RECIPE | RF_NOXP | RF_DASH, RF_RECIPE | RF_NOXP | RF_DASH]);
        s[sec::ROW_PRIO] = Data::F(vec![0.0, 0.0]);
        s[sec::ROW_TOK_OFF] = Data::I(vec![0, 0, 0]);
        s[sec::ROW_OUT_OFF] = Data::I(vec![0, 1, 2]);
        s[sec::ROW_OUT] = Data::I(vec![0, 0]);
        s[sec::ROW_DEP_OFF] = Data::I(vec![0, 0, 0]);
        s[sec::ROW_BOOST_OFF] = Data::I(vec![0, 0, 0]);
        s[sec::PROD_IN_OFF] = Data::I(vec![0, 0, 0]);
        let mut solver = Solver::new(Pack::parse(&write(&s)).expect("cycle pack"));
        solver.solve(&blob(&[0, 0, 0, 0, 0, 2, 1, 0, 0], &[0, 0, 0])).unwrap();
        assert_eq!(solver.stats.cycle, 1);
        assert_eq!(solver.stats.noxp_dup, 0);
    }

    #[test]
    fn section_offsets_inside_header_or_overlapping_are_rejected() {
        let mut bytes = write(&sections());
        let at = 16 + sec::TASK_AVAIL * 16;
        bytes[at + 8..at + 12].copy_from_slice(&12u32.to_le_bytes());
        assert_eq!(err(Pack::parse(&bytes)), Error::SectionBounds);

        let mut overlap = write(&sections());
        let first_off = rd_u32(&overlap, 16 + sec::DIMS * 16 + 8).unwrap();
        let next_at = 16 + sec::G_NEED8 * 16;
        overlap[next_at + 8..next_at + 12].copy_from_slice(&first_off.to_le_bytes());
        assert_eq!(err(Pack::parse(&overlap)), Error::SectionBounds);
    }

    /// Gate 1 (TRUE) trains skill 0; gate 2 (a literal) releases its lock.
    fn lock_sections(release_fx: i32) -> Vec<Data> {
        let mut s = sections();
        if let Data::I(d) = &mut s[sec::DIMS] { d[dim::GATES] = 3; }
        s[sec::G_NEED8] = Data::B(vec![1, 0, 1]); s[sec::PAR_COUNT8] = Data::B(vec![0, 0, 0]);
        s[sec::EFF_PAIRS] = Data::I(vec![1, (FX_TRAINED << 24) as i32, 2, release_fx]);
        s[sec::LIT_GATE] = Data::I(vec![2]); s[sec::LIT_KIND] = Data::I(vec![28]); s[sec::LIT_ARG] = Data::I(vec![0]);
        s
    }

    #[test]
    fn a_skill_lock_caps_the_skill_until_its_release_gate_fires() {
        let mut solver = Solver::new(Pack::parse(&write(&lock_sections((FX_RELEASE << 24) as i32))).expect("lock pack"));
        let tail = |passive: i32, lit: u8| { let mut t = passive.to_le_bytes().to_vec(); t.push(lit); t };
        // Locked at 30 (cap 99): the passive level starts at the lock and the trained level stops there.
        solver.solve(&blob(&[0, 0, 0, 0, 0, 1, 0, 0, 1, 30, 0, 40], &tail(30, 0))).unwrap();
        assert_eq!((solver.levels().0, solver.levels().1), (&[30][..], &[30][..]));
        // Released: the cap lifts and the passive level rises to the release level.
        solver.solve(&blob(&[0, 0, 0, 0, 0, 1, 0, 0, 1, 30, 0, 40], &tail(30, 1))).unwrap();
        assert_eq!((solver.levels().0, solver.levels().1), (&[99][..], &[40][..]));
        // An observed level below the lock: the release level is the lock itself.
        solver.solve(&blob(&[0, 0, 0, 0, 0, 1, 0, 0, 1, 30, 0, 30], &tail(30, 1))).unwrap();
        assert_eq!((solver.levels().0, solver.levels().1), (&[99][..], &[30][..]));
        // Without a lock the release gate changes nothing.
        solver.solve(&blob(&[0, 0, 0, 0, 0, 1, 0, 0, 1], &tail(5, 1))).unwrap();
        assert_eq!((solver.levels().0, solver.levels().1), (&[99][..], &[5][..]));
        // Malformed locks: stray fields, no passive block, level, skill or release level out of range.
        for header in [[0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1, 0], [0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 0, 5], [0, 0, 0, 0, 0, 1, 0, 0, 1, 121, 0, 5],
            [0, 0, 0, 0, 0, 1, 0, 0, 1, 30, 1, 5], [0, 0, 0, 0, 0, 1, 0, 0, 1, 30, 0, 0], [0, 0, 0, 0, 0, 1, 0, 0, 1, -1, 0, 5]] {
            assert_eq!(err(solver.solve(&blob(&header, &tail(30, 0)))), Error::BlobHeader, "header {header:?}");
        }
        assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, 0, 1, 0, 0, 0, 30, 0, 5], &[0]))), Error::BlobHeader);
        // Contradictory locks (lock, passive, release) under cap 99: the passive level
        // is not min(lock, cap), or the release level is below it or above the cap.
        for (lock, passive, release) in [(10, 50, 5), (10, 5, 3), (10, 5, 50), (10, 50, 50), (10, 10, 5), (10, 10, 100), (10, 1, 10)] {
            assert_eq!(err(solver.solve(&blob(&[0, 0, 0, 0, 0, 1, 0, 0, 1, lock, 0, release], &tail(passive, 0)))), Error::BlobHeader,
                "lock {lock}, passive {passive}, release {release}");
        }
        assert!(solver.solve(&blob(&[0, 0, 0, 0, 0, 1, 0, 0, 1, 10, 0, 99], &tail(10, 0))).is_ok());
        // An F2P cap below the lock: the passive and release levels are both the cap.
        let mut f2p = lock_sections((FX_RELEASE << 24) as i32); f2p[sec::CAP_F2P] = Data::I(vec![5]);
        let mut solver = Solver::new(Pack::parse(&write(&f2p)).expect("f2p lock pack"));
        solver.solve(&blob(&[1, 0, 0, 0, 0, 1, 0, 0, 1, 10, 0, 5], &tail(5, 1))).unwrap();
        assert_eq!((solver.levels().0, solver.levels().1), (&[5][..], &[5][..]));
        for (passive, release) in [(10, 10), (5, 10), (4, 5), (5, 4)] {
            assert_eq!(err(solver.solve(&blob(&[1, 0, 0, 0, 0, 1, 0, 0, 1, 10, 0, release], &tail(passive, 0)))), Error::BlobHeader,
                "F2P passive {passive}, release {release}");
        }
        // The same blob in Members mode (cap 99) holds at the lock.
        assert!(solver.solve(&blob(&[0, 0, 0, 0, 0, 1, 0, 0, 1, 10, 0, 10], &tail(10, 0))).is_ok());
        // Effects: kind 0, an unknown kind and an out-of-range release skill are rejected.
        for fx in [0, 4 << 24, (FX_RELEASE << 24) as i32 | 1] {
            assert_eq!(err(Pack::parse(&write(&lock_sections(fx)))), Error::Index, "effect {fx}");
        }
    }

    #[test]
    fn personal_literal_arguments_are_validated() {
        for (kind, arg) in [(LK_COMPLETED, 1), (LK_COMPLETED, -1), (LK_PERSONAL, 1), (LK_RECORDED, -1)] {
            assert_eq!(err(Pack::parse(&write(&completed_row_sections(kind, arg)))), Error::Index, "kind {kind} arg {arg}");
        }
        assert!(Pack::parse(&write(&completed_row_sections(LK_PERSONAL, 0))).is_ok());
        assert!(Pack::parse(&write(&completed_row_sections(LK_RECORDED, 5))).is_ok());
        let mut s = sections(); s[sec::TASK_AVAIL] = Data::I(vec![7]);   // gate out of range
        assert_eq!(err(Pack::parse(&write(&s))), Error::Index);
    }
}
