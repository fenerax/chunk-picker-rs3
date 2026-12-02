// Post-reply cache bookkeeping for one calculator isolate.
//
// A request may queue cache admissions (snapshot measurement/encoding, the
// serialized dependency memo) instead of running them before its reply. Jobs
// run in FIFO order on the next check phase, or earlier when a later request
// must observe cache residency (drain()). A queued job holds only the finished
// request's own working set; nothing is charged to a cache ledger until the job
// admits it, so a queued graph is never both pending and retained.
//
// Bounds: at most `limit` jobs wait at once (an overflow drains synchronously),
// and every drain empties the queue. A failed job is counted and its error kept,
// never rethrown into an unrelated request or the event loop.
export function createDeferredBookkeeping({ limit = 8, schedule = setImmediate } = {}) {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new TypeError('Invalid deferred bookkeeping limit.');
  const queue = [];
  let scheduled = false, draining = false, failures = 0, lastError, completed = 0;
  function drain() {
    // A job that drains again (directly or through a cache read) must not
    // reorder the queue; the outer loop finishes every remaining job.
    if (draining) return;
    draining = true;
    try {
      while (queue.length) {
        const job = queue.shift();
        try { job(); completed++; } catch (error) { failures++; lastError = error; }
      }
    } finally { draining = false; }
  }
  function run() { scheduled = false; drain(); }
  return Object.freeze({
    defer(job) {
      if (typeof job !== 'function') throw new TypeError('Deferred bookkeeping needs a function.');
      queue.push(job);
      if (queue.length > limit) { drain(); return; }
      if (!scheduled) { scheduled = true; schedule(run); }
    },
    drain,
    get pending() { return queue.length; },
    get completed() { return completed; },
    get failures() { return failures; },
    get lastError() { return lastError; },
  });
}
