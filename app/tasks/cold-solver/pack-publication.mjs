// Background closure-solver pack publication. A lane worker in cached mode
// (RS3_WASM_SOLVER unset) that finds no compiled pack in the warm store
// reports coldSolverPack: 'missing' (default catalogue variant) in its ready
// message, or, for any other catalogue variant it evaluates, a progress
// message naming that variant (coldSolverVariant), and keeps JS discovery. The
// scheduler then runs one publication at a time, after a delay, in a
// calculator of its own with the same semantic worker input (so the same pack
// cache keys), asks it to compile and store that variant's pack, and retires
// it. Lanes pick the pack up on a later evaluation without a restart.
//
// Variants are deduplicated and queued FIFO; at most one publication runs per
// scheduler. A failed publication (an error, a deadline or the calculator's
// memory ceiling) disables publication for the scheduler's lifetime; a
// publication that reports it could not store a pack (memory cap, unsupported
// dataset, store refusal) disables only that variant. Calculations are
// unaffected either way. A published variant re-arms after the cooldown: a
// miss reported during the cooldown (the pack was evicted before a lane loaded
// it; that lane reports a variant once until it sees the pack ready) is kept
// and queued when the cooldown ends, so the variant is never stranded.
import { once } from 'node:events';
import { wasmSolverMode } from './solver.mjs';

export const COLD_SOLVER_PUBLISH_DELAY_MS = 30000;
export const COLD_SOLVER_PUBLISH_DEADLINE_MS = 120000;
export const COLD_SOLVER_REARM_COOLDOWN_MS = 60000;
export const COLD_SOLVER_MAX_YIELD_RETRIES = 5;
export const COLD_SOLVER_DEFAULT_VARIANT = 'false:false:false:false';
// engine.mjs variant(): tasks:corrections:milestones:early, 16 keys at most.
const VARIANT_KEY = /^(?:true|false):(?:true|false):(?:true|false):(?:true|false)$/;
/** A catalogue variant key, the default for an absent one, undefined for anything else. */
export const coldSolverVariantKey = value => value === undefined || value === null ? COLD_SOLVER_DEFAULT_VARIANT
  : typeof value === 'string' && VARIANT_KEY.test(value) ? value : undefined;
/** The maintenance request for one variant; the default variant keeps the original wire shape. */
export const coldSolverPackRequest = variant => variant === COLD_SOLVER_DEFAULT_VARIANT
  ? { type: 'cold-solver-pack' } : { type: 'cold-solver-pack', coldSolverVariant: variant };

export function createColdSolverPublication(workerData, { persistentDirectory, enabled = true, start, run: runTask,
  delayMs = Number(process.env.RS3_COLD_SOLVER_PUBLISH_DELAY_MS ?? COLD_SOLVER_PUBLISH_DELAY_MS),
  deadlineMs = COLD_SOLVER_PUBLISH_DEADLINE_MS, rearmCooldownMs = COLD_SOLVER_REARM_COOLDOWN_MS,
  maxYieldRetries = COLD_SOLVER_MAX_YIELD_RETRIES,
  now = () => Date.now(), onSettled } = {}) {
  // Scheduler-wide status: idle (accepting), disabled or closed.
  let status = enabled && typeof persistentDirectory === 'string' && (typeof runTask === 'function' || typeof start === 'function') ? 'idle' : 'disabled';
  let timer, worker, pending, result, cancelCurrent, active, last;
  // Per-variant state: { status: scheduled|running|done|disabled, lastPublishedAt, yieldRetries }.
  const variants = new Map(), queue = [];
  // Per-variant cooldown timers for misses reported during the cooldown.
  const cooldowns = new Map();
  if (!Number.isSafeInteger(delayMs) || delayMs < 0) delayMs = COLD_SOLVER_PUBLISH_DELAY_MS;
  if (!Number.isSafeInteger(deadlineMs) || deadlineMs <= 0) deadlineMs = COLD_SOLVER_PUBLISH_DEADLINE_MS;
  if (!Number.isSafeInteger(rearmCooldownMs) || rearmCooldownMs < 0) rearmCooldownMs = COLD_SOLVER_REARM_COOLDOWN_MS;
  if (!Number.isSafeInteger(maxYieldRetries) || maxYieldRetries < 0) maxYieldRetries = COLD_SOLVER_MAX_YIELD_RETRIES;
  // Every publication, including the next queued variant, waits the delay first.
  const arm = () => {
    if (timer || active || !queue.length || status !== 'idle') return;
    timer = setTimeout(run, delayMs); timer.unref?.();
  };
  async function publish(variant) {
    const request = coldSolverPackRequest(variant);
    if (typeof runTask === 'function') {
      const handle = runTask(request, { deadlineMs });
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
      if (status !== 'idle' || active !== variant) return;
      worker.postMessage({ id: 1, ...request });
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
    if (status !== 'idle' || active || !queue.length) return;
    const variant = queue.shift(), entry = variants.get(variant);
    active = last = variant; entry.status = 'running';
    let reschedule = false;
    const current = () => status === 'idle' && active === variant;
    pending = publish(variant).then(value => {
      result = value;
      if (!current()) return;
      if (value?.published || value?.reason === 'cached') { entry.yieldRetries = 0; entry.status = 'done'; entry.lastPublishedAt = now(); }
      else entry.status = 'disabled';
    })
      .catch(error => {
        if (!current()) return;
        if (error?.code === 'MAINTENANCE_YIELDED' && entry.yieldRetries < maxYieldRetries) {
          entry.yieldRetries++;
          reschedule = true;
          return;
        }
        entry.status = 'disabled'; status = 'disabled';
        console.warn(`[tasks] Closure-solver pack publication failed (${error?.code ?? error?.name ?? 'error'}); calculators keep JS discovery.`);
      })
      .finally(async () => {
        const retiring = worker; worker = undefined;
        try { await retiring?.terminate(); } catch { /* Already exited. */ }
        pending = undefined; active = undefined;
        if (entry.status === 'running') entry.status = status === 'closed' ? 'disabled' : entry.status;
        if (reschedule && status === 'idle') {
          // A yielded variant keeps its place at the head of the queue.
          entry.status = 'scheduled'; queue.unshift(variant);
          arm();
          return;
        }
        if (status !== 'idle') { for (const key of queue.splice(0)) variants.get(key).status = 'disabled'; dropCooldowns(); }
        onSettled?.(result);
        arm();
      });
  }
  // Queue a variant (new, or published and out of its cooldown) and arm.
  function enqueue(variant) {
    const entry = variants.get(variant);
    if (entry) Object.assign(entry, { status: 'scheduled', yieldRetries: 0 });
    else variants.set(variant, { status: 'scheduled', lastPublishedAt: -Infinity, yieldRetries: 0 });
    queue.push(variant);
    arm();
  }
  function dropCooldowns() {
    for (const cooldown of cooldowns.values()) clearTimeout(cooldown);
    cooldowns.clear();
  }
  function cancel() {
    if (status === 'idle') status = 'closed';
    clearTimeout(timer); timer = undefined;
    dropCooldowns();
    for (const key of queue.splice(0)) variants.get(key).status = 'disabled';
    cancelCurrent?.();
  }
  return {
    /** Aggregate status: closed/disabled, else the running or queued publication, else the last settled variant's. */
    get status() {
      if (status !== 'idle') return status;
      if (active) return 'running';
      if (queue.length) return 'scheduled';
      return last ? variants.get(last).status : 'idle';
    },
    get result() { return result; },
    /** Variants whose reported miss waits for the end of their cooldown (diagnostics and tests). */
    get coolingDown() { return [...cooldowns.keys()]; },
    /** One variant's status (diagnostics and tests). */
    variantStatus(variant = COLD_SOLVER_DEFAULT_VARIANT) { return status !== 'idle' ? status : variants.get(variant)?.status ?? 'idle'; },
    accept(message) {
      const missing = message?.coldSolverPack === 'missing';
      const variant = coldSolverVariantKey(message?.coldSolverVariant);
      if (message) { delete message.coldSolverPack; delete message.coldSolverVariant; }
      if (!missing || variant === undefined || status !== 'idle' || wasmSolverMode() !== 'cached') return;
      const entry = variants.get(variant);
      // Deduplicated per variant: queued, running and disabled variants ignore
      // the signal; a published one re-arms after the cooldown, at once or,
      // for a miss inside it, when it ends (one timer per variant). A miss
      // after the cooldown ends queues at once, even if its timer is pending.
      if (!entry) { enqueue(variant); return; }
      if (entry.status !== 'done') return;
      const wait = entry.lastPublishedAt + rearmCooldownMs - now();
      if (!(wait > 0)) { clearTimeout(cooldowns.get(variant)); cooldowns.delete(variant); enqueue(variant); return; }
      if (cooldowns.has(variant)) return;
      const cooldown = setTimeout(() => {
        cooldowns.delete(variant);
        if (status === 'idle' && variants.get(variant)?.status === 'done') enqueue(variant);
      }, wait);
      cooldown.unref?.();
      cooldowns.set(variant, cooldown);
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
