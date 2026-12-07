// Processing-closure solver for one compiled engine variant. The pack compiler
// turns the variant's own prepared task tables into a flat gate-graph pack;
// the Rust solver (rust/cold-solver, prebuilt as cold-solver.wasm next to this
// file) runs computeEligibility's discovery rounds over it and returns the
// admitted and Multi Step recipe sets. The engine then runs its ordinary final
// pass with those sets and accepts them only if that pass reproduces them.
//
// Everything here fails closed: a missing or malformed module, a pack the
// module rejects, an out-of-scope state or a trap returns null and the engine
// keeps its JS discovery.
//
// Compiling a pack takes seconds, so compiled packs are cached (pack-cache
// entries below, stored by the worker in the persistent warm store) and
// RS3_WASM_SOLVER selects the mode:
//   '0'    off: never compile, load or propose;
//   '1'    force: load a cached pack or compile it synchronously (tests, CI);
//   other  cached: load a cached pack only. A worker that misses reports it
//          and the scheduler publishes the pack from a separate calculator.
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { serialize, deserialize } from 'node:v8';
import { compilePack } from './pack-compiler.mjs';
import { MAGIC, VERSION, I32, U8, SECTIONS, SECTION_INDEX, DIMS, DIM, LK } from './pack-format.mjs';
import { TK_MAGIC } from './transport-pack.mjs';
import { stateScopeProblems, bindState, createPersonalBinder, validControlDescriptor } from './state-bind.mjs';

export const WASM_URL = new URL('./cold-solver.wasm', import.meta.url);
// OBL: the task's own-origin obligation gate (computeObligation) fired.
export const ST = Object.freeze({ READY: 1, VALID: 2, AVAILABLE: 4, ADMITTED: 8, MULTI: 16, OBL: 32 });
export const MAX_COMPILED_MEMBERS = 5;
// noxpDup: the final selection excluded a NoXp duplicate-output recipe.
const STAT_NAMES = ['rounds', 'resets', 'resumes', 'fired', 'cycle', 'restarts', 'limit', 'tkSteps', 'tkUntyped', 'baselines', 'noxpDup'];
const EXPORTS = ['memory', 'cs_alloc', 'cs_free', 'cs_load', 'cs_tasks', 'cs_input', 'cs_solve', 'cs_error', 'cs_stats', 'cs_drop',
  'cs_gates', 'cs_fired', 'cs_skills', 'cs_levels', 'cs_passive', 'cs_trained', 'cs_xp', 'cs_vars', 'cs_var_val'];
const BASE = /^\d+$/;

// 2: personal-progress literals, passive blob block and recorded/skills bind names.
// 3: obligation status bit, NoXp duplicate stat and final-state view exports.
// 4: personal controls (boss unlocks, backlogs, overrides) and the Slayer-lock release.
// 5: Slayer entrance area-unblocked control literal.
export const PACK_CACHE_VERSION = 5;

/** 'off' (RS3_WASM_SOLVER=0), 'force' (=1) or 'cached' (unset or any other value). */
export const wasmSolverMode = (env = process.env) => env.RS3_WASM_SOLVER === '0' ? 'off' : env.RS3_WASM_SOLVER === '1' ? 'force' : 'cached';

/** Fast pre-compile scope check using prepared accessIndex (avoids compiling the pack on out-of-scope states). */
export function precompileScopeProblems(definitions, accessIndex, state, memberId, maxMembers = MAX_COMPILED_MEMBERS) {
  const problems = stateScopeProblems(state, memberId, { maxMembers });
  if (!accessIndex?.world?.cacheWalking || !accessIndex?.retained) {
    problems.push('accessIndex lacks cache-surface retained index');
    return problems;
  }
  const chunks = definitions?.chunks ?? {};
  const worldChunks = accessIndex.world.chunks;
  const topology = accessIndex.world.cacheWalking.topology;
  const retainedChunks = accessIndex.retained.world.chunks;
  for (const member of state.members) {
    if (!Array.isArray(member.unlocked)) { problems.push(`${member.id}.unlocked shape`); continue; }
    for (let i = 0; i < member.unlocked.length; i++) {
      const base = member.unlocked[i];
      if (!Object.hasOwn(member.unlocked, i) || typeof base !== 'string' || !BASE.test(base)
        || !(Object.hasOwn(chunks, base) || worldChunks.has(base) || topology.has(base) || retainedChunks.has(base))) {
        problems.push(`${member.id}.unlocked outside the compiled universe`);
        break;
      }
    }
  }
  return problems;
}

// One compiled module per process and byte source; instances are per variant.
let cachedModule;
/** Synchronously compiles the prebuilt solver module; throws on missing/malformed bytes. */
export function solverModule(bytes) {
  if (bytes === undefined && cachedModule) return cachedModule;
  const module = new WebAssembly.Module(bytes ?? readFileSync(WASM_URL));
  const names = new Set(WebAssembly.Module.exports(module).map(entry => entry.name));
  const missing = EXPORTS.filter(name => !names.has(name));
  if (missing.length) throw new Error(`cold solver: module lacks ${missing.join(', ')}`);
  if (WebAssembly.Module.imports(module).length) throw new Error('cold solver: module must not import anything');
  if (bytes === undefined) cachedModule = module;
  return module;
}

/** Loads pack bytes into a fresh instance. Throws when the module rejects the pack. */
export function instantiateSolver(module, packBytes) {
  const exports = new WebAssembly.Instance(module, {}).exports;
  const { memory, cs_alloc, cs_free, cs_load, cs_tasks, cs_input, cs_solve, cs_error, cs_stats, cs_drop,
    cs_gates, cs_fired, cs_skills, cs_levels, cs_passive, cs_trained, cs_xp, cs_vars, cs_var_val } = exports;
  const packPtr = cs_alloc(packBytes.length), errorPtr = cs_alloc(4);
  new Uint8Array(memory.buffer, packPtr, packBytes.length).set(packBytes);
  new Int32Array(memory.buffer, errorPtr, 1)[0] = 0;
  const handle = cs_load(packPtr, packBytes.length, errorPtr);
  const loadError = new Int32Array(memory.buffer, errorPtr, 1)[0];
  cs_free(packPtr, packBytes.length); cs_free(errorPtr, 4);
  if (!handle) throw new Error(`cold solver: pack rejected (error ${loadError})`);
  const tasks = cs_tasks(handle);
  let dropped = false;
  return {
    tasks, memory,
    /** Status byte per pack task, or throws (blob rejected, trap). */
    solve(blob) {
      if (dropped) throw new Error('cold solver: instance released');
      const ptr = cs_input(handle, blob.length);
      new Uint8Array(memory.buffer, ptr, blob.length).set(blob);
      const out = cs_solve(handle, blob.length);
      if (!out) throw new Error(`cold solver: input rejected (error ${cs_error(handle)})`);
      const status = new Uint8Array(memory.buffer, out, tasks).slice();
      const words = new Uint32Array(memory.buffer, cs_stats(handle), STAT_NAMES.length);
      return { status, stats: Object.fromEntries(STAT_NAMES.map((name, i) => [name, words[i]])) };
    },
    /** Zero-copy views of the last solve's final state: fired flag per gate,
     * levels, passive levels, trained flags and XP per pack skill, and every
     * threshold variable. Valid until the next solve or drop. */
    views() {
      if (dropped) throw new Error('cold solver: instance released');
      const { buffer } = memory, skills = cs_skills(handle);
      return { fired: new Uint8Array(buffer, cs_fired(handle), cs_gates(handle)),
        levels: new Int32Array(buffer, cs_levels(handle), skills), passive: new Int32Array(buffer, cs_passive(handle), skills),
        trained: new Uint8Array(buffer, cs_trained(handle), skills), xp: new Float64Array(buffer, cs_xp(handle), skills),
        vars: new Float64Array(buffer, cs_var_val(handle), cs_vars(handle)) };
    },
    drop() { if (!dropped) { dropped = true; cs_drop(handle); } },
  };
}

let moduleDigest;
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
/**
 * Cache key of one variant's pack. namespace must bind every semantic worker
 * input, the application sources and the runtime (warmResultNamespace); the
 * key adds the format version, the variant and the solver module bytes.
 */
export function packCacheKey(namespace, variant) {
  if (typeof namespace !== 'string' || !/^[a-f0-9]{64}$/.test(namespace) || typeof variant !== 'string') return;
  try { moduleDigest ??= sha256(readFileSync(WASM_URL)); } catch { return; }
  return sha256(serialize([PACK_CACHE_VERSION, namespace, variant, moduleDigest, process.versions.node, process.versions.v8]));
}

/**
 * Compiles the pack for one engine variant. The entry holds only what loading,
 * state binding and status decoding need; it is what the pack cache stores.
 * roots: the variant's prepared tables (see engine.mjs loadColdSolver).
 */
export function compileColdSolverPack(roots, { skillCaps, f2pCap } = {}) {
  const started = performance.now();
  const { bytes, names, binding, census } = compilePack(roots, { skillCaps, f2pCap });
  return { bytes, taskIds: names.tasks,
    bindNames: { bases: names.bases, rules: names.rules, rawRules: names.rawRules, probs: names.probs,
      transportAtoms: names.transportAtoms, maxMembers: names.maxMembers, skills: names.skills, recorded: names.recorded, controls: names.controls },
    binding, gates: census.dims.gates, packMs: performance.now() - started };
}

function denseEvery(value, predicate) {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i++) if (!Object.hasOwn(value, i) || !predicate(value[i])) return false;
  return true;
}
const stringArray = value => denseEvery(value, item => typeof item === 'string');
const validBases = value => denseEvery(value, item => typeof item === 'string' && BASE.test(item));
const validRules = value => denseEvery(value, t => Array.isArray(t) && t.length === 2
  && Object.hasOwn(t, 0) && Object.hasOwn(t, 1)
  && typeof t[0] === 'string' && t[0].length > 0 && (t[1] === null || typeof t[1] === 'boolean'));
const validRawRules = value => denseEvery(value, t => Array.isArray(t) && t.length === 3
  && Object.hasOwn(t, 0) && Object.hasOwn(t, 1) && Object.hasOwn(t, 2)
  && typeof t[0] === 'string' && t[0].length > 0
  && (t[1] === null || typeof t[1] === 'string' || typeof t[1] === 'number' || typeof t[1] === 'boolean')
  && typeof t[2] === 'boolean');
const validTransportAtoms = value => denseEvery(value, t => Array.isArray(t) && t.length === 2
  && Object.hasOwn(t, 0) && Object.hasOwn(t, 1)
  && Number.isSafeInteger(t[0]) && t[0] >= 0 && t[0] <= 6 && typeof t[1] === 'string' && t[1].length > 0);
// names.controls descriptors: [kind, ...args] with each kind's exact argument
// count, types and bounds (state-bind.mjs validControlDescriptor / controlValues).
const validControls = (value, maxMembers) => denseEvery(value, c => validControlDescriptor(c, maxMembers));
function validBindingLiterals(litKind, litArg, names, taskCount) {
  const claimLimit = names.maxMembers * names.bases.length;
  for (let k = 0; k < litKind.length; k++) {
    const arg = litArg[k];
    switch (litKind[k]) {
      case LK.CLAIM: if (arg < 0 || arg >= claimLimit) return false; break;
      case LK.SHARED: case LK.TRANSPORT: if (arg !== 0 && arg !== 1) return false; break;
      case LK.RULE: case LK.NOT_RULE: if (arg < 0 || arg >= names.rules.length) return false; break;
      case LK.RAWRULE: if (arg < 0 || arg >= names.rawRules.length) return false; break;
      case LK.MODE: if (arg < 0 || arg > 3) return false; break;
      case LK.RARE_CUT: case LK.PRIM_CUT: if (arg < 0 || arg >= names.probs.length) return false; break;
      case LK.ADMITTED: case LK.MULTI_ADMITTED: case LK.COMPLETED: case LK.PERSONAL: if (arg < 0 || arg >= taskCount) return false; break;
      case LK.RECORDED: if (arg < 0 || arg >= names.recorded.length) return false; break;
      case LK.CONTROL: if (arg < 0 || arg >= names.controls.length) return false; break;
      default: return false;
    }
  }
  return true;
}
/** Pack-cache bytes for an entry, bound to its cache key. */
export function encodePackEntry(key, entry) {
  const { bytes, taskIds, bindNames, binding, gates } = entry;
  return serialize({ version: PACK_CACHE_VERSION, key, bytes, taskIds, bindNames,
    binding: { dim: { lits: binding.dim.lits, items: binding.dim.items }, litKind: binding.litKind, litArg: binding.litArg }, gates });
}
/** Entry from pack-cache bytes, or undefined unless it is well formed and bound to key. */
export function decodePackEntry(key, value) {
  try {
    const entry = deserialize(value);
    const { bytes, taskIds, bindNames: names, binding, gates } = entry ?? {};
    if (entry?.version !== PACK_CACHE_VERSION || entry.key !== key || !(bytes instanceof Uint8Array) || !bytes.length
      || !stringArray(taskIds) || !Number.isSafeInteger(gates) || gates < 0
      || !names || !validBases(names.bases) || !validRules(names.rules) || !validRawRules(names.rawRules) || !validTransportAtoms(names.transportAtoms)
      || !denseEvery(names.probs, p => typeof p === 'number') || !Number.isSafeInteger(names.maxMembers) || names.maxMembers < 1
      || !stringArray(names.skills) || !stringArray(names.recorded) || !validControls(names.controls, names.maxMembers)
      || !(binding?.litKind instanceof Int32Array) || !(binding.litArg instanceof Int32Array)
      || !Number.isSafeInteger(binding.dim?.lits) || binding.litKind.length !== binding.dim.lits || binding.litArg.length !== binding.dim.lits
      || !Number.isSafeInteger(binding.dim.items) || binding.dim.items < 0
      || !validBindingLiterals(binding.litKind, binding.litArg, names, taskIds.length)) return;
    return { bytes, taskIds, bindNames: names, binding, gates, packMs: 0 };
  } catch { /* Malformed bytes are a cache miss. */ }
}
function sameStringList(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) if (left[i] !== right[i]) return false;
  return true;
}
function sameTupleList(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    const a = left[i], b = right[i];
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let j = 0; j < a.length; j++) if (!Object.is(a[j], b[j])) return false;
  }
  return true;
}
function sameProbList(packProbs, bindProbs) {
  if (!Array.isArray(packProbs) || !Array.isArray(bindProbs) || packProbs.length !== bindProbs.length) return false;
  for (let i = 0; i < bindProbs.length; i++) {
    if (Number.isNaN(bindProbs[i])) { if (packProbs[i] !== null) return false; }
    else if (!Object.is(packProbs[i], bindProbs[i])) return false;
  }
  return true;
}
function packBindingMatchesBinary(entry) {
  const { bytes, taskIds, bindNames, binding } = entry;
  const headerEnd = 16 + SECTIONS.length * 16;
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < headerEnd) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC || view.getUint32(4, true) !== VERSION
    || view.getUint32(8, true) !== SECTIONS.length) return false;
  const section = (index, expectedDtype, itemBytes) => {
    const at = 16 + index * 16;
    const dtype = view.getUint32(at, true), count = view.getUint32(at + 4, true), offset = view.getUint32(at + 8, true);
    if (dtype !== expectedDtype || offset + count * itemBytes > bytes.byteLength) return null;
    return { count, offset };
  };
  const dims = section(SECTION_INDEX.dims, I32, 4);
  if (!dims || dims.count < DIMS.length) return false;
  if (view.getInt32(dims.offset + DIM.tasks * 4, true) !== taskIds.length
    || view.getInt32(dims.offset + DIM.gates * 4, true) !== entry.gates
    || view.getInt32(dims.offset + DIM.items * 4, true) !== binding.dim.items
    || view.getInt32(dims.offset + DIM.lits * 4, true) !== binding.dim.lits
    || view.getInt32(dims.offset + DIM.rules * 4, true) !== bindNames.rules.length
    || view.getInt32(dims.offset + DIM.probs * 4, true) !== bindNames.probs.length
    || view.getInt32(dims.offset + DIM.skills * 4, true) !== bindNames.skills?.length) return false;
  for (const [secIndex, array] of [[SECTION_INDEX.litKind, binding.litKind], [SECTION_INDEX.litArg, binding.litArg]]) {
    const sec = section(secIndex, I32, 4);
    if (!sec || sec.count !== array.length) return false;
    for (let i = 0; i < sec.count; i++) if (view.getInt32(sec.offset + i * 4, true) !== array[i]) return false;
  }
  const tkI = section(SECTION_INDEX.tkI, I32, 4);
  if (!tkI || tkI.count < 10 || view.getInt32(tkI.offset, true) !== TK_MAGIC) return false;
  const m = view.getInt32(tkI.offset + 4, true);
  const nb = view.getInt32(tkI.offset + 8, true);
  const atoms = view.getInt32(tkI.offset + 16, true);
  if (m !== bindNames.maxMembers || nb !== bindNames.bases.length || atoms !== bindNames.transportAtoms.length
    || tkI.count < 10 + atoms) return false;
  for (let a = 0; a < atoms; a++) {
    if (view.getInt32(tkI.offset + (10 + a) * 4, true) !== bindNames.transportAtoms[a][0]) return false;
  }
  const namesSec = section(SECTION_INDEX.names, U8, 1);
  if (!namesSec || !namesSec.count) return false;
  let packNames;
  try {
    packNames = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(namesSec.offset, namesSec.offset + namesSec.count)));
  } catch { return false; }
  return packNames?.maxMembers === bindNames.maxMembers
    && sameStringList(packNames.tasks, taskIds)
    && sameStringList(packNames.bases, bindNames.bases)
    && sameTupleList(packNames.rules, bindNames.rules)
    && sameTupleList(packNames.rawRules, bindNames.rawRules)
    && sameTupleList(packNames.transportAtoms, bindNames.transportAtoms)
    && sameProbList(packNames.probs, bindNames.probs)
    && sameStringList(packNames.skills, bindNames.skills)
    && sameStringList(packNames.recorded, bindNames.recorded)
    // Control literals bind by descriptor: each one must name the pack's own.
    && sameTupleList(packNames.controls, bindNames.controls)
    && validControls(bindNames.controls, bindNames.maxMembers);
}
/** Validates that a decoded pack's binary bytes and binding metadata match and load cleanly into WASM. */
export function validatePackBinary(entry, taskCount, { module = solverModule() } = {}) {
  if (!packBindingMatchesBinary(entry)) return false;
  let instance;
  try {
    instance = instantiateSolver(module, entry.bytes);
    return instance.tasks === taskCount;
  } catch { return false; }
  finally { instance?.drop(); }
}

/**
 * Compiles the pack for one engine variant and loads it (see openColdSolver).
 */
export function createColdSolver(roots, { skillCaps, f2pCap, module } = {}) {
  return openColdSolver(compileColdSolverPack(roots, { skillCaps, f2pCap }), { skillCaps, f2pCap, ...roots }, { module });
}

/**
 * Loads a compiled or cached pack entry for the variant whose prepared tables
 * are roots. A pack for another catalogue (task count or order) is refused.
 * Returns { solve(state, memberId), scopeProblems(state, memberId), retentionRoots(), timings, release() }.
 */
export function openColdSolver(entry, roots, { module = solverModule(), source = 'compiled', cacheMs = 0 } = {}) {
  const { bytes, bindNames, binding, taskIds } = entry;
  if (taskIds.length !== roots.compiled.length || roots.compiled.some((task, t) => task.id !== taskIds[t])) {
    throw new Error('cold solver: pack tasks differ from the engine catalogue');
  }
  if (!packBindingMatchesBinary(entry)) {
    throw new Error('cold solver: pack binding metadata differs from the binary pack');
  }
  const started = performance.now();
  let instance = instantiateSolver(module, bytes);
  const loaded = performance.now();
  if (instance.tasks !== roots.compiled.length) {
    instance.drop();
    throw new Error('cold solver: pack task count differs from the engine catalogue');
  }
  // Only what binding and status decoding need stays resident.
  const baseSet = new Set(bindNames.bases);
  let personal;
  try { personal = createPersonalBinder(roots, bindNames); }
  catch (error) { instance.drop(); throw error; }
  const timings = { source, packMs: entry.packMs, cacheMs, loadMs: loaded - started, packBytes: bytes.length, gates: entry.gates };
  const hasDuplicateTaskIds = new Set(taskIds).size !== taskIds.length;
  const scopeProblems = (state, memberId) => {
    const problems = stateScopeProblems(state, memberId, { maxMembers: bindNames.maxMembers });
    for (const member of state.members) {
      if (!Array.isArray(member.unlocked)) { problems.push(`${member.id}.unlocked shape`); continue; }
      for (let i = 0; i < member.unlocked.length; i++) {
        const base = member.unlocked[i];
        if (!Object.hasOwn(member.unlocked, i) || typeof base !== 'string' || !BASE.test(base) || !baseSet.has(base)) {
          problems.push(`${member.id}.unlocked outside the compiled universe`);
          break;
        }
      }
    }
    if (!problems.length) problems.push(...personal.scopeProblems(state, memberId));
    return problems;
  };
  return {
    timings,
    hasDuplicateTaskIds,
    scopeProblems,
    /** { admitted, multiAdmitted, status, taskIds, stats, views } from the pack, or throws; the caller checks scope first.
     * views holds copies of the converged levels, passive levels, trained flags and XP per pack skill
     * (views.skills order) and the threshold variables. */
    solve(state, memberId) {
      if (!instance) throw new Error('cold solver: released');
      const blob = bindState(binding, bindNames, state, memberId, personal);
      let solved;
      try { solved = instance.solve(blob); }
      catch (error) { instance = null; throw error; }   // A trapped instance is never reused.
      const admitted = new Set(), multiAdmitted = new Set();
      const { status } = solved;
      for (let t = 0; t < status.length; t++) {
        if (status[t] & ST.ADMITTED) admitted.add(taskIds[t]);
        if (status[t] & ST.MULTI) multiAdmitted.add(taskIds[t]);
      }
      // Copy the converged skill state now: the views alias linear memory that
      // the next solve overwrites (or grows, detaching them).
      const view = instance.views();
      const views = { skills: bindNames.skills, levels: view.levels.slice(), passive: view.passive.slice(),
        trained: view.trained.slice(), xp: view.xp.slice(), vars: view.vars.slice() };
      return { admitted, multiAdmitted, status, taskIds, stats: solved.stats, views };
    },
    // Linear memory holds the parsed pack and solver state; names, binding
    // tables and personal-binder indexes stay in JS.
    retentionRoots: () => [bindNames, baseSet, taskIds, binding, ...personal.retentionRoots(), instance?.memory.buffer ?? null],
    /** Linear memory size; it grows when a larger state is bound. */
    memoryBytes: () => instance?.memory.buffer.byteLength ?? 0,
    release() { personal.release(); instance?.drop(); instance = null; },
  };
}
