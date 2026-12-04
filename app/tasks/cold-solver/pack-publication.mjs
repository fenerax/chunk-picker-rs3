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
export const COLD_SOLVER_PUBLISH_DEADLINE_MS = 120000;
export const COLD_SOLVER_REARM_COOLDOWN_MS = 60000;
export const COLD_SOLVER_MAX_YIELD_RETRIES = 5;

export function createColdSolverPublication(workerData, { persistentDirectory, enabled = true, start, run: runTask,
  delayMs = Number(process.env.RS3_COLD_SOLVER_PUBLISH_DELAY_MS ?? COLD_SOLVER_PUBLISH_DELAY_MS),
  deadlineMs = COLD_SOLVER_PUBLISH_DEADLINE_MS, rearmCooldownMs = COLD_SOLVER_REARM_COOLDOWN_MS,
  maxYieldRetries = COLD_SOLVER_MAX_YIELD_RETRIES,
  now = () => Date.now(), onSettled } = {}) {
  let status = enabled && typeof persistentDirectory === 'string' && (typeof runTask === 'function' || typeof start === 'function') ? 'idle' : 'disabled';
  let timer, worker, pending, result, cancelCurrent, lastPublishedAt = -Infinity, yieldRetries = 0;
  if (!Number.isSafeInteger(delayMs) || delayMs < 0) delayMs = COLD_SOLVER_PUBLISH_DELAY_MS;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) deadlineMs = COLD_SOLVER_PUBLISH_DEADLINE_MS;
  if (!Number.isSafeInteger(rearmCooldownMs) || rearmCooldownMs < 0) rearmCooldownMs = COLD_SOLVER_REARM_COOLDOWN_MS;
  if (!Number.isSafeInteger(maxYieldRetries) || maxYieldRetries < 0) maxYieldRetries = COLD_SOLVER_MAX_YIELD_RETRIES;
  async function publish() {
    if (typeof runTask === 'function') {
      const handle = runTask({ type: 'cold-solver-pack' }, { deadlineMs });
      cancelCurrent = () => handle?.cancel?.();
      try { return await (handle?.promise ?? handle); }
      finally { cancelCurrent = undefined; }
    }
    worker = start(workerData);
    let deadlineTimer, rejectDeadline;
    const timedOut = new Promise((_, reject) => {
      rejectDeadline = reject;
      deadlineTimer = setTimeout(() => reject(new Error('Pack publication deadline exceeded.')), deadlineMs);
      deadlineTimer.unref?.();
    });
    timedOut.catch(() => {});
    cancelCurrent = () => {
      rejectDeadline?.(new Error('Pack publication cancelled.'));
      try { void Promise.resolve(worker?.terminate()).catch(() => {}); } catch {}
    };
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
    try {
      await Promise.race([reply(), exited, errored, timedOut]);
      if (status !== 'running') return;
      worker.postMessage({ id: 1, type: 'cold-solver-pack' });
      const message = await Promise.race([reply(1), exited, errored, timedOut]);
      if (message.error) throw Object.assign(new Error(message.error.message), { name: message.error.name });
      return message.result;
    } finally {
      clearTimeout(deadlineTimer);
      cancelCurrent = undefined;
    }
  }
  function run() {
    timer = undefined;
    if (status !== 'scheduled') return;
    status = 'running';
    let reschedule = false;
    pending = publish().then(value => {
      result = value;
      if (status !== 'running') return;
      if (value?.published || value?.reason === 'cached') { yieldRetries = 0; status = 'done'; lastPublishedAt = now(); }
      else status = 'disabled';
    })
      .catch(error => {
        if (status !== 'running') return;
        if (error?.code === 'MAINTENANCE_YIELDED' && yieldRetries < maxYieldRetries) {
          yieldRetries++;
          reschedule = true;
          return;
        }
        status = 'disabled';
        console.warn(`[tasks] Closure-solver pack publication failed (${error?.code ?? error?.name ?? 'error'}); calculators keep JS discovery.`);
      })
      .finally(async () => {
        const retiring = worker; worker = undefined;
        try { await retiring?.terminate(); } catch { /* Already exited. */ }
        pending = undefined;
        if (reschedule && status === 'running') {
          status = 'scheduled';
          timer = setTimeout(run, delayMs); timer.unref?.();
          return;
        }
        onSettled?.(result);
      });
  }
  function cancel() {
    if (status === 'idle' || status === 'scheduled' || status === 'running') status = 'closed';
    clearTimeout(timer); timer = undefined;
    cancelCurrent?.();
  }
  return {
    get status() { return status; },
    get result() { return result; },
    accept(message) {
      const missing = message?.coldSolverPack === 'missing';
      if (message) delete message.coldSolverPack;
      const canSchedule = status === 'idle' || (status === 'done' && now() - lastPublishedAt >= rearmCooldownMs);
      if (!missing || !canSchedule || wasmSolverMode() !== 'cached') return;
      status = 'scheduled';
      timer = setTimeout(run, delayMs); timer.unref?.();
    },
    settled() { return pending ?? Promise.resolve(); },
    cancel,
    async clear() {
      cancel();
      try { await worker?.terminate(); } catch { /* Already exited. */ }
      await pending;
    },
  };
}
