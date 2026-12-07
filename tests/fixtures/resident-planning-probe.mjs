// Test-only instrumentation, loaded from a file in the synthetic calculator.
import { registerHooks } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
import { serialize } from 'node:v8';
import { createHash } from 'node:crypto';

const snapshots = [];
let ledger = () => [], request, locations = 0, paused = false;
const probe = globalThis.__residentPlanningProbe = {
  evaluateFull: 0,
  // Cold snapshot decodes (entries.get of a wire-only record), and marker
  // jobs run from bookkeeping a test holds.
  hydrations: 0,
  heldJobs: 0,
  snapshots,
  setLedger: value => { ledger = value; },
  location() {
    locations++;
    if (locations >= 2) probe.stage('location');
  },
  stage(stage) {
    const selected = workerData.pauseResidentPlanning === true ? 'location' : workerData.pauseResidentPlanning;
    if (selected !== stage || !request?.residentOnly || paused) return;
    paused = true;
    parentPort.postMessage({ id: request.id, type: 'progress', planningPaused: true, stage });
    const cancellation = new Int32Array(request.cancellation), deadline = Date.now() + 15000;
    // Wait for a real scheduler cancellation after at least one location was
    // built. This is a synchronization barrier, never a performance sample.
    while (!Atomics.load(cancellation, 0)) {
      if (Date.now() > deadline) throw new Error('Synthetic planning cancellation did not arrive.');
      Atomics.wait(cancellation, 0, 0, 10);
    }
    // Emulate an uninterruptible native segment. A fake scheduler clock drives
    // retirement, so this checks a work bound rather than elapsed PC time.
    if (workerData.stuckResidentPlanning) for (;;) Atomics.wait(cancellation, 0, 1, 10000);
  },
};
parentPort.on('message', message => {
  if (!['cancel', 'supersede'].includes(message.type)) request = { id: message.id, residentOnly: message.residentOnly, cancellation: message.cancellation };
});
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  let anchor, replacement;
  if (url.endsWith('/tasks/worker.mjs')) {
    anchor = 'function evaluateFull(state, memberId, { includeViews = true, timingMs, cacheSizing = false, pickerId, playFastPath = false } = {}) {';
    replacement = anchor + '\n  globalThis.__residentPlanningProbe.evaluateFull++;';
  } else if (url.endsWith('/tasks/chunk-planning-index.mjs')) {
    anchor = 'const add = (task, location, reason) => {';
    replacement = anchor + '\n    globalThis.__residentPlanningProbe.location();';
  } else if (url.endsWith('/tasks/serialized-snapshot-cache.mjs')) {
    anchor = 'const stage = (key, value, _state, owner) => {';
    replacement = `
  globalThis.__residentPlanningProbe.snapshots.push(() => [...entries].map(([key, record]) => {
    const value = record.value ?? decode(record.bytes).snapshot;
    return { owner: 'picker:' + record.owner, revision: value.revision, planning: !!value.planningIndex, decoded: !!record.value,
      whyIndexId: globalThis.__residentPlanningProbe.indexId(value.whyIndex),
      whyIndexCharge: globalThis.__residentPlanningProbe.indexBytes(value.whyIndex),
      charge: record.cost, planningCharge: globalThis.__residentPlanningProbe.indexBytes(value.planningIndex),
      measured: record.value ? globalThis.__residentPlanningProbe.hotBytes(value, context(value.baseline), locations(value.baseline))
        : serializedSnapshotBytes(key, record.owner, record.bytes) };
  }));` + anchor;
  } else if (url.endsWith('/tasks/eligibility-cache.mjs')) {
    anchor = 'const retained = new Map();';
    replacement = anchor + `
  globalThis.__residentPlanningProbe.setLedger(() => [...retained.values()].map(({ cost, owner }) => ({ cost, owner })));`;
  } else return result;
  const source = String(result.source);
  if (!source.includes(anchor)) throw new Error('Resident planning probe anchor changed.');
  // Planning has a full builder and a per-chunk lookup; observe both.
  let patched = url.endsWith('/tasks/chunk-planning-index.mjs') ? source.replaceAll(anchor, replacement) : source.replace(anchor, replacement);
  // Observe settled residency: admissions queued behind a reply run first.
  const exact = (from, to) => {
    if (patched.split(from).length !== 2) throw new Error('Resident planning probe anchor changed.');
    patched = patched.replace(from, to);
  };
  if (url.endsWith('/tasks/worker.mjs')) exact('const engineOptions = ',
    'globalThis.__residentPlanningProbe.settle = () => bookkeeping.drain();\nglobalThis.__residentPlanningProbe.bookkeeping = bookkeeping;\nconst engineOptions = ');
  // holdBookkeeping: queued admissions run only when a request drains them.
  if (url.endsWith('/tasks/worker.mjs')) exact('createDeferredBookkeeping({ limit: 8, schedule: run => setImmediate(',
    'createDeferredBookkeeping({ limit: 8, schedule: run => workerData.holdBookkeeping ? undefined : setImmediate(');
  if (url.endsWith('/tasks/serialized-snapshot-cache.mjs')) exact('const { snapshot, deferred, mapLocations, processing, primary, metrics } = decode(record.bytes);',
    'globalThis.__residentPlanningProbe.hydrations++;\n      const { snapshot, deferred, mapLocations, processing, primary, metrics } = decode(record.bytes);');
  if (url.endsWith('/tasks/worker.mjs')) patched = patched.replace('if (cacheSizing) trackSnapshotCore(result);',
    'if (workerData.fixedEngineTiming) result.metrics.elapsedMs = 1.25;\n  if (cacheSizing) trackSnapshotCore(result);');
  if (url.endsWith('/tasks/chunk-planning-index.mjs')) patched = patched.replaceAll('if (Array.isArray(record.SourceLocations)', "globalThis.__residentPlanningProbe.stage('scan');\n        if (Array.isArray(record.SourceLocations)");
  if (url.endsWith('/tasks/serialized-snapshot-cache.mjs')) patched = patched.replace('const raw = serialize(', "globalThis.__residentPlanningProbe.stage('charge');\n      const raw = serialize(")
    .replace('const meter = entry.meter, prior = entry.heapVersion;', "globalThis.__residentPlanningProbe.stage('charge');\n        const meter = entry.meter, prior = entry.heapVersion;");
  if (url.endsWith('/tasks/worker.mjs')) patched = patched.replace('checkpoint();\n    yield row;', "globalThis.__residentPlanningProbe.stage('projection');\n    checkpoint();\n    yield row;");
  return { ...result, source: patched };
} });
// Identity now means the persisted index bytes, rather than a resident graph.
probe.indexId = value => value ? createHash('sha256').update(serialize(value)).digest('hex') : undefined;
probe.indexBytes = value => value ? serialize(value).byteLength : 0;
const { createSnapshotHeapMeter } = await import('../../app/tasks/snapshot-hot-set.mjs');
probe.hotBytes = (value, context, locations) => {
  const meter = createSnapshotHeapMeter();
  meter.visit({ ...value, predict: undefined }); meter.visit(context); meter.visit(locations);
  return meter.bytes;
};
const post = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = (message, ...rest) => {
  if (message.id === undefined || message.type === 'progress') return post(message, ...rest);
  // Held bookkeeping stays queued: every ordinary reply leaves one marker job
  // that only a later cache reader's drain can run.
  if (workerData.holdBookkeeping) { if (!message.residentPlanningMiss) probe.bookkeeping.defer(() => { probe.heldJobs++; }); }
  else probe.settle();
  return post({ ...message, probe: { evaluateFull: probe.evaluateFull, locations, hydrations: probe.hydrations, heldJobs: probe.heldJobs,
    bookkeepingPending: probe.bookkeeping.pending, snapshots: snapshots.flatMap(read => read()), ledger: ledger() } }, ...rest);
};
