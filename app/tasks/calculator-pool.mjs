import { EventEmitter } from 'node:events';
import { releaseEligibilityChunk } from './eligibility-transfer.mjs';

const PROFILE_ENABLED = process.env.RS3_PROFILE === '1';
const profile = PROFILE_ENABLED ? await import('../profile-spans.mjs') : undefined;

// One server owns the physical calculators. Lanes borrow a slot for one job;
// even a retiring calculator holds its slot until termination has completed.
export function createCalculatorPool({ limit, workerFactory, workerData, onReady, onTaskCatalogue, onWorker, onCalculatorLifecycle, onCalculatorTransition, idleMs = 600000, startupDeadlineMs = 30000,
  sessions, clock = { now: () => performance.now(), setTimeout, clearTimeout }, memoryUsage = worker => worker.rssBytes }) {
  const slots = new Set(), endpoints = new Set(), waiting = new Map(), turns = [];
  let ready, boot, closed = false, sequence = 0, peak = 0, pumping = false, evictions = 0, activityObserved = false;
  let memoryTrips = 0, optimizationsSuspended = false, closePromise;
  let interactiveTurns = 0;
  const keepWarm = () => sessions?.enabled && !optimizationsSuspended;
  const remainingSession = () => sessions?.remainingAny() ?? 0;
  const idleRemaining = slot => sessions
    ? keepWarm() && activityObserved ? remainingSession() : idleMs - (clock.now() - slot.idleAt)
    : idleMs - (clock.now() - slot.idleAt);
  const activity = slot => sessions?.lastActive(slot.pickerId) ?? -Infinity;
  // Process telemetry is sampled asynchronously, independently of calculation.
  // Missing, failed or stale reports never erase the last valid measurement;
  // reservations also retain their configured floor until proven process exit.
  const rss = slot => {
    try {
      const bytes = memoryUsage(slot.worker);
      if (Number.isFinite(bytes) && bytes >= 0 && bytes <= Number.MAX_SAFE_INTEGER) slot.rssBytes = Math.ceil(bytes);
    } catch { /* Keep the last validated sample. */ }
    return slot.rssBytes ?? 0;
  };
  const estimate = () => Math.min(sessions.estimatedBytes, sessions.memoryBytes);
  const reservation = slot => sessions ? Math.max(estimate(), rss(slot)) : 0;
  const reserved = () => [...slots].reduce((sum, slot) => sum + reservation(slot), 0);
  const diagnostics = pickerId => ({ limit, resident: slots.size, peak, active: [...slots].filter(slot => slot.owner).length,
    retiring: [...slots].filter(slot => slot.stopping || slot.worker.profileRetiring).length, waiting: waiting.size, ...(sessions ? { memoryBytes: sessions.memoryBytes,
      rssBytes: [...slots].reduce((sum, slot) => sum + rss(slot), 0), reservedBytes: reserved(), evictions, memoryTrips,
      optimizationsSuspended, residency: sessions.diagnostics(pickerId) } : {}) });
  // Unrequested producers and advisory graphs go before the foreground graph,
  // regardless of which picker's activity last touched them.
  const priority = slot => slot.owner?.isBackground?.() ? 0 : slot.group === 'advisory' ? slot.owner ? 2 : 1
    : slot.owner ? 4 : 3;
  const evictionOrder = values => values.sort((a, b) => priority(a) - priority(b) || (activity(a) - activity(b)) || a.idleAt - b.idleAt);
  function observeLifecycle(slot, event, initiator, reason, error) {
    if (!onCalculatorLifecycle) return;
    try {
      const lane = slot.owner ?? slot.pendingOwner ?? slot.lastLane?.deref();
      const scheduler = lane?.lifecycleState?.();
      onCalculatorLifecycle({ worker: slot.worker, event, initiator, reason, error,
        scheduler: scheduler ? { ...scheduler, activeJob: slot.owner ? scheduler.activeJob : null } : null,
        pool: diagnostics() });
    } catch { /* Diagnostics cannot interrupt retirement or recovery. */ }
  }
  // Observe-only physical transitions for timing telemetry. Unlike the opt-in
  // lifecycle diagnostics this never samples RSS or scheduler state, so it
  // cannot change admission inputs. Each physical calculator retires once. The
  // group's retirement causes queue in order, so each later start in the same
  // group names one of them and no cause overwrites another.
  const previousRetirement = new Map();
  const transitionGroup = group => limit === 1 ? 'all' : group;
  function transition(slot, event, initiator, reason) {
    if (slot.transitioned) return;
    slot.transitioned = true;
    const cause = { event, initiator, reason };
    const group = transitionGroup(slot.group);
    if (!previousRetirement.has(group)) previousRetirement.set(group, []);
    previousRetirement.get(group).push(cause);
    try { (slot.owner ?? slot.pendingOwner ?? slot.lastLane?.deref())?.noteRetirement?.(cause); } catch { /* Observe only. */ }
    try { onCalculatorTransition?.({ worker: slot.worker, event, initiator, reason }); } catch { /* Observe only. */ }
  }
  let flushChain = Promise.resolve();
  const serializeFlush = work => (flushChain = flushChain.then(work, work));
  const flushSlot = (slot, budgetMs) => new Promise(resolve => {
    const id = ++sequence;
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      slot.onFlushed = undefined;
      slot.worker.off?.('exit', done);
      slot.worker.off?.('error', done);
      resolve();
    };
    const timer = setTimeout(done, Math.max(0, budgetMs));
    timer.unref?.();
    slot.onFlushed = replyId => { if (replyId === id) done(); };
    slot.worker.once?.('exit', done);
    slot.worker.once?.('error', done);
    try { slot.worker.postMessage({ id, type: 'flush-bookkeeping' }); } catch { done(); }
  });
  function retire(slot, force = false, initiator, reason) {
    if (!slot.stopping && initiator) { observeLifecycle(slot, 'retirement', initiator, reason); transition(slot, 'retirement', initiator, reason); }
    if (force && !slot.forceStop) {
      slot.forceStop = true;
      if (slot.stopping) {
        // A graceful retirement may already be waiting on synchronous work.
        try { void Promise.resolve(slot.worker.terminate({ force: true })).catch(() => {}); } catch {}
      }
    }
    if (slot.stopping) return slot.stopping;
    clock.clearTimeout(slot.timer); clearTimeout(slot.startupTimer);
    if (!force && initiator === 'idle' && slot.ready && !slot.owner && slot.supportsFlush) {
      slot.idleFlushing = true;
      const deadline = Date.now() + 2000;
      slot.stopping = serializeFlush(() => {
        const remaining = deadline - Date.now();
        return !slot.forceStop && remaining > 0 ? flushSlot(slot, remaining) : Promise.resolve();
      }).finally(() => { slot.idleFlushing = false; })
        .then(() => slot.worker.terminate({ force: !!slot.forceStop })).catch(() => slot.exit)
        .then(() => { slots.delete(slot); pump(); });
      return slot.stopping;
    }
    slot.stopping = Promise.resolve().then(() => slot.worker.terminate({ force: !!slot.forceStop })).catch(() => slot.exit).then(() => {
      slots.delete(slot); pump();
    }); // A failed termination remains charged until an actual exit event.
    return slot.stopping;
  }
  function idle(slot, reset = true) {
    clock.clearTimeout(slot.timer);
    if (reset) slot.idleAt = clock.now();
    const check = () => {
      if (slot.owner || slot.stopping || closed) return;
      const remaining = Math.max(0, idleRemaining(slot));
      if (!sessions || remaining <= 0) void retire(slot, false, 'idle', 'pool-idle');
      else { slot.timer = clock.setTimeout(check, Math.min(remaining, 2147483647)); slot.timer?.unref?.(); }
    };
    slot.timer = clock.setTimeout(check, Math.min(Math.max(0, idleRemaining(slot)), 2147483647));
    slot.timer?.unref?.();
  }
  function allocate(pendingOwner, cold = true) {
    const slot = { worker: workerFactory(workerData(!ready, pendingOwner?.group)), ready: false, idleAt: clock.now(), allocatedAt: clock.now(), readyAt: undefined, cold: cold && !!pendingOwner, pendingOwner, group: pendingOwner?.group, createdForMaintenance: !!pendingOwner?.maintenance, bookkeepingPending: false, snapshots: new Map(), ownedBases: new Set() };
    if ((onCalculatorLifecycle || onCalculatorTransition) && pendingOwner) slot.lastLane = new WeakRef(pendingOwner);
    if (pendingOwner) queueMicrotask(() => { if (!pendingOwner.stopped) pendingOwner.emit('calculator-state'); });
    slot.exit = new Promise(resolve => { slot.resolveExit = resolve; });
    const causes = previousRetirement.get(transitionGroup(slot.group)), previous = causes?.shift();
    if (causes && !causes.length) previousRetirement.delete(transitionGroup(slot.group));
    onWorker?.(slot.worker, { previous });
    slots.add(slot); peak = Math.max(peak, slots.size);
    slot.initial = new Promise((resolve, reject) => { slot.resolve = resolve; slot.reject = reject; });
    // Later slots report failure through their owner, not an unobserved promise.
    slot.initial.catch(() => {});
    function fail(error, initiator = error?.code === 'ERR_WORKER_OUT_OF_MEMORY' ? 'memory-ceiling' : 'crash', reason = 'worker-error') {
      if (slot.stopping) return;
      observeLifecycle(slot, 'failure', initiator, reason, error);
      transition(slot, 'failure', initiator, reason);
      slot.reject(error);
      const owner = slot.owner ?? slot.pendingOwner; slot.owner = undefined;
      if (owner) { owner.slot = undefined; waiting.delete(owner); }
      const termination = retire(slot);
      if (owner) owner.termination = termination;
      if (owner && !owner.stopped) owner.emit(slot.worker.profileRetiring ? 'profile-retired' : 'error', error);
    }
    slot.fail = fail;
    slot.startupTimer = setTimeout(() => fail(new Error('Calculator startup deadline exceeded.'), 'deadline', 'startup-deadline'), startupDeadlineMs);
    slot.worker.on('error', fail);
    slot.worker.on('profile-retiring', () => {
      if (slot.ready && !slot.owner) void retire(slot, false, 'profile-retirement', 'profile-retired');
    });
    slot.worker.on('exit', () => {
      slot.resolveExit();
      if (slot.stopping) { slots.delete(slot); pump(); }
      else fail(new Error('Calculator exited.'), 'crash', 'worker-exit');
    });
    slot.worker.on('message', message => {
      if (message.type === 'bookkeeping-state') { slot.bookkeepingPending = !!message.pending; return; }
      if (message.type === 'bookkeeping-flushed') { slot.bookkeepingPending = false; slot.onFlushed?.(message.id); return; }
      if (slot.stopping) { releaseEligibilityChunk(message); return; }
      if (message.type === 'ready') {
        if (ready?.datasetDigest !== undefined && message.datasetDigest !== ready.datasetDigest) { fail(new Error('Calculator dataset mismatch.')); return; }
        onReady?.(message);
        // The control protocol belongs to the physical calculator, not the
        // logical lane endpoint that borrows it for individual jobs.
        if (PROFILE_ENABLED) profile.attach(slot.worker);
        const starter = slot.pendingOwner;
        clearTimeout(slot.startupTimer); slot.pendingOwner = undefined; slot.ready = true; slot.readyAt = clock.now();
        if (starter && !starter.stopped) queueMicrotask(() => { if (!starter.stopped) starter.emit('calculator-state'); });
        slot.supportsFlush = Array.isArray(message.supports) && message.supports.includes('flush-bookkeeping');
        ready ??= message;
        slot.resolve(ready);
        if (slot.worker.profileRetiring) void retire(slot, false, 'profile-retirement', 'profile-retired'); else idle(slot);
        pump(); return;
      }
      // A calculator publishes its static task catalogue once, outside any job.
      if (message.type === 'task-catalogue') { onTaskCatalogue?.(message); return; }
      const owner = slot.owner;
      if (!owner || message.id !== slot.id || message.pickerId !== undefined && message.pickerId !== slot.pickerId) { releaseEligibilityChunk(message); return; }
      if (message.type === 'progress' && message.ownedBaseInstalled) slot.ownedBases.add(message.ownedBaseInstalled);
      if (message.type === 'progress') for (const digest of message.evictedOwnedBases ?? []) slot.ownedBases.delete(digest);
      const complete = !['progress', 'prediction-prepared'].includes(message.type);
      const response = { ...message, id: slot.originalId };
      if (complete) {
        if (onCalculatorLifecycle || onCalculatorTransition) slot.lastLane = new WeakRef(owner);
        owner.lastSlot = new WeakRef(slot); slot.owner = undefined; owner.slot = undefined; idle(slot);
      }
      if (complete) enforceMemory();
      owner.emit('message', response);
      if (complete && slot.worker.profileRetiring) void retire(slot, false, 'profile-retirement', 'profile-retired');
      if (complete) pump();
    });
    return slot;
  }
  function pump() {
    if (closed || pumping) return;
    pumping = true;
    try {
      enforceMemory();
      while (waiting.size) {
        const candidates = [];
        for (const [endpoint, request] of waiting) {
          const next = request.peek();
          if (endpoint.stopped || !next) waiting.delete(endpoint);
          else if (next.interactive || (next.maintenance ? canMaintenance() : canPrewarm(next.pickerId))) candidates.push({ endpoint, request, ...next });
        }
        if (!candidates.length) break;
        const interactive = candidates.some(value => value.interactive);
        const requested = candidates.filter(value => value.interactive === interactive);
        const fast = requested.filter(value => (value.priority ?? 0) === 0), heavy = requested.filter(value => (value.priority ?? 0) !== 0);
        const eligible = fast.length && (!heavy.length || interactiveTurns < 8) ? fast : heavy;
        const ids = new Set(eligible.map(value => value.pickerId));
        for (let i = turns.length - 1; i >= 0; i--) if (!ids.has(turns[i])) turns.splice(i, 1);
        for (const id of ids) if (!turns.includes(id)) turns.push(id);
        const idleSlots = [...slots].filter(value => value.ready && !value.stopping && !value.worker.profileRetiring && !value.owner);
        const usable = (slot, endpoint) => limit === 1 || slot.group === endpoint.group;
        // Advisory lanes share at most limit - 1 slots, including retiring
        // slots. Foreground can then wake even after its idle worker exits.
        const canAllocate = endpoint => slots.size < limit && (!sessions || sessions.memoryBytes > 0
          && reserved() + estimate() + (limit > 1 && endpoint.group === 'advisory'
            && ![...slots].some(slot => slot.group === 'foreground') ? estimate() : 0) <= sessions.memoryBytes)
          && (limit === 1 || endpoint.group === 'foreground'
            || [...slots].filter(value => value.group === 'advisory').length < limit - 1)
          && ![...slots].some(value => !value.ready && !value.stopping && usable(value, endpoint));
        const ordered = turns.flatMap(id => eligible.filter(value => value.pickerId === id));
        // A request awaiting its group's cold start cannot block another
        // picker's interactive request on an already-ready calculator.
        const selected = ordered.find(value => idleSlots.some(slot => usable(slot, value.endpoint)))
          ?? ordered.find(value => canAllocate(value.endpoint)) ?? ordered[0];
        // Retiring processes still own their RSS and reservation until exit.
        if (sessions && (sessions.memoryBytes === 0 || reserved() > sessions.memoryBytes)) break;
        const slot = idleSlots.find(value => usable(value, selected.endpoint));
        if (!slot) {
          const starting = [...slots].some(value => !value.ready && !value.stopping && usable(value, selected.endpoint));
          if (canAllocate(selected.endpoint)) {
            const endpoint = selected.endpoint;
            try { allocate(endpoint); } catch (error) {
              waiting.delete(endpoint); queueMicrotask(() => { if (!endpoint.stopped) endpoint.emit('error', error); });
            }
          } else if (interactive && sessions && !starting && idleSlots.length && ![...slots].some(value => value.stopping)
            && (selected.endpoint.group === 'foreground' || limit === 1 || [...slots].filter(value => value.group === 'advisory').length < limit - 1)) {
            // Requested advisory work may reclaim an idle foreground graph.
            // Retirement stays charged until exit, and canAllocate still reserves
            // headroom to respawn foreground lazily for the next request.
            const oldest = evictionOrder(idleSlots)[0];
            evictions++; void retire(oldest, false, 'capacity-eviction', 'interactive-capacity');
          } else if (interactive && !starting && ![...slots].some(value => value.stopping && usable(value, selected.endpoint))) {
            // Memory and physical slots are shared across groups. A foreground
            // request must be able to displace unsolicited advisory production.
            // An advisory request already holding its limit - 1 share cannot
            // use a freed foreground calculator, so it never asks one to yield:
            // that retired the foreground graph for nothing and left the next
            // list, roll or Chunk Tasks request waiting on a cold start.
            const helps = value => usable(value, selected.endpoint) || selected.endpoint.group === 'foreground'
              || [...slots].filter(slot => slot.group === 'advisory').length < limit - 1;
            for (const value of evictionOrder([...slots])) if (!value.stopping && helps(value)) {
              if (!value.ready && value.group === 'advisory' && selected.endpoint.group === 'foreground'
                && value.pendingOwner?.yieldWhileStarting?.()) break;
              if (value.owner?.yieldToInteractive?.()) break;
            }
          }
          break;
        }
        const { endpoint, request } = selected;
        turns.splice(turns.indexOf(selected.pickerId), 1); turns.push(selected.pickerId);
        interactiveTurns = (selected.priority ?? 0) === 0 ? interactiveTurns + 1 : 0;
        waiting.delete(endpoint); clock.clearTimeout(slot.timer);
        slot.owner = endpoint; slot.pickerId = selected.pickerId; endpoint.slot = slot;
        if (!endpoint.maintenance) slot.createdForMaintenance = false;
        endpoint.startedCalculator = slot.cold;
        endpoint.calculatorWakeInterval = slot.cold && Number.isFinite(slot.allocatedAt) && Number.isFinite(slot.readyAt)
          ? [slot.allocatedAt, slot.readyAt] : undefined;
        slot.cold = false;
        request.run();
      }
    } finally { pumping = false; }
  }
  class Endpoint extends EventEmitter {
    constructor(includeReadyCatalogue) {
      super(); this.group = includeReadyCatalogue ? 'foreground' : 'advisory'; endpoints.add(this);
      boot ??= (async () => {
        await Promise.all([...slots].filter(slot => slot.stopping).map(slot => slot.stopping));
        if (closed) throw new Error('Calculator pool is closing.');
        return ready ?? await ([...slots][0] ?? allocate(this, false)).initial;
      })().catch(error => { boot = undefined; throw error; });
      boot.then(value => { if (!this.stopped) this.emit('message', { ...value }); }, error => { if (!this.stopped) this.emit('error', error); });
    }
    get snapshotHints() { return this.slot?.snapshots; }
    // Admission may discover a superseded deferred capture before sending work.
    releaseUnused() {
      const slot = this.slot;
      if (!slot) return;
      slot.owner = undefined; this.slot = undefined; idle(slot); pump();
    }
    get ownedBaseDigests() { return this.slot?.ownedBases; }
    // Read-only correlation for the opt-in scheduler observer. Do not borrow a
    // slot or use lastSlot: an idle calculator may now belong to another lane.
    get lifecycleWorker() { return (this.slot ?? [...slots].find(slot => !slot.ready && slot.pendingOwner === this))?.worker; }
    // This lane's work waits on a calculator that is still compiling.
    get waitingForStart() {
      return !this.stopped && !this.slot && [...slots].some(slot => !slot.ready && !slot.stopping
        && (slot.pendingOwner === this || waiting.has(this) && (limit === 1 || slot.group === this.group)));
    }
    // A snapshot probe never joins the allocator or the wake queue. Other
    // admitted pickers keep their turn; a busy/retired pool is an immediate miss.
    tryReadSnapshot(pickerId, run) {
      const slot = [...slots].find(value => value.ready && !value.stopping && !value.worker.profileRetiring
        && !value.owner && (limit === 1 || value.group === this.group));
      return this.tryResident(pickerId, run, slot);
    }
    // Optional resident work never waits, allocates, or jumps a queued job.
    // A weak hint cannot keep a retired calculator or its graphs alive.
    tryIdle(pickerId, run, { skipBookkeepingPending = true } = {}) {
      const slot = this.lastSlot?.deref();
      if (!slot || (skipBookkeepingPending && slot.bookkeepingPending)) return false;
      return this.tryResident(pickerId, run, slot);
    }
    tryResident(pickerId, run, slot) {
      // Peeking a lane may settle its expired optional work. Check every slot
      // and pool condition afterwards, against the state that peek left.
      if (closed || !slot || residentBlocked(slot)) return false;
      if (closed || this.stopped || this.slot || optimizationsSuspended || !slots.has(slot)
        || !slot.ready || slot.stopping || slot.worker.profileRetiring || slot.owner
        || sessions && (sessions.memoryBytes === 0 || reserved() > sessions.memoryBytes)) return false;
      clock.clearTimeout(slot.timer);
      slot.owner = this; slot.pickerId = pickerId; this.slot = slot;
      if (!this.maintenance) slot.createdForMaintenance = false;
      this.startedCalculator = false;
      run(); return true;
    }
    schedule(peek, run, yieldToInteractive, isBackground, memoryPressure, yieldWhileStarting) {
      Object.assign(this, { yieldToInteractive, isBackground, memoryPressure, yieldWhileStarting }); waiting.set(this, { peek, run }); pump();
    }
    postMessage(message, transferList) {
      if (this.stopped) throw new Error('Calculator lane has stopped.');
      if (message.type === 'supersede') {
        for (const slot of slots) if (!slot.stopping) slot.worker.postMessage(message);
        return;
      }
      const slot = this.slot;
      if (message.type === 'cancel' || message.type === 'skip-partner' || message.type === 'eligibility-seed') {
        if (slot?.originalId === message.id && slot.pickerId === message.pickerId) slot.worker.postMessage({ ...message, id: slot.id }, transferList);
        else releaseEligibilityChunk(message);
        return;
      }
      if (!slot || slot.stopping) throw new Error('Calculator slot was not acquired.');
      slot.id = ++sequence; slot.originalId = message.id; slot.pickerId = message.pickerId;
      slot.worker.postMessage({ ...message, id: slot.id }, transferList);
    }
    terminate() {
      if (this.stopped) return this.termination;
      this.stopped = true; waiting.delete(this); endpoints.delete(this);
      const slot = this.slot ?? [...slots].find(slot => !slot.ready && slot.pendingOwner === this); this.slot = undefined;
      // A lane that retires its endpoint while it holds a slot retires that
      // physical calculator; the lane names its cause before terminating.
      if (slot && !slot.stopping) { const cause = this.retirementCause ?? { event: 'retirement', initiator: 'lane', reason: 'endpoint-terminated' }; transition(slot, cause.event, cause.initiator, cause.reason); }
      if (slot) { slot.owner = undefined; this.termination = retire(slot); }
      pump(); return this.termination;
    }
    unref() { return this; }
  }
  // Optional resident work yields to every queued interactive request (it may
  // reclaim or evict this slot) and to admitted optional work that could run on
  // this slot now. Optional work refused admission, or confined to another
  // group, cannot use this slot and does not block a resident read.
  function residentBlocked(slot) {
    for (const [endpoint, request] of waiting) {
      if (endpoint.stopped) continue;
      const next = request.peek();
      if (!next) continue;
      if (next.interactive) return true;
      if ((limit === 1 || slot.group === endpoint.group) && (next.maintenance ? canMaintenance() : canPrewarm(next.pickerId))) return true;
    }
    return false;
  }
  function canPrewarm(pickerId) {
    return !sessions || keepWarm() && sessions.remaining(pickerId) > 0 && reserved() <= sessions.memoryBytes;
  }
  function canMaintenance() {
    return !sessions || !optimizationsSuspended && sessions.memoryBytes > 0 && reserved() <= sessions.memoryBytes;
  }
  function enforceMemory() {
    if (closed || !sessions) return;
    const live = [...slots].filter(slot => !slot.stopping);
    const actual = live.reduce((sum, slot) => sum + rss(slot), 0);
    const totalActual = [...slots].reduce((sum, slot) => sum + rss(slot), 0);
    if (totalActual > sessions.memoryBytes && !optimizationsSuspended) {
      // Fail closed for optional work for the remainder of this pool's life.
      // Requested jobs may also be interrupted below: reservations are not a
      // licence for a synchronous calculator to grow without a bound.
      optimizationsSuspended = true; memoryTrips++;
      for (const slot of live) if (slot.ready && !slot.owner) idle(slot, false);
    }
    if (totalActual > sessions.memoryBytes) for (const slot of slots) if (slot.stopping && !slot.forceStop) {
      slot.forceStop = true;
      void Promise.resolve(slot.worker.terminate({ force: true })).catch(() => {});
    }
    // Already-retiring workers still count against admission, but their pending
    // exit must not cause another idle graph to be evicted on every sample.
    let bytes = [...slots].filter(slot => !slot.stopping).reduce((sum, slot) => sum + reservation(slot), 0);
    let actualRemaining = actual;
    const oldest = evictionOrder(live);
    for (const slot of oldest) {
      if (bytes <= sessions.memoryBytes) break;
      let stopped = false;
      if (!slot.owner && slot.ready) { slot.forceStop = actual > sessions.memoryBytes; void retire(slot, false, 'memory-ceiling', 'pool-memory-budget'); stopped = true; }
      else if (!slot.ready && actualRemaining > sessions.memoryBytes) {
        slot.forceStop = true; slot.fail(new Error('Calculator startup exceeded its memory budget.'), 'memory-ceiling', 'startup-memory-budget'); stopped = true;
      }
      else if (slot.owner?.isBackground?.() || actualRemaining > sessions.memoryBytes) {
        // Only an RSS emergency overrides served()/request waiters. The lane
        // settles its callers and atomically cancels before forced retirement.
        slot.forceStop = actual > sessions.memoryBytes;
        stopped = actualRemaining > sessions.memoryBytes ? slot.owner?.memoryPressure?.() ?? false
          : slot.owner?.yieldToInteractive?.() ?? false;
      }
      if (stopped) { bytes -= reservation(slot); actualRemaining -= rss(slot); evictions++; }
    }
  }
  const memoryTimer = sessions ? clock.setTimeout(function check() {
    pump();
    if (!closed) { maintenance = clock.setTimeout(check, 100); maintenance?.unref?.(); }
  }, 100) : undefined;
  let maintenance = memoryTimer;
  maintenance?.unref?.();
  const maintenanceCancels = new Set();
  const maintenanceYield = message => Object.assign(new Error(message), { code: 'MAINTENANCE_YIELDED' });
  function runMaintenance(message, { deadlineMs = 120000 } = {}) {
    if (closed) return { promise: Promise.reject(new Error('Calculator pool is closing.')), cancel() {} };
    if (!canMaintenance()) return { promise: Promise.reject(maintenanceYield('Calculator pool has no maintenance capacity.')), cancel() {} };
    const endpoint = new Endpoint(false);
    endpoint.maintenance = true;
    let settled = false, timer, cancel;
    const promise = new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); timer = undefined; maintenanceCancels.delete(cancel); };
      const fail = (error, terminate = true) => {
        if (settled) return;
        settled = true; cleanup();
        if (terminate) void Promise.resolve(endpoint.terminate()).catch(() => {});
        else { endpoint.stopped = true; waiting.delete(endpoint); endpoints.delete(endpoint); }
        reject(error);
      };
      cancel = (reason = 'Calculator maintenance cancelled.') => fail(new Error(reason), true);
      maintenanceCancels.add(cancel);
      timer = setTimeout(() => fail(new Error('Calculator maintenance deadline exceeded.'), true), deadlineMs);
      timer.unref?.();
      endpoint.on('error', error => fail(error, true));
      endpoint.on('profile-retired', error => fail(error ?? new Error('Calculator retired during maintenance.'), true));
      let readyReceived = false;
      endpoint.on('message', reply => {
        if (settled) return;
        if (!readyReceived) {
          if (reply?.type !== 'ready') return;
          readyReceived = true;
          endpoint.schedule(
            () => ({ interactive: false, maintenance: true, pickerId: '__maintenance__', priority: 1 }),
            () => {
              if (settled || endpoint.stopped) { endpoint.releaseUnused(); return; }
              try { endpoint.postMessage({ ...message, id: 1 }); }
              catch (error) { fail(error, true); }
            },
            () => { fail(maintenanceYield('Calculator maintenance yielded to interactive work.'), true); return true; },
            () => true,
            () => { fail(new Error('Calculator maintenance stopped by memory pressure.'), true); return true; },
            () => { fail(maintenanceYield('Calculator maintenance yielded during startup.'), true); return true; },
          );
          return;
        }
        if (reply?.id !== 1 || reply.type) return;
        settled = true; cleanup();
        const usedSlot = endpoint.lastSlot?.deref();
        endpoint.stopped = true; waiting.delete(endpoint); endpoints.delete(endpoint);
        // Retire only a temporary advisory worker allocated specifically for
        // maintenance so its compile heap is reclaimed without discarding
        // pre-existing warm advisory calculators or a sole limit===1 worker.
        if (limit > 1 && usedSlot?.createdForMaintenance && !usedSlot.owner && !usedSlot.stopping) {
          void retire(usedSlot, false, 'maintenance', message?.type ?? 'maintenance');
        }
        if (reply.error) reject(Object.assign(new Error(reply.error.message), { name: reply.error.name }));
        else resolve(reply.result);
      });
    });
    return { promise, cancel };
  }
  return { createEndpoint: includeReadyCatalogue => new Endpoint(includeReadyCatalogue), diagnostics, canPrewarm, keepWarm, runMaintenance,
    sessionChanged(pickerId) {
      if (closed) return;
      if (sessions && pickerId) activityObserved = true;
      for (const slot of slots) if (slot.ready && !slot.owner && !slot.stopping) {
        // Preserve the last completion time when extending a session lease.
        idle(slot, false);
      }
      enforceMemory(); pump();
    },
    releaseCatalogue() {
      // Foreground has decoded its immutable catalogue. Future lane handshakes
      // need only capabilities/digest, not another retained serialized copy.
      for (const key of ['catalogue', 'dynamicCatalogue', 'dynamicCatalogueBytes']) if (ready) delete ready[key];
    },
    forgetPicker(pickerId) {
      for (const slot of slots) {
        for (const key of slot.snapshots.keys()) if (JSON.parse(key)[0] === pickerId) slot.snapshots.set(key, {});
      }
    },
    hasInteractiveWaiter() {
      for (const [endpoint, request] of waiting) {
        if (!endpoint.stopped && request.peek()?.interactive) return true;
      }
      return false;
    },
    close(timeoutMs = 10000) {
      if (closePromise) return closePromise;
      closed = true; clock.clearTimeout(maintenance); waiting.clear();
      for (const cancel of [...maintenanceCancels]) cancel('Calculator pool is closing.');
      for (const endpoint of endpoints) endpoint.stopped = true;
      endpoints.clear();
      // Shutdown cancels active calculator work immediately, while idle workers
      // drain deferred post-reply bookkeeping sequentially within the budget so
      // they never contend on the shared warm-store write lock.
      const deadline = Date.now() + Math.min(2000, timeoutMs);
      const exits = [...slots].map(slot => {
        slot.worker.unref?.();
        if (slot.idleFlushing && slot.stopping) return slot.stopping;
        if (slot.ready && !slot.owner && !slot.stopping && slot.supportsFlush) {
          return serializeFlush(() => {
            const remaining = deadline - Date.now();
            return remaining > 0 ? flushSlot(slot, remaining) : Promise.resolve();
          }).finally(() => retire(slot, true, 'shutdown', 'pool-close'));
        }
        return retire(slot, true, 'shutdown', 'pool-close');
      });
      closePromise = (async () => {
        let timer;
        try {
          await Promise.race([Promise.allSettled(exits), new Promise(resolve => { timer = setTimeout(resolve, timeoutMs); })]);
        } finally { clearTimeout(timer); ready = undefined; }
      })();
      return closePromise;
    } };
}
