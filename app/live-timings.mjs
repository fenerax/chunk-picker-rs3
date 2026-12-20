import { AsyncLocalStorage } from 'node:async_hooks';
import { readFile, writeFile, rename, mkdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { interactionLabels } from './web/usage-catalogue.mjs';

const requests = new AsyncLocalStorage();
export const serverActions = Object.freeze(['tasks-full', 'tasks-play', 'tasks-duo', 'tasks-sidebar', 'tasks-inspection', 'preview-first', 'preview-partner', 'how', 'why', 'roll-pool', 'pool-ranking', 'chunk-planning', 'sandbox', 'command', 'state-full', 'state-play', 'calculator-wake', 'worker-start',
  'calculator-retire', 'area-check', 'death-estimates', 'training-plan', 'history', 'backlog-search']);
export const clientActions = Object.freeze([
  'client-load-shell', 'client-load-tasks', 'client-load-duo',
  'client-lcp', 'client-interaction-max', 'client-long-task',
  ...Object.keys(interactionLabels),
]);
export const actions = Object.freeze([...serverActions, ...clientActions]);
const actionSet = new Set(actions);
const clientActionSet = new Set(clientActions);
// superseded: the server answered 409 because a newer save or click replaced the
// work. aborted: the client closed the request before the reply finished. Both
// are counted apart from failed, so cancelled work never reads as an outage.
const flags = ['cached', 'coalesced', 'calculatorStarted', 'eligibilitySeeded', 'coldSolverHit', 'superseded', 'aborted', 'failed'];
// Closed calculator lifecycle causes. Retirement events and the wake/start that
// follows them carry one of these, never a free-form reason or error text.
export const lifecycleCauses = Object.freeze(['initial', 'idle-sleep', 'capacity-eviction', 'memory-ceiling', 'cancelled-grace', 'resident-cancelled-grace',
  'profile-retirement', 'superseded-generation', 'maintenance', 'failure', 'restart', 'shutdown', 'other', 'unknown']);
const lifecycleCauseSet = new Set(lifecycleCauses);
const reasonActions = new Set(['calculator-wake', 'worker-start', 'calculator-retire']);
/** Maps a scheduler/pool lifecycle observation ({ event, initiator, reason }) to a closed cause. */
export function lifecycleCause(observation) {
  if (!observation || typeof observation !== 'object') return 'unknown';
  const { event, initiator, reason } = observation;
  if (event === 'failure') return 'failure';
  if (event === 'restart' || initiator === 'explicit-restart') return 'restart';
  if (reason === 'idle-sleep' || reason === 'pool-idle' || initiator === 'idle') return 'idle-sleep';
  if (initiator === 'capacity-eviction') return 'capacity-eviction';
  if (initiator === 'memory-ceiling') return 'memory-ceiling';
  if (reason === 'resident-cancelled-grace') return 'resident-cancelled-grace';
  if (reason === 'cancelled-grace') return 'cancelled-grace';
  if (initiator === 'profile-retirement') return 'profile-retirement';
  if (reason === 'obsolete-generation') return 'superseded-generation';
  if (initiator === 'maintenance') return 'maintenance';
  if (initiator === 'shutdown') return 'shutdown';
  return 'other';
}
const cleanCause = value => lifecycleCauseSet.has(value) ? value : undefined;
const serverStages = new Set(['engineMs', 'collectionMs', 'equipmentMs', 'presentationMs', 'currentBiSMs', 'activityMs', 'predictionMs', 'deathMs', 'totalMs', 'sandboxInputMs', 'sandboxProjectionMs', 'sandboxDeltaMs', 'sandboxSerializationMs', 'preparationMs', 'rollPoolMs', 'howMs', 'areaCheckMs', 'sandboxValidationMs', 'sandboxPoolMs', 'saveMs', 'inlineTasksMs', 'queueMs', 'wakeMs', 'coalesceMs']);
const clientStages = new Set(['transferKb', 'moduleCount']);
const stages = new Set([...serverStages, ...clientStages]);
const CLIENT_SAMPLE_KEYS = new Set(['action', 'durationMs', 'cached', 'stages']);
const INTERACTION_KEYS = new Set(['action', 'durationMs', 'outcome', 'repeated']);
const interactionOutcomes = new Set(['shown', 'failed', 'interrupted']);
const SERVER_TIMING_TOKENS = new Map([
  ['engineMs', 'engine'], ['collectionMs', 'collection'], ['equipmentMs', 'equipment'], ['presentationMs', 'present'],
  ['predictionMs', 'predict'], ['rollPoolMs', 'pool'], ['howMs', 'how'], ['saveMs', 'save'], ['inlineTasksMs', 'inline'], ['preparationMs', 'prep'],
]);
const HOUR = 3600000, HOURS = 168, RECENT = 2048;
export const TIMING_FILE_CAP = 8 * 1024 * 1024;
export const CLIENT_TIMING_MAX_BYTES = 8 * 1024;
export const CLIENT_TIMING_MAX_SAMPLES = 32;
const CLIENT_TIMING_MAX_MS = 300000;
const duration = value => Number.isFinite(value) ? Math.max(0, Math.min(86400000, value)) : 0;
const bucket = ms => Math.min(422, Math.ceil(Math.log1p(ms) / Math.log(1.05)));
const upper = index => Math.expm1(index * Math.log(1.05));
export function formatServerTiming(totalMs, state = {}) {
  const desc = state.source === 'cache' ? 'cache' : state.coalesced ? 'coalesced' : state.coldSolverHit ? 'wasm' : 'computed';
  const parts = [`total;dur=${duration(totalMs).toFixed(1)};desc="${desc}"`];
  if (state.source !== 'cache' && state.stages) {
    const entries = Object.entries(state.stages)
      .filter(([key, value]) => SERVER_TIMING_TOKENS.has(key) && Number.isFinite(value) && value > 0)
      .sort((a, b) => b[1] - a[1])
      .slice(0, 6);
    for (const [key, value] of entries) parts.push(`${SERVER_TIMING_TOKENS.get(key)};dur=${duration(value).toFixed(1)}`);
    // Queue, calculator wake and coalesce time reveal shared-calculator load,
    // including other pickers' and prewarm work. Only aggregate (private administrator) requests see them.
    if (state.aggregate === true) {
      if (Number.isFinite(state.stages.queueMs) && state.stages.queueMs > 0) parts.push(`queue;dur=${duration(state.stages.queueMs).toFixed(1)}`);
      if (Number.isFinite(state.stages.wakeMs) && state.stages.wakeMs > 0) parts.push(`wake;dur=${duration(state.stages.wakeMs).toFixed(1)};desc="cold"`);
      // Time a coalesced follower waited on a calculation that was already running.
      if (Number.isFinite(state.stages.coalesceMs) && state.stages.coalesceMs > 0) parts.push(`coalesce;dur=${duration(state.stages.coalesceMs).toFixed(1)};desc="in-flight"`);
    }
  }
  return parts.join(', ');
}
/** Marks whether the current request may see cross-picker queue and wake stages. */
export function noteTimingAccess(aggregate) {
  const current = requests.getStore();
  if (current && !current.done) current.aggregate = aggregate === true;
}
export function noteTiming(metadata) {
  const current = requests.getStore();
  if (!current || current.done) return;
  if (metadata.source === 'computed' || !current.source) current.source = metadata.source;
  current.coalesced ||= !!metadata.coalesced;
  current.superseded ||= metadata.superseded === true;
  current.calculatorStarted ||= !!metadata.calculatorStarted;
  current.eligibilitySeeded ||= metadata.eligibilitySeeded === true;
  // A cache reply ran no solver, whatever its stored value observed.
  current.coldSolverHit ||= metadata.source !== 'cache' && metadata.coldSolverHit === true;
  if (metadata.timingMs && metadata.source !== 'cache') {
    for (const [key, value] of Object.entries(metadata.timingMs.stages ?? metadata.timingMs)) {
      if (serverStages.has(key) && Number.isFinite(value)) current.stages[key] = (current.stages[key] ?? 0) + duration(value);
    }
  }
  // A request's wait is the longest any of its calculations queued, not their sum.
  if (metadata.source !== 'cache') for (const key of ['queueMs', 'wakeMs', 'coalesceMs']) {
    if (Number.isFinite(metadata[key]) && metadata[key] > 0) current.stages[key] = Math.max(current.stages[key] ?? 0, duration(metadata[key]));
  }
}
function requestAction(request) {
  let url; try { url = new URL(request.url, 'http://localhost'); } catch { return; }
  const route = url.pathname.replace(/^\/api\/pickers\/[^/]+(?=\/)/, '/api');
  if (route === '/api/tasks') {
    if (url.searchParams.get('projection') === 'duo-inspection-v1') return 'tasks-inspection';
    if (url.searchParams.get('projection') === 'duo-sidebar-v1') return 'tasks-sidebar';
    if (url.searchParams.get('lane') === 'duo-v1') return 'tasks-duo';
    return ['play-v1', 'play-v2'].includes(url.searchParams.get('view')) ? 'tasks-play' : 'tasks-full';
  }
  if (route === '/api/state') return url.searchParams.get('view') === 'play-v1' ? 'state-play' : 'state-full';
  return ({ '/api/predict': 'preview-first', '/api/task-how': 'how', '/api/task-why': 'why', '/api/pool-ranking': 'pool-ranking', '/api/chunk-planning': 'chunk-planning', '/api/sandbox/evaluate': 'sandbox', '/api/command': 'command',
    '/api/area-check': 'area-check', '/api/death-estimates': 'death-estimates', '/api/training-plan': 'training-plan', '/api/history': 'history', '/api/backlog-search': 'backlog-search' })[route];
}
export async function openLiveTimings(dataDir, { enabled = true, paused = false, now = Date.now, flushMs = 60000 } = {}) {
  const file = path.join(dataDir, 'live-timings.json');
  const hours = new Map(), recent = new Array(RECENT);
  let cursor = 0, size = 0, dirty = false, closing = false, writing = Promise.resolve(), writeFailures = 0;
  const hourNow = () => Math.floor(now() / HOUR);
  function prune() { const cutoff = hourNow() - HOURS + 1; for (const key of hours.keys()) if (key < cutoff || key > hourNow()) hours.delete(key); }
  function record(action, ms, metadata = {}, time = now()) {
    if (!enabled || paused || closing || !actionSet.has(action) || !Number.isFinite(ms) || !Number.isFinite(time)) return;
    const hour = Math.floor(time / HOUR);
    if (hour < hourNow() - HOURS + 1 || hour > hourNow()) return;
    if (!hours.has(hour)) prune();
    const event = { action, durationMs: Math.round(duration(ms) * 1000) / 1000, time,
      cached: metadata.source === 'cache', coalesced: !!metadata.coalesced, calculatorStarted: !!metadata.calculatorStarted,
      eligibilitySeeded: metadata.eligibilitySeeded === true,
      coldSolverHit: metadata.source !== 'cache' && metadata.coldSolverHit === true,
      superseded: !!metadata.superseded, aborted: !!metadata.aborted,
      failed: !!metadata.failed, stages: {} };
    // Lifecycle actions keep one closed cause; other actions never carry one.
    const reason = reasonActions.has(action) ? cleanCause(typeof metadata.reason === 'string' ? metadata.reason : metadata.retirement ? lifecycleCause(metadata.retirement) : 'initial') ?? 'unknown' : undefined;
    if (reason) event.reason = reason;
    const allowStages = clientActionSet.has(action) ? clientStages : serverStages;
    const rawStages = clientActionSet.has(action) ? (metadata.stages ?? {}) : (metadata.source === 'cache' ? {} : metadata.stages ?? {});
    for (const [key, value] of Object.entries(rawStages)) if (allowStages.has(key) && Number.isFinite(value)) event.stages[key] = duration(value);
    let row = hours.get(hour); if (!row) hours.set(hour, row = {});
    const cell = row[action] ??= { count: 0, ...Object.fromEntries(flags.map(flag => [flag, 0])), max: 0, histogram: {}, stages: {} };
    cell.count++; for (const flag of flags) cell[flag] += Number(event[flag]);
    const interaction = Object.hasOwn(interactionLabels, action);
    if (interaction) {
      if (metadata.repeated === true) cell.repeated = (cell.repeated ?? 0) + 1;
      if (metadata.empty === true) cell.empty = (cell.empty ?? 0) + 1;
      // Only completed renders contribute to latency. An interrupted request
      // must never make the successful path look faster.
      dirty = true;
      if (event.failed || event.aborted) return;
      if (ms > 500) cell.overTarget = (cell.overTarget ?? 0) + 1;
    }
    if (reason) { cell.reasons ??= {}; cell.reasons[reason] = (cell.reasons[reason] ?? 0) + 1; }
    cell.max = Math.max(cell.max, event.durationMs);
    const bin = bucket(event.durationMs); cell.histogram[bin] = (cell.histogram[bin] ?? 0) + 1;
    for (const [key, value] of Object.entries(event.stages)) { const stage = cell.stages[key] ??= { count: 0, totalMs: 0, maxMs: 0 }; stage.count++; stage.totalMs += value; stage.maxMs = Math.max(stage.maxMs, value); }
    // Interaction data stays in hourly aggregates, outside the timestamped ring.
    if (interaction) return;
    recent[cursor] = event; cursor = (cursor + 1) % RECENT; size = Math.min(size + 1, RECENT); dirty = true;
  }
  function events() { return Array.from({ length: size }, (_, i) => recent[(cursor - size + i + RECENT) % RECENT]).filter(event => event.time >= now() - HOURS * HOUR && event.time <= now()); }
  // Parse bounded, untrusted local bytes into a closed numeric schema. Never
  // spread persisted objects back into output (including unknown keys).
  async function restore() {
  hours.clear(); recent.fill(undefined); cursor = 0; size = 0;
  try {
    if ((await stat(file)).size <= TIMING_FILE_CAP) {
      const saved = JSON.parse(await readFile(file, 'utf8'));
      if (saved.version === 1 && Array.isArray(saved.hours)) for (const [hour, row] of saved.hours.slice(-HOURS)) {
        if (!Number.isInteger(hour) || hour < hourNow() - HOURS + 1 || hour > hourNow()) continue;
        const clean = {};
        for (const action of actions) {
          const value = row?.[action]; if (!value || !Number.isSafeInteger(value.count) || value.count < 0) continue;
          const cell = { count: value.count, max: duration(value.max), histogram: {}, stages: {} };
          for (const flag of flags) cell[flag] = Math.min(cell.count, Math.max(0, Number.isSafeInteger(value[flag]) ? value[flag] : 0));
          if (Object.hasOwn(interactionLabels, action)) {
            cell.aborted = Math.min(cell.aborted, cell.count - cell.failed);
            cell.repeated = Number.isSafeInteger(value.repeated) ? Math.min(cell.count, Math.max(0, value.repeated)) : 0;
            cell.overTarget = Number.isSafeInteger(value.overTarget) ? Math.min(cell.count - cell.failed - cell.aborted, Math.max(0, value.overTarget)) : 0;
            if (action === 'client-ui-results' && Number.isSafeInteger(value.empty)) cell.empty = Math.min(cell.count - cell.failed - cell.aborted, Math.max(0, value.empty));
          }
          for (let i = 0; i <= 422; i++) if (Number.isSafeInteger(value.histogram?.[i]) && value.histogram[i] > 0) cell.histogram[i] = value.histogram[i];
          for (const key of stages) if (value.stages?.[key]) cell.stages[key] = { count: Math.min(cell.count, Math.max(0, Number(value.stages[key].count) || 0)), totalMs: Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Number(value.stages[key].totalMs) || 0)), maxMs: duration(value.stages[key].maxMs) };
          if (reasonActions.has(action) && value.reasons && typeof value.reasons === 'object') for (const cause of lifecycleCauses) {
            if (Number.isSafeInteger(value.reasons[cause]) && value.reasons[cause] > 0) (cell.reasons ??= {})[cause] = Math.min(cell.count, value.reasons[cause]);
          }
          clean[action] = cell;
        }
        hours.set(hour, clean);
      }
      // Restore the bounded event ring without incrementing the summaries.
      if (Array.isArray(saved.recent)) for (const event of saved.recent.slice(-RECENT)) {
        if (!actionSet.has(event?.action) || Object.hasOwn(interactionLabels, event.action) || !Number.isFinite(event.time) || event.time > now() || event.time < now() - HOURS * HOUR) continue;
        const clean = { action: event.action, time: event.time, durationMs: duration(event.durationMs), stages: {} };
        for (const flag of flags) clean[flag] = event[flag] === true;
        if (reasonActions.has(event.action) && lifecycleCauseSet.has(event.reason)) clean.reason = event.reason;
        for (const key of stages) if (Number.isFinite(event.stages?.[key])) clean.stages[key] = duration(event.stages[key]);
        recent[cursor] = clean; cursor = (cursor + 1) % RECENT; size++;
      }
    }
  } catch (error) { if (error.code !== 'ENOENT') writeFailures++; }
  }
  await restore();
  function summary() {
    prune();
    const windows = {};
    for (const [name, span] of [['24h', 24], ['7d', HOURS]]) windows[name] = actions.map(action => {
      const cells = [...hours].filter(([hour]) => hour > hourNow() - span).map(([, row]) => row[action]).filter(Boolean);
      const row = { action, count: 0, ...Object.fromEntries(flags.map(flag => [flag, 0])), max: 0, stages: {} }, hist = {};
      for (const cell of cells) {
        for (const key of ['count', ...flags]) row[key] += cell[key];
        row.max = Math.max(row.max, cell.max);
        for (const [key, count] of Object.entries(cell.histogram)) hist[key] = (hist[key] ?? 0) + count;
        for (const [key, value] of Object.entries(cell.stages)) { const s = row.stages[key] ??= { count: 0, totalMs: 0, maxMs: 0 }; s.count += value.count; s.totalMs += value.totalMs; s.maxMs = Math.max(s.maxMs, value.maxMs); }
        for (const [cause, count] of Object.entries(cell.reasons ?? {})) { row.reasons ??= {}; row.reasons[cause] = (row.reasons[cause] ?? 0) + count; }
      }
      if (reasonActions.has(action)) row.reasons ??= {};
      if (Object.hasOwn(interactionLabels, action)) {
        row.interaction = interactionLabels[action];
        row.completed = row.count - row.failed - row.aborted;
        row.overTarget = cells.reduce((sum, cell) => sum + (cell.overTarget ?? 0), 0);
        row.repeated = cells.reduce((sum, cell) => sum + (cell.repeated ?? 0), 0);
        if (action === 'client-ui-results') row.empty = cells.reduce((sum, cell) => sum + (cell.empty ?? 0), 0);
      }
      for (const percentile of [50, 90, 99]) { let count = 0; row[`p${percentile}`] = 0; for (const key of Object.keys(hist).map(Number).sort((a, b) => a - b)) { count += hist[key]; if (count >= Math.ceil((row.completed ?? row.count) * percentile / 100)) { row[`p${percentile}`] = Math.min(row.max, upper(key)); break; } } }
      row.cacheHitShare = row.count ? row.cached / row.count : 0; return row;
    });
    return { enabled: enabled && !paused, windows, slowest: events().filter(e => e.time >= now() - 24 * HOUR && e.time <= now()).sort((a, b) => b.durationMs - a.durationMs).slice(0, 20), recentCapacity: RECENT, hourCapacity: HOURS, writeFailures };
  }
  function flush({ allowPaused = false } = {}) {
    writing = writing.catch(() => {}).then(async () => {
      if (paused && !allowPaused || !dirty) return;
      prune();
      const retained = [...hours];
      let bytes = JSON.stringify({ version: 1, hours: retained, recent: events() });
      // At extreme volumes, retain the newest complete hourly summaries.
      while (Buffer.byteLength(bytes) > TIMING_FILE_CAP && retained.length) { retained.shift(); bytes = JSON.stringify({ version: 1, hours: retained, recent: events() }); }
      if (Buffer.byteLength(bytes) > TIMING_FILE_CAP) { writeFailures++; return; }
      dirty = false;
      try { await mkdir(dataDir, { recursive: true, mode: 0o700 }); await writeFile(`${file}.tmp`, bytes, { mode: 0o600 }); await rename(`${file}.tmp`, file); }
      catch { dirty = true; writeFailures++; }
    });
    return writing;
  }
  function recordClientBatch(payload) {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw Object.assign(new Error('Client timings payload must be an object.'), { status: 400 });
    const topKeys = Object.keys(payload);
    if (topKeys.length !== 1 || topKeys[0] !== 'samples' || !Array.isArray(payload.samples) || payload.samples.length > CLIENT_TIMING_MAX_SAMPLES) {
      throw Object.assign(new Error('Client timings payload accepts only a bounded samples array.'), { status: 400 });
    }
    let accepted = 0, rejected = 0;
    const at = now();
    for (const sample of payload.samples) {
      if (!sample || typeof sample !== 'object' || Array.isArray(sample)) { rejected++; continue; }
      if (!clientActionSet.has(sample.action)) { rejected++; continue; }
      if (typeof sample.durationMs !== 'number' || !Number.isFinite(sample.durationMs) || sample.durationMs < 0 || sample.durationMs > CLIENT_TIMING_MAX_MS) { rejected++; continue; }
      if (Object.hasOwn(interactionLabels, sample.action)) {
        const empty = sample.action === 'client-ui-results' && sample.outcome === 'empty';
        if (Object.keys(sample).some(key => !INTERACTION_KEYS.has(key)) || !(empty || interactionOutcomes.has(sample.outcome))
          || typeof sample.repeated !== 'boolean') { rejected++; continue; }
        record(sample.action, sample.durationMs, { failed: sample.outcome === 'failed',
          aborted: sample.outcome === 'interrupted', empty, repeated: sample.repeated }, at);
        accepted++; continue;
      }
      if (Object.keys(sample).some(key => !CLIENT_SAMPLE_KEYS.has(key))) { rejected++; continue; }
      if (sample.cached !== undefined && typeof sample.cached !== 'boolean') { rejected++; continue; }
      const cleanStages = {};
      if (sample.stages !== undefined) {
        if (!sample.stages || typeof sample.stages !== 'object' || Array.isArray(sample.stages)) { rejected++; continue; }
        let badStage = false;
        for (const [key, value] of Object.entries(sample.stages)) {
          if (!clientStages.has(key) || typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > CLIENT_TIMING_MAX_MS) {
            badStage = true; break;
          }
          cleanStages[key] = value;
        }
        if (badStage) { rejected++; continue; }
      }
      record(sample.action, sample.durationMs, { source: sample.cached === true ? 'cache' : 'computed', stages: cleanStages }, at);
      accepted++;
    }
    return { accepted, rejected };
  }
  // One physical calculator retirement, reported once by the pool or lane that
  // owns the process. Its lifetime is recorded with one closed cause.
  const retired = new WeakSet();
  function recordRetirement(transition, { lifetimeMs = 0 } = {}) {
    if (!transition || !['retirement', 'failure', 'restart'].includes(transition.event)) return;
    if (transition.worker && typeof transition.worker === 'object') { if (retired.has(transition.worker)) return; retired.add(transition.worker); }
    record('calculator-retire', Number.isFinite(lifetimeMs) ? lifetimeMs : 0, { source: 'computed', reason: lifecycleCause(transition), failed: transition.event === 'failure' });
  }
  const timer = enabled ? setInterval(() => { void flush(); }, flushMs) : undefined; timer?.unref();
  return { record, recordClientBatch, recordRetirement, summary, flush,
    async pause() { paused = true; await flush({ allowPaused: true }); },
    async resume() { if (paused) { await restore(); paused = false; } },
    request(request, response, operation) {
      const action = enabled && !paused && requestAction(request); if (!action) return operation();
      const start = performance.now(), current = { stages: {}, done: false, aggregate: false };
      let wroteHeader = false;
      const attachHeader = () => {
        if (wroteHeader || response.headersSent) return;
        wroteHeader = true;
        if (typeof response.setHeader === 'function' && (!response.getHeader || !response.getHeader('server-timing'))) {
          try { response.setHeader('Server-Timing', formatServerTiming(performance.now() - start, current)); } catch {}
        }
      };
      const originalWriteHead = typeof response.writeHead === 'function' ? response.writeHead : null;
      if (originalWriteHead) {
        response.writeHead = function (...args) {
          attachHeader();
          return originalWriteHead.apply(this, args);
        };
      }
      const finish = () => {
        if (current.done) return;
        current.done = true;
        if (originalWriteHead && response.writeHead !== originalWriteHead) response.writeHead = originalWriteHead;
        response.off('finish', finish); response.off('close', finish);
        // A reply the client abandoned (a newer click, a closed tab) is aborted;
        // work the server reported replaced by a newer save is superseded.
        // Neither is a failure. Any other 409 (unavailable results, a refused
        // save) stays a failure.
        const aborted = !response.writableFinished;
        const superseded = !aborted && current.superseded === true;
        record(action, performance.now() - start, { ...current, aborted, superseded, failed: !aborted && !superseded && response.statusCode >= 400 });
      };
      response.once('finish', finish); response.once('close', finish);
      return requests.run(current, operation);
    },
    async close() { clearInterval(timer); await flush(); closing = true; },
  };
}
