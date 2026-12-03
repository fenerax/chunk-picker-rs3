// Processing-closure solver for one compiled engine variant. The pack compiler
// turns the variant's own prepared task tables into a flat gate-graph pack;
// the Rust solver (rust/cold-solver, prebuilt as cold-solver.wasm next to this
// file) runs computeEligibility's discovery rounds over it and returns the
// admitted and Multi Step recipe sets. The engine then runs its ordinary final
// pass with those sets and accepts them only if that pass reproduces them.
//
// Everything here fails closed: a missing or malformed module, a pack the
// module rejects, an out-of-scope state or a trap returns null and the engine
// keeps its JS discovery. Opt-in via RS3_WASM_SOLVER=1 until direct WASM
// projection and pack caching eliminate the startup compile overhead.
import { readFileSync } from 'node:fs';
import { compilePack } from './pack-compiler.mjs';
import { stateScopeProblems, bindState } from './state-bind.mjs';

export const WASM_URL = new URL('./cold-solver.wasm', import.meta.url);
export const ST = Object.freeze({ READY: 1, VALID: 2, AVAILABLE: 4, ADMITTED: 8, MULTI: 16 });
export const MAX_COMPILED_MEMBERS = 5;
const STAT_NAMES = ['rounds', 'resets', 'resumes', 'fired', 'cycle', 'restarts', 'limit', 'tkSteps', 'tkUntyped', 'baselines'];
const EXPORTS = ['memory', 'cs_alloc', 'cs_free', 'cs_load', 'cs_tasks', 'cs_input', 'cs_solve', 'cs_error', 'cs_stats', 'cs_drop'];
const BASE = /^\d+$/;

export const wasmSolverEnabled = (env = process.env) => env.RS3_WASM_SOLVER === '1';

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
    for (const base of member.unlocked) {
      if (typeof base !== 'string' || !BASE.test(base)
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
  const { memory, cs_alloc, cs_free, cs_load, cs_tasks, cs_input, cs_solve, cs_error, cs_stats, cs_drop } = exports;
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
    drop() { if (!dropped) { dropped = true; cs_drop(handle); } },
  };
}

/**
 * Compiles the pack for one engine variant and loads it.
 * roots: the variant's prepared tables (createCompiledTaskEngine coldSolverRoots()).
 * Returns { solve(state, memberId), scopeProblems(state, memberId), retentionRoots(), timings, release() }.
 */
export function createColdSolver(roots, { skillCaps, f2pCap, module = solverModule() } = {}) {
  const started = performance.now();
  const { bytes, names, binding, census } = compilePack(roots, { skillCaps, f2pCap });
  const packed = performance.now();
  let instance = instantiateSolver(module, bytes);
  const loaded = performance.now();
  if (instance.tasks !== roots.compiled.length || names.tasks.length !== roots.compiled.length) {
    instance.drop();
    throw new Error('cold solver: pack task count differs from the engine catalogue');
  }
  // Only what binding and status decoding need stays resident.
  const bindNames = { bases: names.bases, rules: names.rules, rawRules: names.rawRules, probs: names.probs,
    transportAtoms: names.transportAtoms, maxMembers: names.maxMembers };
  const baseSet = new Set(names.bases), taskIds = names.tasks;
  const timings = { packMs: packed - started, loadMs: loaded - packed, packBytes: bytes.length, gates: census.dims.gates };
  const scopeProblems = (state, memberId) => {
    const problems = stateScopeProblems(state, memberId, { maxMembers: bindNames.maxMembers });
    for (const member of state.members) {
      if (!Array.isArray(member.unlocked)) { problems.push(`${member.id}.unlocked shape`); continue; }
      if (member.unlocked.some(base => typeof base !== 'string' || !BASE.test(base) || !baseSet.has(base))) problems.push(`${member.id}.unlocked outside the compiled universe`);
    }
    return problems;
  };
  return {
    timings,
    scopeProblems,
    /** { admitted, multiAdmitted, stats } from the pack, or throws; the caller checks scope first. */
    solve(state, memberId) {
      if (!instance) throw new Error('cold solver: released');
      const blob = bindState(binding, bindNames, state, memberId);
      let solved;
      try { solved = instance.solve(blob); }
      catch (error) { instance = null; throw error; }   // A trapped instance is never reused.
      const admitted = new Set(), multiAdmitted = new Set();
      const { status } = solved;
      for (let t = 0; t < status.length; t++) {
        if (status[t] & ST.ADMITTED) admitted.add(taskIds[t]);
        if (status[t] & ST.MULTI) multiAdmitted.add(taskIds[t]);
      }
      return { admitted, multiAdmitted, status, taskIds, stats: solved.stats };
    },
    // Linear memory holds the parsed pack and solver state; names and binding
    // tables stay in JS.
    retentionRoots: () => [bindNames, baseSet, taskIds, binding, instance?.memory.buffer ?? null],
    /** Linear memory size; it grows when a larger state is bound. */
    memoryBytes: () => instance?.memory.buffer.byteLength ?? 0,
    release() { instance?.drop(); instance = null; },
  };
}
