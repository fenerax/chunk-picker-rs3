// Background closure-solver pack publication. A lane worker in cached mode
// (RS3_WASM_SOLVER unset) that finds no compiled pack in the warm store
// reports coldSolverPack: 'missing' in its ready message and keeps JS
// discovery. The scheduler then starts one temporary calculator of its own,
// after a delay, with the same semantic worker input (so the same pack cache
// key), asks it to compile and store the pack, and retires it. Lanes pick the
// pack up on a later evaluation without a restart.
//
// At most one publication runs per scheduler. A failure, including the
// calculator's memory ceiling, disables publication for the scheduler's
// lifetime; calculations are unaffected either way.
import { once } from 'node:events';
import { wasmSolverMode } from './solver.mjs';

export const COLD_SOLVER_PUBLISH_DELAY_MS = 30000;

export function createColdSolverPublication(workerData, { persistentDirectory, enabled = true, start,
  delayMs = Number(process.env.RS3_COLD_SOLVER_PUBLISH_DELAY_MS ?? COLD_SOLVER_PUBLISH_DELAY_MS), onSettled } = {}) {
  let status = enabled && typeof persistentDirectory === 'string' && typeof start === 'function' ? 'idle' : 'disabled';
  let timer, worker, pending, result;
  if (!Number.isSafeInteger(delayMs) || delayMs < 0) delayMs = COLD_SOLVER_PUBLISH_DELAY_MS;
  async function publish() {
    worker = start(workerData);
    const exited = once(worker, 'exit').then(([code]) => { throw new Error(`Pack calculator exited (${code}).`); });
    const errored = once(worker, 'error').then(([error]) => { throw error; });
    exited.catch(() => {}); errored.catch(() => {});
    const reply = id => new Promise(resolve => {
      const listener = message => {
        if (id === undefined ? message?.type !== 'ready' : message?.id !== id || message.type) return;
        worker.off('message', listener); resolve(message);
      };
      worker.on('message', listener);
    });
    await Promise.race([reply(), exited, errored]);
    if (status !== 'running') return;
    worker.postMessage({ id: 1, type: 'cold-solver-pack' });
    const message = await Promise.race([reply(1), exited, errored]);
    if (message.error) throw Object.assign(new Error(message.error.message), { name: message.error.name });
    return message.result;
  }
  function run() {
    timer = undefined;
    if (status !== 'scheduled') return;
    status = 'running';
    pending = publish().then(value => { result = value; if (status === 'running') status = 'done'; })
      .catch(error => {
        if (status !== 'running') return;
        status = 'disabled';
        console.warn(`[tasks] Closure-solver pack publication failed (${error?.code ?? error?.name ?? 'error'}); calculators keep JS discovery.`);
      })
      .finally(async () => {
        const retiring = worker; worker = undefined;
        try { await retiring?.terminate(); } catch { /* Already exited. */ }
        pending = undefined;
        onSettled?.(result);
      });
  }
  return {
    get status() { return status; },
    get result() { return result; },
    accept(message) {
      const missing = message?.coldSolverPack === 'missing';
      if (message) delete message.coldSolverPack;
      if (!missing || status !== 'idle' || wasmSolverMode() !== 'cached') return;
      status = 'scheduled';
      timer = setTimeout(run, delayMs); timer.unref?.();
    },
    settled() { return pending ?? Promise.resolve(); },
    async clear() {
      if (status === 'scheduled' || status === 'running') status = 'closed';
      clearTimeout(timer); timer = undefined;
      try { await worker?.terminate(); } catch { /* Already exited. */ }
      await pending;
    },
  };
}
