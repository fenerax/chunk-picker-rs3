// Binary flat-pack layout shared by pack-compiler.mjs, state-bind.mjs and the
// Rust solver (rust/cold-solver/src/lib.rs mirrors SECTIONS by index; SECTION_COUNT there).
//
// File = header + section table + 8-byte-aligned little-endian typed arrays.
//   header: u32 magic 'CSPK', u32 version, u32 sectionCount, u32 reserved
//   table:  per section u32 dtype, u32 count, u32 byteOffset, u32 reserved
// dtype: 1 = i32, 2 = u8, 3 = f64, 4 = u32
export const MAGIC = 0x4b505343; // 'CSPK'
export const VERSION = 4;   // 2: compact gate-graph encoding; 3: personal-progress literals; 4: skill-lock release effect
export const I32 = 1, U8 = 2, F64 = 3, U32 = 4;

// Order is the ABI. Append only; Rust indexes by position.
export const SECTIONS = [
  ['dims', I32],            // see DIMS
  // Gate graph (monotone AND / OR / k-of-n with Dowling–Gallier counters),
  // stored compactly and decoded at load into gNeed / gEffect / parOff / par
  // (Int32, G / G / G + 1 / edges; see encodeGraph / decodeGraph):
  ['gNeed8', U8],           // k for each gate (0 = fires at reset); 255 = see bigNeed
  ['effPairs', I32],        // (gate, effect) pairs: (1<<24)|task = VALID side effect; (2<<24)|skill = TRAINED; (3<<24)|skill = release the blob's skill lock
  ['parCount8', U8],        // parents per child gate; 255 = see bigCount
  ['parVarint', U8],        // per child, ascending parents: zigzag LEB128 (first - child), then LEB128 gaps
  // Static literals (bound once per solve from rules/access/round inputs).
  ['litGate', I32], ['litKind', I32], ['litArg', I32],
  // Threshold literals over numeric vars (levels[S], passive[S], points[5]).
  ['thrOff', I32], ['thrVal', F64], ['thrGate', I32],
  // Tasks (compiled order).
  ['taskReady', I32], ['taskValid', I32], ['taskFlags', U32], ['taskCat', I32], ['taskLevel', I32],
  ['taskQP', F64], ['taskKudos', F64], ['taskCS', F64],
  ['xpOff', I32], ['xpSkill', I32], ['xpAmt', F64],
  ['taskSet', I32], ['taskSetPrio', F64], ['taskPrimSel', I32],
  // Skills.
  ['capF2P', I32], ['capMem', I32], ['initF2P', I32], ['initMem', I32], ['trainedGate', I32], ['expTable', F64],
  // Items.
  ['itemGate', I32],        // I * ITEM_VARIANTS
  ['itemEdgeOff', I32], ['itemEdge', I32],
  ['edgeTask', I32], ['edgePub', I32], ['edgeFlags', I32],
  // Processing selection rows (processingRowsForDiscovery, compiled order).
  ['rowTask', I32], ['rowFlags', I32], ['rowPrio', F64],
  ['rowTokOff', I32], ['tokCount', I32], ['tokNameOff', I32], ['tokItem', I32], ['tokTool', U8], ['tokOrd', I32],
  ['rowOutOff', I32], ['rowOut', I32], ['rowDepOff', I32], ['rowDep', I32],
  ['prodInOff', I32], ['prodIn', I32],
  // Census-only access graph (legacy reverse edges) and names.
  ['accNodeKind', U8], ['accEdgeOff', I32], ['accEdgeTo', I32], ['accEdgeVia', U8], ['accEdgeGated', U8],
  ['names', U8],            // UTF-8 JSON name tables (bench binding only)
  ['itemTool', U8],         // bit0 codeItems.tools, bit1 codeItems.magicTools
  // Raw-state access (sections 59..62).
  ['itemBase', I32],        // per item: -1 or gate whose firing means "has a base source" (OR with blob baseHas)
  ['taskObl', I32],         // per task: -1 or Extra-set obligation gate (own access / own item origin)
  ['rowBoostOff', I32],     // CSR row -> (gate, amount) pairs (Boosting: level = max(1, level - best fired amount))
  ['rowBoost', I32],
  // Automatic transport (section 63).
  ['edgeMultiPub', I32],    // per edge: -1 or the Multi Step publication gate (READY && MULTI_ADMITTED && mode && output gate)
  ['bigNeed', I32],         // (gate, need) pairs for gNeed8 == 255
  ['bigCount', I32],        // (gate, count) pairs for parCount8 == 255
  // Transport (sections 66-67): transport-pack.mjs stream (kernel tables + gate bindings).
  ['tkI', I32], ['tkF', F64],
  // Personal progress (section 68).
  ['taskAvail', I32],       // per task: final-status availability before outclassing (ready OR completed and membership-allowed)
];
// Decoded (in-memory) graph sections; writePack accepts these and encodes them.
export const GRAPH_SECTIONS = ['gNeed', 'gEffect', 'parOff', 'par'];
// Solver input blob header (state-bind.mjs writes, solvers read): f2p,
// Highest Level, Multi Step, Farming Primary, fire count, lits, items,
// transport payload offset, passive count (0 or skills), then the focused
// member's skill lock: level (0 = none), skill, and the passive level its
// release raises to before the cap (a lock needs the passive block). The fire
// list and then the bound initial passive levels (Int32, skill order) follow it.
export const HEADER_INTS = 12;
export const SECTION_INDEX = Object.fromEntries(SECTIONS.map(([name], i) => [name, i]));

export const DIMS = ['tasks', 'items', 'gates', 'skills', 'locations', 'entities', 'clues', 'triples', 'rules', 'probs',
  'rows', 'edges', 'lits', 'vars', 'categories', 'ruleWield', 'ruleRareDrop', 'ruleHighest', 'ruleMulti', 'ruleFarming',
  'skillCombat', 'skillRanged', 'accNodes', 'accEdges', 'catMagic'];
export const DIM = Object.fromEntries(DIMS.map((name, i) => [name, i]));

// Item gate variants. NC = crafted-excluding (no PROCESSING task source);
// NS = NonShop witness; PRIM = primary-source witness. Channel / AllowedSources
// witnesses are per-(item, arg) watcher gates listed in names.watchers.
export const ITEM_VARIANTS = 5;
export const IV = { ORD: 0, NC: 1, NS_ORD: 2, NS_NC: 3, PRIM: 4 };

// Literal kinds (evaluated at bind time).
export const LK = { FALSE: 0, TRUE: 1, SECTION: 2, BASE: 3, AREA: 4, POSSIBLE_AREA: 5, NOT_BLOCKED_AREA: 6,
  OBJECT: 7, NPC: 8, MONSTER: 9, SHOP: 10, ANY_MONSTER: 11, CLUE: 12, ENTITY_AT: 13, RULE: 14, NOT_RULE: 15,
  MODE: 16, ADMITTED: 17, RARE_CUT: 18, PRIM_CUT: 19, MULTI_ADMITTED: 20,
  // Raw-state kinds: CLAIM arg = memberSlot * bases + baseIndex (names.bases);
  // SHARED arg 0 = access is shared, 1 = not shared; RAWRULE arg -> names.rawRules
  // [name, value, negate] = (rules[name] === value) XOR negate.
  CLAIM: 21, SHARED: 22, RAWRULE: 23,
  // TRANSPORT arg 0 = access.transport off, 1 = on.
  TRANSPORT: 24,
  // Focused member's personal progress (state-bind.mjs personalBinder):
  // COMPLETED arg = task order: completedTask(task) (recorded, supported).
  // PERSONAL arg = task order: not backlogged, and no personal quest-progress,
  // personal-alternative or completed-dependency blocker.
  // RECORDED arg -> names.recorded: a membership-allowed personal obtain record.
  COMPLETED: 25, PERSONAL: 26, RECORDED: 27,
  // Personal controls: CONTROL arg -> names.controls descriptor [kind, ...]
  // (state-bind.mjs controlValues): boss gate unlocks and levels, source
  // backlogs, section and area overrides, Slayer lock and level caps.
  CONTROL: 28 };
// Solver-owned literal kinds (never bound): the processing round loop fires them.
export const solverOwned = kind => kind === LK.ADMITTED || kind === LK.MULTI_ADMITTED;

// Numeric vars: levels 0..S-1, passive S..2S-1, points 2S..2S+4.
export const POINTS = ['QuestPointsNeeded', 'KudosNeeded', 'CombatScoreNeeded', 'TotalLevelNeeded', 'TotalVirtualLevelNeeded'];

// taskFlags bits.
export const TF = { RECIPE: 1, EXTRA_SET: 2, PROC_ROW: 4 };
// rowFlags bits.
export const RF = { RECIPE: 1, SOURCE: 2, NOXP: 4, DASH: 8, NEVERSHOW: 16, MILESTONE: 32, NOTPROC: 64, PRIMARY: 128, PROCSKILL: 256 };
// edgeFlags bits.
export const EF = { REWARD: 1, EXPNS: 2, FARM_NOTOKEN: 4, PROCSKILL: 8, NONSKILL: 16 };

const SIZES = { [I32]: 4, [U8]: 1, [F64]: 8, [U32]: 4 };
const CTORS = { [I32]: Int32Array, [U8]: Uint8Array, [F64]: Float64Array, [U32]: Uint32Array };

/** Int32 gNeed / gEffect / parOff / par -> the compact sections. */
export function encodeGraph({ gNeed, gEffect, parOff, par }) {
  const G = gNeed.length;
  const gNeed8 = new Uint8Array(G), bigNeed = [], effPairs = [], parCount8 = new Uint8Array(G), bigCount = [];
  const bytes = new Uint8Array(par.length * 5 + 16); let n = 0;
  const leb = v => { while (v >= 0x80) { bytes[n++] = (v & 0x7f) | 0x80; v >>>= 7; } bytes[n++] = v; };
  for (let g = 0; g < G; g++) {
    if (gNeed[g] < 0) throw new Error(`pack: gate ${g} has negative need`);
    if (gNeed[g] >= 255) { gNeed8[g] = 255; bigNeed.push(g, gNeed[g]); } else gNeed8[g] = gNeed[g];
    if (gEffect[g] >= 0) effPairs.push(g, gEffect[g]);
    const start = parOff[g], end = parOff[g + 1], count = end - start;
    if (count >= 255) { parCount8[g] = 255; bigCount.push(g, count); } else parCount8[g] = count;
    const list = Array.from(par.subarray(start, end)).sort((a, b) => a - b);
    for (let k = 0; k < list.length; k++) {
      if (k === 0) { const d = list[0] - g; leb(d >= 0 ? 2 * d : -2 * d - 1); } else leb(list[k] - list[k - 1]);
    }
  }
  return { gNeed8, effPairs: new Int32Array(effPairs), parCount8, parVarint: bytes.slice(0, n), bigNeed: new Int32Array(bigNeed), bigCount: new Int32Array(bigCount) };
}

/** The compact sections -> Int32 gNeed / gEffect / parOff / par (throws on malformed input). */
export function decodeGraph({ gNeed8, effPairs, parCount8, parVarint, bigNeed, bigCount }, G) {
  if (gNeed8.length !== G || parCount8.length !== G || effPairs.length % 2 || bigNeed.length % 2 || bigCount.length % 2) throw new Error('pack: graph section lengths');
  const gNeed = new Int32Array(G), gEffect = new Int32Array(G).fill(-1), parOff = new Int32Array(G + 1);
  for (let g = 0; g < G; g++) gNeed[g] = gNeed8[g];
  for (let k = 0; k < bigNeed.length; k += 2) { const g = bigNeed[k]; if (!(g >= 0 && g < G) || gNeed8[g] !== 255) throw new Error('pack: bigNeed'); gNeed[g] = bigNeed[k + 1]; }
  for (let k = 0; k < effPairs.length; k += 2) { const g = effPairs[k]; if (!(g >= 0 && g < G)) throw new Error('pack: effPairs'); gEffect[g] = effPairs[k + 1]; }
  for (let g = 0; g < G; g++) parOff[g + 1] = parCount8[g];
  for (let k = 0; k < bigCount.length; k += 2) { const g = bigCount[k]; if (!(g >= 0 && g < G) || parCount8[g] !== 255) throw new Error('pack: bigCount'); parOff[g + 1] = bigCount[k + 1]; }
  for (let g = 0; g < G; g++) parOff[g + 1] += parOff[g];
  const par = new Int32Array(parOff[G]), N = parVarint.length;
  let at = 0;
  const leb = () => { let v = 0, shift = 0, b; do { if (at >= N || shift > 28) throw new Error('pack: parVarint'); b = parVarint[at++]; v += (b & 0x7f) * 2 ** shift; shift += 7; } while (b & 0x80); return v; };
  for (let g = 0; g < G; g++) {
    let prev = 0;
    for (let k = parOff[g], end = parOff[g + 1]; k < end; k++) {
      const v = leb(), p = k === parOff[g] ? g + (v % 2 ? -(v + 1) / 2 : v / 2) : prev + v;
      if (!(p >= 0 && p < G)) throw new Error('pack: parent index');
      par[k] = prev = p;
    }
  }
  if (at !== N) throw new Error('pack: parVarint trailing bytes');
  return { gNeed, gEffect, parOff, par };
}

export function writePack(input) {
  const sections = GRAPH_SECTIONS.every(name => input[name]) ? { ...input, ...encodeGraph(input) } : input;
  const header = 16, table = SECTIONS.length * 16;
  let offset = header + table;
  const layout = SECTIONS.map(([name, dtype]) => {
    const value = sections[name];
    if (!value) throw new Error(`pack: missing section ${name}`);
    if (!(value instanceof CTORS[dtype])) throw new Error(`pack: section ${name} has wrong type`);
    offset = (offset + 7) & ~7;
    const entry = { name, dtype, count: value.length, offset, value };
    offset += value.byteLength;
    return entry;
  });
  const bytes = new Uint8Array((offset + 7) & ~7);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, MAGIC, true); view.setUint32(4, VERSION, true); view.setUint32(8, SECTIONS.length, true);
  layout.forEach((entry, i) => {
    const at = header + i * 16;
    view.setUint32(at, entry.dtype, true); view.setUint32(at + 4, entry.count, true); view.setUint32(at + 8, entry.offset, true);
    bytes.set(new Uint8Array(entry.value.buffer, entry.value.byteOffset, entry.value.byteLength), entry.offset);
  });
  return { bytes, layout: layout.map(({ name, count, offset, value }) => ({ name, count, offset, bytes: value.byteLength })) };
}

/** Zero-copy view of every section (requires an 8-byte aligned buffer). */
export function readPack(bytes) {
  const buffer = bytes.buffer, base = bytes.byteOffset;
  if (base % 8) throw new Error('pack: buffer must be 8-byte aligned');
  const view = new DataView(buffer, base, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== VERSION) throw new Error('pack: bad header');
  const count = view.getUint32(8, true);
  if (count !== SECTIONS.length) throw new Error('pack: section count mismatch');
  const pack = {};
  SECTIONS.forEach(([name, dtype], i) => {
    const at = 16 + i * 16;
    if (view.getUint32(at, true) !== dtype) throw new Error(`pack: dtype mismatch ${name}`);
    const n = view.getUint32(at + 4, true), offset = view.getUint32(at + 8, true);
    pack[name] = new CTORS[dtype](buffer, base + offset, n);
  });
  pack.dim = Object.fromEntries(DIMS.map((name, i) => [name, pack.dims[i]]));
  Object.assign(pack, decodeGraph(pack, pack.dim.gates));
  return pack;
}

export const sectionBytes = (dtype, count) => SIZES[dtype] * count;
