import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { freemem, tmpdir, totalmem } from 'node:os';
import path from 'node:path';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createTaskScheduler, CANCELLED_GRACE_MS, RESIDENT_CANCELLED_GRACE_MS, PREDICT_CANCELLED_GRACE_MS } from '../app/tasks/scheduler.mjs';
import { residencyDefaults } from '../app/tasks/session-residency.mjs';
import { createServer } from '../app/server.mjs';
import { createGroupState, validateState } from '../app/core/state.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { openLiveTimings } from '../app/live-timings.mjs';
import { dispatchedWorker } from './helpers/deep-profile-controls.mjs';
import { hostFixture } from './helpers/process-host.mjs';
import { emptyMetadataDataset } from './helpers/server-dataset.mjs';
import { surfaceCoordinates, SURFACE_GRID } from '../app/data/surface-grid.mjs';
import { buildRealShapeDuoState } from '../scripts/perf/real-shape-bench.mjs';
import { Readable, Writable } from 'node:stream';
import { EventEmitter, once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { genericWorkerData } from './helpers/worker-dataset.mjs';
import { stateScopeProblems } from '../app/tasks/cold-solver/state-bind.mjs';
import { manualClock } from './helpers/process-lifecycle.mjs';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions, preparedDefinitionStages } from '../app/dataset-pipeline.mjs';
import { TASK_WORKER_RESOURCE_LIMITS } from '../app/tasks/worker-limits.mjs';

const GiB = 1024 ** 3;
const first = surfaceCoordinates('12344') ? 12341 : SURFACE_GRID.startId - 3;
const ids = [String(first), String(first + 1), String(first + 2)];
const definitions = {
  chunks: { [ids[0]]: {}, [ids[1]]: {}, [ids[2]]: {} },
  walkableChunks: [ids[0], ids[1], ids[2]],
  walkableChunksF2P: [ids[0], ids[1], ids[2]],
  challenges: {
    Extra: {
      'Synthetic alpha': { Chunks: [ids[0]] },
      'Synthetic beta': { Chunks: [ids[1]] },
    },
  },
};

async function until(predicate, describe, ms = 1500) {
  const deadline = Date.now() + ms;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(describe());
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('cooperative cancellation aborts engine.evaluate cleanly without corrupting subsequent evaluations', () => {
  const engine = createTaskEngine(definitions);
  const state = createGroupState([{ id: 'm1', name: 'Synth', unlocked: [ids[0]] }]);
  assert.throws(
    () => engine.evaluate(state, 'm1', { cancelled: () => true }),
    error => error?.code === 'TASK_EVALUATION_CANCELLED',
  );
  let checks = 0;
  assert.throws(
    () => engine.evaluate(state, 'm1', { cancelled: () => ++checks >= 2 }),
    error => error?.code === 'TASK_EVALUATION_CANCELLED',
  );
  const after = engine.evaluate(state, 'm1');
  const reference = createTaskEngine(definitions).evaluate(state, 'm1');
  assert.deepEqual(after.tasks.map(t => [t.id, t.status]), reference.tasks.map(t => [t.id, t.status]));
});

test('chunk-planning proceeds immediately while an active preview is still in flight', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'phase1-chunk-plan-'));
  const workers = [];
  let handler;
  const initialState = createGroupState([{ id: 'actor1', name: 'Synth 1', unlocked: [ids[0]] }]);
  const app = await createServer({
    dataDir,
    dataset: await emptyMetadataDataset(),
    definitions,
    taskMap: {},
    initialState,
    port: 0,
    predictionPrewarm: false,
    onRequestHandler: value => { handler = value; },
    taskWorkerOptions: {
      maxCalculators: 2,
      workerFactory() {
        const w = dispatchedWorker();
        const origEmit = w.emit.bind(w);
        // Advertise resident-chunk-planning support on ready.
        w.emit = (ev, msg, ...rest) => {
          if (ev === 'message' && msg?.type === 'ready') {
            return origEmit(ev, { ...msg, supports: [...(msg.supports ?? []), 'evaluate', 'predict', 'chunk-planning', 'resident-chunk-planning'] }, ...rest);
          }
          return origEmit(ev, msg, ...rest);
        };
        workers.push(w);
        return w;
      },
    },
  });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });
  const describe = () => JSON.stringify(workers.map(w => w.messages.map(m => [m.type, m.residentOnly ?? null])));

  function request(url) {
    const incoming = Readable.from([]);
    Object.assign(incoming, {
      method: 'GET', url, socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1', authorization: `Bearer ${app.store.getAccessToken()}`, 'accept-encoding': 'identity' },
    });
    const chunks = [], headers = new Map();
    const response = new Writable({ write(chunk, _enc, done) { chunks.push(Buffer.from(chunk)); done(); } });
    response.setHeader = (name, value) => headers.set(name.toLowerCase(), value);
    response.getHeader = name => headers.get(name.toLowerCase());
    response.writeHead = (status, values = {}) => { response.statusCode = status; response.headersSent = true; for (const [k, v] of Object.entries(values)) response.setHeader(k, v); return response; };
    const finished = once(response, 'finish');
    return Promise.resolve(handler(incoming, response)).then(() => finished).then(() => ({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
  }

  // Settle the current task list: chunk planning is a side request gated by it.
  const firstDispatch = workers[0].nextDispatch();
  const tasksReq = request('/api/tasks?memberId=actor1&view=play-v1');
  const firstJob = await firstDispatch;
  firstJob.worker.emit('message', { id: firstJob.message.id, result: { tasks: [], metrics: { availableCount: 0 } } });
  assert.equal((await tasksReq).status, 200);
  await new Promise(resolve => setImmediate(resolve));

  // Hold an explicit Preview in flight on its own advisory calculator. Waiting
  // for that dispatch keeps this test about the HTTP list gate: while a lane
  // still waits for a calculator, the pool refuses optional resident reads.
  let predictSettled = false;
  const predictReq = request(`/api/predict?memberId=actor1&chunkId=${ids[1]}`);
  predictReq.then(() => { predictSettled = true; }, () => { predictSettled = true; });
  const advisory = () => workers.find(w => w !== workers[0] && w.messages.some(m => m.type === 'predict'));
  await until(advisory, () => `Preview was never dispatched: ${describe()}`);
  const predictMessage = advisory().messages.find(m => m.type === 'predict');

  // The click's chunk planning reaches the resident foreground calculator while
  // the Preview is unanswered. Counting active Previews in the list gate makes
  // it wait in waitForList until every Preview finishes.
  const planReq = request(`/api/chunk-planning?memberId=actor1&chunkId=${ids[1]}`);
  const planMessage = () => workers[0].messages.find(m => m.type === 'chunk-planning');
  await until(planMessage, () => `chunk-planning waited behind the in-flight Preview: ${describe()}`);
  assert.equal(predictSettled, false, 'the Preview is still in flight');
  assert.equal(planMessage().residentOnly, true);
  assert.equal(advisory().messages.some(m => m.type === 'chunk-planning'), false, 'planning did not queue behind the Preview');
  workers[0].emit('message', { id: planMessage().id, result: { format: 'chunk-planning-v1', chunkId: ids[1], rows: [], clueLocations: [], access: {} } });
  const planRes = await planReq;
  assert.equal(planRes.status, 200, JSON.stringify(planRes.body));
  assert.equal(planRes.body.format, 'chunk-planning-v1');
  assert.equal(predictSettled, false, 'planning was answered before the Preview');

  // Answer the held Preview so shutdown does not wait for it.
  const preview = { delta: { tasksAdded: [], tasksRemoved: [] } };
  advisory().emit('message', { id: predictMessage.id, type: 'prediction-prepared', result: preview, evaluationMs: 0 });
  advisory().emit('message', { id: predictMessage.id, result: preview, evaluationMs: 0 });
  assert.equal((await predictReq).status, 200);
});

test('chunk-planning proceeds immediately on foreground while prediction-intent is cold-starting advisory', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'phase1-intent-cold-'));
  const workers = [];
  let handler, releaseAdvisoryReady;
  const initialState = createGroupState([{ id: 'actor1', name: 'Synth 1', unlocked: [ids[0]] }]);
  const app = await createServer({
    dataDir,
    dataset: await emptyMetadataDataset(),
    definitions,
    taskMap: {},
    initialState,
    port: 0,
    predictionPrewarm: false,
    onRequestHandler: value => { handler = value; },
    taskWorkerOptions: {
      maxCalculators: 2,
      workerFactory() {
        const w = new EventEmitter();
        w.messages = [];
        w.postMessage = message => w.messages.push(message);
        w.terminate = async () => { w.emit('exit', 0); };
        const emitReady = () => w.emit('message', { type: 'ready', catalogue: [], supports: ['evaluate', 'predict', 'chunk-planning', 'resident-chunk-planning'] });
        workers.push(w);
        if (workers.length === 1) queueMicrotask(emitReady);
        else releaseAdvisoryReady = emitReady;
        return w;
      },
    },
  });
  t.after(async () => { await app.close(); await rm(dataDir, { recursive: true, force: true }); });

  function request(method, url, body) {
    const payload = body === undefined ? [] : [Buffer.from(JSON.stringify(body))];
    const incoming = Readable.from(payload);
    Object.assign(incoming, {
      method, url, socket: { remoteAddress: '127.0.0.1' },
      headers: { host: '127.0.0.1', authorization: `Bearer ${app.store.getAccessToken()}`, 'accept-encoding': 'identity',
        ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
    });
    const chunks = [], headers = new Map();
    const response = new Writable({ write(chunk, _enc, done) { chunks.push(Buffer.from(chunk)); done(); } });
    response.setHeader = (name, value) => headers.set(name.toLowerCase(), value);
    response.getHeader = name => headers.get(name.toLowerCase());
    response.writeHead = (status, values = {}) => { response.statusCode = status; response.headersSent = true; for (const [k, v] of Object.entries(values)) response.setHeader(k, v); return response; };
    const finished = once(response, 'finish');
    return Promise.resolve(handler(incoming, response)).then(() => finished).then(() => ({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
  }

  // Settle initial foreground tasks so the baseline is hot on foreground.
  const tasksReq = request('GET', '/api/tasks?memberId=actor1&view=play-v1');
  await until(() => workers[0].messages.some(m => m.type === 'evaluate'), () => 'initial evaluate not dispatched');
  const initMsg = workers[0].messages.find(m => m.type === 'evaluate');
  workers[0].emit('message', { id: initMsg.id, result: { tasks: [], metrics: { availableCount: 0 } } });
  assert.equal((await tasksReq).status, 200);
  await new Promise(resolve => setImmediate(resolve));

  // Fire /api/prediction-intent first: it allocates the cold advisory worker and waits on ready.
  let intentSettled = false;
  const intentReq = request('POST', '/api/prediction-intent', { memberId: 'actor1', chunkId: ids[1], revision: 0 });
  intentReq.then(() => { intentSettled = true; }, () => { intentSettled = true; });
  await until(() => workers.length === 2 && typeof releaseAdvisoryReady === 'function', () => 'cold advisory worker never started');
  assert.equal(workers[1].messages.length, 0, 'advisory startup is still held');

  // Clicking a locked chunk fires /api/chunk-planning while advisory is still cold-starting.
  const planReq = request('GET', `/api/chunk-planning?memberId=actor1&chunkId=${ids[1]}`);
  const planMsg = () => workers[0].messages.find(m => m.type === 'chunk-planning');
  await until(planMsg, () => 'chunk-planning was blocked by cold-starting advisory prediction-intent');
  assert.equal(planMsg().residentOnly, true);
  assert.equal(intentSettled, false);
  workers[0].emit('message', { id: planMsg().id, result: { format: 'chunk-planning-v1', chunkId: ids[1], rows: [], clueLocations: [], access: {} } });
  const planRes = await planReq;
  assert.equal(planRes.status, 200);
  assert.equal(planRes.body.format, 'chunk-planning-v1');
  assert.equal(intentSettled, false, 'chunk-planning completed before advisory even finished starting');

  // Release advisory startup and finish the held prediction-intent.
  releaseAdvisoryReady();
  await until(() => workers[1].messages.some(m => m.type === 'predict'), () => 'predict never dispatched to advisory');
  const predMsg = workers[1].messages.find(m => m.type === 'predict');
  const preview = { delta: { tasksAdded: [], tasksRemoved: [] } };
  workers[1].emit('message', { id: predMsg.id, type: 'prediction-prepared', result: preview, evaluationMs: 0 });
  workers[1].emit('message', { id: predMsg.id, result: preview, evaluationMs: 0 });
  assert.equal((await intentReq).status, 200);
});

test('a served Preview skips partner pre-caching when interactive work queues behind it', async t => {
  const workers = [];
  const scheduler = await createTaskScheduler({
    eligibilityProofSeeding: false,
    workerFactory() {
      const worker = new EventEmitter();
      worker.messages = [];
      worker.postMessage = message => worker.messages.push(message);
      worker.terminate = async () => { worker.emit('exit', 0); };
      workers.push(worker);
      queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [], supports: ['evaluate', 'predict'] }));
      return worker;
    },
  });
  t.after(() => scheduler.close());
  const member = id => ({ id, unlocked: [], selected: [], pendingRoll: [] });
  const state = { revision: 0, rules: {}, members: [member('actor1'), member('actor2')] };
  const preview = key => scheduler.evaluate(state, 'actor1', 'predict', key, key, 'synthetic-input');
  const sent = type => workers.flatMap(worker => worker.messages.filter(message => message.type === type).map(message => ({ worker, message })));
  const result = { delta: { tasksAdded: [] } };

  const firstPreview = preview('first');
  await until(() => sent('predict').length === 1, () => 'first Preview was not dispatched');
  const { worker, message } = sent('predict')[0];
  const flag = () => Atomics.load(new Int32Array(message.cancellation), 0);
  worker.emit('message', { id: message.id, type: 'prediction-prepared', result, evaluationMs: 1 });
  await firstPreview;
  // Nothing waits: the partner pair keeps preparing.
  assert.equal(sent('skip-partner').length, 0);
  assert.equal(flag(), 0);

  // Interactive work arrives while the partner is still running.
  const second = preview('second');
  await until(() => sent('skip-partner').length === 1, () => 'queued interactive work did not preempt the partner');
  const skip = sent('skip-partner')[0].message;
  assert.equal(skip.id, message.id);
  assert.equal(skip.pickerId, message.pickerId);
  assert.equal(flag(), 2, 'the shared flag asks only the partner to yield');
  assert.equal(sent('cancel').length, 0, 'the served Preview itself is not cancelled');

  // A further queued request does not repeat the control message.
  const third = preview('third');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent('skip-partner').length, 1);

  // The skipped producer finishes without a partner pair; queued work proceeds.
  worker.emit('message', { id: message.id, result, evaluationMs: 1 });
  for (const [pending, chunkId] of [[second, 'second'], [third, 'third']]) {
    const dispatched = () => sent('predict').find(value => value.message.chunkId === chunkId);
    await until(dispatched, () => `queued Preview ${chunkId} did not dispatch`);
    const next = dispatched();
    assert.equal(Atomics.load(new Int32Array(next.message.cancellation), 0), 0, 'each dispatch carries a clear flag');
    next.worker.emit('message', { id: next.message.id, type: 'prediction-prepared', result, evaluationMs: 1 });
    assert.deepEqual((await pending).result.delta, result.delta);
    next.worker.emit('message', { id: next.message.id, result, evaluationMs: 1 });
  }
  const skipped = new Set(sent('skip-partner').map(value => value.message.id));
  const idFor = chunkId => sent('predict').find(value => value.message.chunkId === chunkId).message.id;
  assert.equal(skipped.has(idFor('second')), true, 'second was served while third still waited');
  assert.equal(skipped.has(idFor('third')), false, 'the last Preview keeps its partner when nothing waits');
});

test('an explicit cached Preview refill cuts in ahead of an older served Preview partner pair', async t => {
  const workers = [];
  const scheduler = await createTaskScheduler({
    eligibilityProofSeeding: false,
    workerFactory() {
      const worker = new EventEmitter();
      worker.messages = [];
      worker.postMessage = message => worker.messages.push(message);
      worker.terminate = async () => { worker.emit('exit', 0); };
      workers.push(worker);
      queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [], supports: ['evaluate', 'predict'] }));
      return worker;
    },
  });
  t.after(() => scheduler.close());
  const member = (id, unlocked) => ({ id, unlocked, selected: [], pendingRoll: [] });
  const state = { revision: 0, rules: {}, members: [member('actor1', ['12341']), member('actor2', ['12343']), member('actor3', ['12345'])] };
  const preview = chunkId => scheduler.evaluate(state, 'actor1', 'predict', chunkId, `preview:${chunkId}`, 'synthetic-input');
  const sent = type => workers.flatMap(worker => worker.messages.filter(message => message.type === type).map(message => ({ worker, message })));
  const result = { delta: { tasksAdded: [] } };
  const reply = (index, type) => { const { worker, message } = sent('predict')[index]; worker.emit('message', { id: message.id, ...(type ? { type } : {}), result, evaluationMs: 1 }); };

  // B's delta is cached, but the producer left no reusable task bytes.
  const first = preview('12344');
  await until(() => sent('predict').length === 1, () => 'first Preview was not dispatched');
  reply(0, 'prediction-prepared'); await first; reply(0);
  await new Promise(resolve => setImmediate(resolve));

  // A is served and its optional partner pair is still running.
  const older = preview('12342');
  await until(() => sent('predict').length === 2, () => 'older Preview was not dispatched');
  reply(1, 'prediction-prepared'); await older;
  assert.equal(sent('skip-partner').length, 0);

  // Returning to B answers from the exact cached delta immediately and asks
  // A's stale partner phase, not A itself, to yield to B's single refill.
  const returned = await preview('12344');
  assert.equal(returned.hit, true);
  assert.deepEqual(returned.result.delta, result.delta);
  await until(() => sent('skip-partner').length === 1, () => 'the refill did not preempt the stale partner');
  const olderId = sent('predict')[1].message.id;
  assert.equal(sent('skip-partner')[0].message.id, olderId);
  assert.equal(Atomics.load(new Int32Array(sent('predict')[1].message.cancellation), 0), 2);
  assert.equal(sent('cancel').length, 0, 'the served older Preview is not cancelled');
  assert.equal((await preview('12344')).hit, true);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent('predict').length, 2, 'the refill waits for the yielding producer and is queued once');

  reply(1);
  await until(() => sent('predict').length === 3, () => 'the refill did not dispatch after the partner yielded');
  assert.equal(sent('predict')[2].message.chunkId, '12344');
  assert.equal(sent('predict')[2].message.memberId, 'actor1');
  reply(2, 'prediction-prepared'); reply(2);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent('predict').length, 3);
});

test('the calculator process host maps skip-partner onto the child cancellation flag without cancelling', async t => {
  const f = hostFixture(t);
  f.worker.postMessage({ id: 7, type: 'predict', pickerId: 'synthetic', cancellation: new SharedArrayBuffer(4) });
  await f.barrier();
  const request = f.foreground.find(value => value.id === 7 && value.type === 'predict');
  assert.ok(request?.cancellation instanceof SharedArrayBuffer);
  const flag = () => Atomics.load(new Int32Array(request.cancellation), 0);
  assert.equal(flag(), 0);
  f.worker.postMessage({ id: 7, type: 'skip-partner', pickerId: 'synthetic' });
  await f.barrier();
  assert.equal(flag(), 2);
  assert.equal(f.foreground.at(-1).type, 'skip-partner', 'the worker also observes the control message');
  f.worker.postMessage({ id: 7, type: 'cancel', pickerId: 'synthetic' });
  await f.barrier();
  assert.equal(flag(), 1, 'cancellation overrides a partner skip');
  f.worker.postMessage({ id: 7, type: 'skip-partner', pickerId: 'synthetic' });
  await f.barrier();
  assert.equal(flag(), 1, 'a late partner skip never clears cancellation');
  f.complete(7);
});

test('residency defaults bound free memory by both process.availableMemory() and os.freemem()', t => {
  const original = Object.getOwnPropertyDescriptor(process, 'availableMemory');
  t.after(() => { if (original) Object.defineProperty(process, 'availableMemory', original); else delete process.availableMemory; });
  const stub = value => Object.defineProperty(process, 'availableMemory', { configurable: true, writable: true, value });
  const env = {};
  // A cgroup with 1 GiB headroom cannot admit a resident calculator, however
  // much host memory os.freemem() reports.
  stub(() => GiB);
  assert.equal(residencyDefaults({ env }).memoryBytes, 0);
  // Unbounded cgroup headroom cannot raise the bound above host MemAvailable
  // (os.freemem() on Linux). Allow 256 MiB of drift between the two reads.
  stub(() => Number.MAX_SAFE_INTEGER);
  const total = totalmem(), available = Math.min(total, process.constrainedMemory?.() || total);
  const hostBound = Math.max(0, Math.floor(freemem() + GiB / 4 - Math.min(2 * GiB, available * 0.25)));
  assert.ok(residencyDefaults({ env }).memoryBytes <= hostBound, 'free memory remains bounded by os.freemem()');
  // Runtimes without process.availableMemory() fall back to os.freemem().
  stub(undefined);
  const fallback = residencyDefaults({ env }).memoryBytes;
  assert.ok(Number.isSafeInteger(fallback) && fallback >= 0);
});

test('live-timings persists and restores zero-PII coldSolverHit flag cleanly', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'phase1-cold-hit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = () => 1800000000000;
  let collector = await openLiveTimings(dir, { now, flushMs: 600000 });
  collector.record('tasks-play', 420, { source: 'computed', coldSolverHit: true });
  collector.record('tasks-play', 3800, { source: 'computed', coldSolverHit: false });
  await collector.close();

  const saved = JSON.parse(await readFile(path.join(dir, 'live-timings.json'), 'utf8'));
  assert.equal(saved.recent[0].coldSolverHit, true);
  assert.equal(saved.recent[1].coldSolverHit, false);

  collector = await openLiveTimings(dir, { now, flushMs: 600000 });
  const row = collector.summary().windows['24h'].find(r => r.action === 'tasks-play');
  assert.equal(row.count, 2);
  assert.equal(row.coldSolverHit, 1);
  await collector.close();

  // Backward compatibility: older live-timings.json lacking coldSolverHit restores cleanly as 0.
  for (const [, hourRow] of saved.hours) for (const cell of Object.values(hourRow)) delete cell.coldSolverHit;
  for (const ev of saved.recent) delete ev.coldSolverHit;
  await writeFile(path.join(dir, 'live-timings.json'), JSON.stringify(saved));
  collector = await openLiveTimings(dir, { now, flushMs: 600000 });
  assert.equal(collector.summary().windows['24h'].find(r => r.action === 'tasks-play').coldSolverHit, 0);
  await collector.close();
});

test('buildRealShapeDuoState constructs a valid synthetic real-shape duo state', () => {
  const world = buildWorld(definitions);
  const state = buildRealShapeDuoState({ world, definitions, createGroupState, membersMode: true, unlockedCount: 2 });
  assert.doesNotThrow(() => validateState(state));
  assert.equal(state.rules['content.f2p'], false);
  assert.equal(state.rules['tasks.cache-skill-guide'], true);
  assert.equal(state.rules['tasks.cache-combat-corrections'], true);
  assert.equal(state.rules['travel.automatic'], true);
  assert.equal(state.rules['access.transport'], true);
  assert.ok(Object.keys(state.members[0].skillProgress).length >= 28);
  assert.ok(state.members[1].slayerLock?.level === 30);
});

test('a skipped Preview partner is never persisted, so revisiting the Preview rebuilds the pair', { timeout: 30000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'phase1-skipped-pair-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const pairDefinitions = { chunks: { '12341': {}, '12342': {} }, walkableChunks: ['12341', '12342'], walkableChunksF2P: ['12341', '12342'],
    challenges: { Test: { 'Synthetic task': { Chunks: ['12342'] } } } };
  const world = buildWorld(pairDefinitions);
  const state = createGroupState([{ id: 'a', name: 'A', unlocked: ['12341'] }, { id: 'b', name: 'B', unlocked: ['12341'] }]);
  async function preview(skipPartner) {
    const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), { workerData: genericWorkerData({ definitions: pairDefinitions,
      world: { chunks: world.chunks, areas: world.areas }, extraRules: [], warmStoreDirectory: directory }) });
    try {
      await new Promise((resolve, reject) => {
        worker.once('error', reject);
        worker.on('message', function ready(message) { if (message.type === 'ready') { worker.off('message', ready); resolve(); } });
      });
      const cancellation = new SharedArrayBuffer(4);
      // Interactive work queued before the partner phase: the shared flag asks only the partner to yield.
      if (skipPartner) Atomics.store(new Int32Array(cancellation), 0, 2);
      const reply = new Promise((resolve, reject) => {
        worker.once('error', reject);
        worker.on('message', message => { if (message.id === 1 && !message.type) resolve(message); });
      });
      worker.postMessage({ id: 1, type: 'predict', state, memberId: 'a', chunkId: '12342', input: 'input', predictionProgress: true, previewProgress: true, cancellation });
      return await reply;
    } finally { await worker.terminate(); }
  }
  const results = async () => (await readdir(path.join(directory, 'results')).catch(() => [])).filter(name => !name.startsWith('.'));

  const skipped = await preview(true);
  assert.equal(skipped.error, undefined);
  assert.ok(skipped.result?.delta, 'the owner Preview is still served');
  assert.equal(skipped.partnerUnlockReuse, undefined, 'the partner pair was skipped');
  assert.deepEqual(await results(), [], 'an owner-only reply never enters the warm store');

  const revisited = await preview(false);
  assert.equal(revisited.error, undefined);
  assert.ok(revisited.partnerUnlockReuse?.duoJSON, 'revisiting rebuilds the partner pair instead of restoring an incomplete Preview');
  assert.equal(revisited.partnerUnlockReuse.memberId, 'b');
  assert.ok((await results()).length > 0, 'the complete pair is persisted');

  const restored = await preview(false);
  assert.ok(restored.partnerUnlockReuse?.duoJSON, 'a restored Preview keeps its partner pair');
});

test('a held served Preview skips its partner for another lane on a 1-calculator pool, and a later save does not follow it', async t => {
  const workers = [];
  const scheduler = await createTaskScheduler({ maxCalculators: 1, eligibilityProofSeeding: false, workerFactory() {
    const worker = new EventEmitter();
    worker.messages = [];
    worker.postMessage = message => worker.messages.push(message);
    worker.terminate = async () => { worker.terminated = true; worker.emit('exit', 0); };
    workers.push(worker);
    queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [], supports: ['evaluate', 'predict'] }));
    return worker;
  } });
  t.after(() => scheduler.close());
  const sent = type => workers.flatMap(worker => worker.messages.filter(message => message.type === type).map(message => ({ worker, message })));
  const before = createGroupState([{ id: 'actor1', name: 'Synth 1', unlocked: ['12341'] }, { id: 'reed', name: 'Synth 2', unlocked: ['12343'] }]);
  const after = structuredClone(before); after.revision = before.revision + 1; after.members[0].unlocked.push('12342');

  const preview = scheduler.evaluate(before, 'actor1', 'predict', '12342', 'preview', 'same');
  await until(() => sent('predict').length === 1, () => 'Preview was not dispatched');
  const { worker: producer, message } = sent('predict')[0];
  const flag = () => Atomics.load(new Int32Array(message.cancellation), 0);
  producer.emit('message', { id: message.id, type: 'prediction-prepared', result: { delta: { tasksAdded: [] } }, evaluationMs: 1 });
  await preview;
  assert.equal(sent('skip-partner').length, 0, 'nothing waits yet');

  // Foreground work in another lane queues for the only calculator.
  const foreground = scheduler.evaluate(before, 'actor1', 'evaluate', undefined, 'foreground', 'same', undefined, [], 'play-v1');
  await until(() => sent('skip-partner').length === 1, () => 'the pool did not ask the served Preview to skip its partner');
  assert.equal(sent('skip-partner')[0].message.id, message.id);
  assert.equal(flag(), 2, 'only the partner pair yields');
  assert.equal(sent('cancel').length, 0);
  assert.equal(producer.terminated, undefined, 'yielding never terminates the served Preview calculator');
  assert.equal(workers.length, 1);

  // A save after the skip: the peer must not wait for a partner pair that will never arrive.
  const foregroundSettled = foreground.then(value => value, error => error);
  const peer = scheduler.evaluate(after, 'reed', 'evaluate', undefined, 'peer', 'after', undefined, [], 'play-v1', undefined, 'duo');
  // The skipped producer finishes owner-only, as worker.mjs does after skip-partner.
  // Without that reply only the advisory cancelled grace would free the calculator.
  producer.emit('message', { id: message.id, result: { delta: { tasksAdded: [] } }, evaluationMs: 1 });
  const answer = async memberId => {
    let found;
    await until(() => (found = workers.flatMap(worker => worker.messages.filter(value => value.type === 'evaluate' && value.memberId === memberId)
      .map(value => ({ worker, message: value }))).at(-1)), () => `${memberId} never reached an ordinary evaluation`, 3000);
    found.worker.emit('message', { id: found.message.id, result: { tasks: [{ id: `${memberId}-ordinary` }] }, evaluationMs: 1 });
  };
  await answer('actor1');
  await foregroundSettled;
  await answer('reed');
  const peerResult = await peer;
  assert.equal(peerResult.hit, false);
  assert.deepEqual(peerResult.result.tasks, [{ id: 'reed-ordinary' }], 'the peer is served by ordinary evaluation');
  assert.equal(producer.terminated, undefined, 'the owner-only reply released the calculator without a grace kill');
  assert.equal(workers.length, 1);
});

test('coldSolverHit describes only a fresh solver run: scheduler cache hits and cached timings report false', async t => {
  const workers = [];
  const scheduler = await createTaskScheduler({ eligibilityProofSeeding: false, workerFactory() {
    const worker = new EventEmitter();
    worker.messages = [];
    worker.postMessage = message => worker.messages.push(message);
    worker.terminate = async () => { worker.emit('exit', 0); };
    workers.push(worker);
    queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [], supports: ['evaluate'] }));
    return worker;
  } });
  t.after(() => scheduler.close());
  const state = { revision: 0, rules: {}, members: [{ id: 'actor1', unlocked: [], selected: [], pendingRoll: [] }] };
  const evaluate = () => scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'list', 'input');
  const fresh = evaluate();
  let dispatched;
  await until(() => (dispatched = workers.flatMap(worker => worker.messages.filter(value => value.type === 'evaluate').map(value => ({ worker, message: value })))[0]),
    () => 'evaluation was not dispatched');
  dispatched.worker.emit('message', { id: dispatched.message.id, type: 'progress', coldSolverHit: true });
  dispatched.worker.emit('message', { id: dispatched.message.id, result: { tasks: [] }, evaluationMs: 1 });
  const computed = await fresh;
  assert.equal(computed.hit, false);
  assert.equal(computed.coldSolverHit, true, 'a fresh solver run reports its hit');
  const cached = await evaluate();
  assert.equal(cached.hit, true);
  assert.equal(cached.coldSolverHit, false, 'a scheduler cache hit ran no solver');

  const dir = await mkdtemp(path.join(tmpdir(), 'phase1-cache-cold-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const collector = await openLiveTimings(dir, { now: () => 1800000000000, flushMs: 600000 });
  collector.record('tasks-play', 3, { source: 'cache', coldSolverHit: true });
  collector.record('tasks-play', 400, { source: 'computed', coldSolverHit: true });
  const row = collector.summary().windows['24h'].find(value => value.action === 'tasks-play');
  assert.equal(row.cached, 1);
  assert.equal(row.coldSolverHit, 1, 'only the computed reply counts as a solver hit');
  await collector.close();
});

test('buildRealShapeDuoState derives completed tasks and quests from the engine catalogue and the control scope binds to WASM', () => {
  const catalogueDefinitions = structuredClone(definitions);
  catalogueDefinitions.challenges.Quest = {
    'Synthetic quest one': { Chunks: [ids[0]] },
    'Synthetic quest two': { Chunks: [ids[1]] },
  };
  catalogueDefinitions.challenges.Extra['Synthetic gamma'] = { Chunks: [ids[2]] };
  const world = buildWorld(catalogueDefinitions);
  const catalogueTasks = createTaskEngine(catalogueDefinitions).catalogue;
  assert.ok(catalogueTasks.some(task => task.category?.toLowerCase() === 'quest'), 'the engine catalogue contains quests');
  for (const scope of ['real-shape', 'control']) {
    const state = buildRealShapeDuoState({ world, definitions: catalogueDefinitions, createGroupState, catalogueTasks, scope, unlockedCount: 2,
      completedTaskCount: 2, completedQuestCount: 1 });
    assert.doesNotThrow(() => validateState(state), scope);
    const [player1] = state.members;
    assert.equal(player1.completedTasks.length, 3, scope);
    assert.equal(Object.keys(player1.questProgress).length, 1, scope);
    for (const id of player1.completedTasks) assert.ok(state.tasks.some(task => task.id === id), `${scope}: ${id} has a task row`);
    const problems = state.members.flatMap(member => stateScopeProblems(state, member.id, { maxMembers: 5 }));
    assert.deepEqual(problems, [], `the ${scope} save binds to the WASM solver`);
  }
});

// A fake calculator that never answers a cancel, so only the grace watchdog
// can release it. Retirements are read from the lifecycle observer.
async function graceFixture(t, supports, options = {}) {
  const clock = manualClock(), workers = [], retirements = [];
  const scheduler = await createTaskScheduler({ eligibilityProofSeeding: false, deadlineClock: clock, maxRestarts: 3, ...options,
    onCalculatorLifecycle: ({ event, reason }) => { if (event === 'retirement') retirements.push(reason); },
    workerFactory() {
      const worker = new EventEmitter();
      worker.messages = [];
      worker.postMessage = message => worker.messages.push(message);
      worker.terminate = async () => { worker.terminated = true; worker.emit('exit', 0); };
      workers.push(worker);
      queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [], supports }));
      return worker;
    } });
  t.after(() => scheduler.close());
  const sent = type => workers.flatMap(worker => worker.messages.filter(message => message.type === type).map(message => ({ worker, message })));
  return { clock, workers, retirements, scheduler, sent };
}

test('cancelled-grace timing: resident reads and sandbox keep 25 ms, an advisory Preview waits PREDICT_CANCELLED_GRACE_MS', async t => {
  assert.equal(RESIDENT_CANCELLED_GRACE_MS, 25);
  assert.equal(CANCELLED_GRACE_MS, 25);
  assert.equal(PREDICT_CANCELLED_GRACE_MS, 4000);
  const before = createGroupState([{ id: 'actor1', name: 'Synth 1', unlocked: ['12341'] }]);

  await t.test('a preempted resident read retires after RESIDENT_CANCELLED_GRACE_MS', async t => {
    const { clock, retirements, scheduler, sent } = await graceFixture(t, ['evaluate', 'chunk-planning', 'resident-chunk-planning']);
    const plan = scheduler.evaluate(before, 'actor1', 'chunk-planning', '12342', 'plan', 'same').catch(error => error);
    await until(() => sent('chunk-planning').length === 1, () => 'resident planning was not dispatched');
    const { worker, message } = sent('chunk-planning')[0];
    assert.equal(message.residentOnly, true);
    // Foreground work preempts the resident read; the calculator never replies.
    const foreground = scheduler.evaluate(before, 'actor1', 'evaluate', undefined, 'list', 'same').catch(error => error);
    await until(() => sent('cancel').length === 1, () => 'resident read was not cancelled');
    await clock.advance(RESIDENT_CANCELLED_GRACE_MS - 1);
    assert.equal(worker.terminated, undefined, 'still inside the resident grace');
    await clock.advance(1);
    await until(() => worker.terminated, () => 'resident grace did not retire the stuck calculator');
    assert.deepEqual(retirements, ['resident-cancelled-grace']);
    void plan; void foreground;
  });

  for (const [type, graceMs] of [['sandbox', CANCELLED_GRACE_MS], ['predict', PREDICT_CANCELLED_GRACE_MS]]) {
    await t.test(`an abandoned pooled ${type} retires after ${graceMs} ms when another lane needs the calculator`, async t => {
      const { clock, retirements, scheduler, sent } = await graceFixture(t, ['evaluate', 'predict', 'sandbox'], { maxCalculators: 1 });
      const controller = new AbortController();
      const advisory = scheduler.evaluate(before, 'actor1', type, '12342', `${type}-key`, 'same', controller.signal).catch(error => error);
      await until(() => sent(type).length === 1, () => `${type} was not dispatched`);
      const { worker } = sent(type)[0];
      controller.abort();
      assert.equal((await advisory).name, 'AbortError');
      await until(() => sent('cancel').length === 1, () => `${type} was not cancelled`);
      // Foreground work asks the pool for the only calculator; the cancelled
      // advisory job keeps it for its grace so a cooperative reply can release it.
      const foreground = scheduler.evaluate(before, 'actor1', 'evaluate', undefined, 'list', 'same').catch(error => error);
      await new Promise(resolve => setImmediate(resolve));
      await clock.advance(graceMs - 1);
      assert.equal(worker.terminated, undefined, `still inside the ${type} grace`);
      assert.deepEqual(retirements, []);
      await clock.advance(1);
      await until(() => worker.terminated, () => `${type} grace did not retire the stuck calculator`);
      assert.deepEqual(retirements, ['cancelled-grace']);
      void foreground;
    });
  }

  await t.test('a cooperative Preview reply inside the advisory grace keeps its calculator', async t => {
    const { clock, workers, retirements, scheduler, sent } = await graceFixture(t, ['evaluate', 'predict'], { maxCalculators: 1 });
    const controller = new AbortController();
    const advisory = scheduler.evaluate(before, 'actor1', 'predict', '12342', 'predict-key', 'same', controller.signal).catch(error => error);
    await until(() => sent('predict').length === 1, () => 'Preview was not dispatched');
    const { worker, message } = sent('predict')[0];
    controller.abort(); await advisory;
    const foreground = scheduler.evaluate(before, 'actor1', 'evaluate', undefined, 'list', 'same');
    await new Promise(resolve => setImmediate(resolve));
    // Well past the 25 ms that used to kill it, the calculator answers the cancel.
    await clock.advance(1000);
    assert.equal(worker.terminated, undefined);
    worker.emit('message', { id: message.id, result: { cancelled: true }, evaluationMs: 1 });
    let dispatched;
    await until(() => (dispatched = sent('evaluate').find(value => value.message.memberId === 'actor1' && value.worker === worker)),
      () => 'foreground work never reached the released calculator');
    dispatched.worker.emit('message', { id: dispatched.message.id, result: { tasks: [] }, evaluationMs: 1 });
    await foreground;
    await clock.advance(PREDICT_CANCELLED_GRACE_MS);
    assert.equal(worker.terminated, undefined);
    assert.deepEqual(retirements, []);
    assert.equal(workers.length, 1);
  });
});

// Real worker and WASM solver: the second evaluation has a different snapshot
// input, so it misses the worker snapshot cache but hits the eligibility cache
// with a result the solver produced earlier. Only the first ran the solver.
const nativeColdSolver = await (async () => {
  if (!selectedDataset.capabilities?.cacheWalking) return null;
  try {
    const loaded = await loadDatasetInputs(selectedDataset, { loadTaskMap: false });
    const nativeDefinitions = prepareServerDefinitions(JSON.parse(loaded.definitionBytes), selectedDataset, { reviewedOverlays: true });
    return { definitions: nativeDefinitions, world: buildWorld(nativeDefinitions, { dataset: selectedDataset, reviewedOverlays: true }) };
  } catch { return null; }
})();

test('a worker eligibility-cache hit does not report coldSolverHit; only a fresh solver acceptance does', { skip: nativeColdSolver ? false : 'needs the native cache-walking dataset', timeout: 300000 }, async t => {
  const { definitions: nativeDefinitions, world } = nativeColdSolver;
  const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), {
    env: { ...process.env, RS3_WASM_SOLVER: '1' }, resourceLimits: TASK_WORKER_RESOURCE_LIMITS,
    workerData: { definitions: nativeDefinitions, datasetSelection: selectedDataset.workerSelection(), datasetDigest: selectedDataset.digest,
      playV2: true, datasetOptions: { reviewedOverlays: true }, preparedDatasetStages: preparedDefinitionStages(nativeDefinitions),
      world: { chunks: world.chunks, areas: world.areas, surface: world.surface }, extraRules: [] },
  });
  t.after(() => worker.terminate());
  for (;;) { const [message] = await once(worker, 'message'); if (message.type === 'ready') break; }
  const state = createGroupState([{ id: 'p1', name: 'P1', unlocked: ['12850', '12851'] }]);
  let sequence = 0;
  async function evaluate(input) {
    const id = ++sequence, progress = [];
    worker.postMessage({ id, type: 'evaluate', state, memberId: 'p1', input, reportProgress: true });
    for (;;) {
      const [reply] = await once(worker, 'message');
      if (reply.id !== id) continue;
      if (reply.type === 'progress') { progress.push(reply); continue; }
      if (reply.type) continue;
      assert.equal(reply.error, undefined, reply.error?.message);
      return { reply, coldSolverHit: progress.some(message => message.coldSolverHit === true) };
    }
  }
  const fresh = await evaluate('first-input');
  assert.equal(fresh.coldSolverHit, true, 'the first evaluation is a fresh solver acceptance');
  const replay = await evaluate('second-input');
  assert.equal(replay.coldSolverHit, false, 'an eligibility-cache replay ran no solver');
  assert.deepEqual(replay.reply.result.tasks.map(row => [row.id, row.status]), fresh.reply.result.tasks.map(row => [row.id, row.status]));
});

test('preview-partner timing starts when the partner starts and is not recorded for a skipped partner', async t => {
  const clock = manualClock(), workers = [], records = [];
  const scheduler = await createTaskScheduler({ eligibilityProofSeeding: false, idleClock: clock,
    timings: { record: (action, ms, metadata) => records.push({ action, ms, metadata }) },
    workerFactory() {
      const worker = new EventEmitter();
      worker.messages = [];
      worker.postMessage = message => worker.messages.push(message);
      worker.terminate = async () => { worker.emit('exit', 0); };
      workers.push(worker);
      queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [], supports: ['evaluate', 'predict'] }));
      return worker;
    } });
  t.after(() => scheduler.close());
  const state = createGroupState([{ id: 'actor1', name: 'Synth 1', unlocked: ['12341'] }, { id: 'reed', name: 'Synth 2', unlocked: ['12341'] }]);
  const sent = type => workers.flatMap(worker => worker.messages.filter(message => message.type === type).map(message => ({ worker, message })));
  const result = { delta: { tasksAdded: [] } };
  const partnerRecords = () => records.filter(record => record.action === 'preview-partner');

  // Served after 100 ms in the queue and owner calculation; the partner takes 40 ms.
  const first = scheduler.evaluate(state, 'actor1', 'predict', '12342', 'first', 'same');
  await until(() => sent('predict').length === 1, () => 'first Preview was not dispatched');
  const { worker, message } = sent('predict')[0];
  await clock.advance(100);
  worker.emit('message', { id: message.id, type: 'prediction-prepared', result, evaluationMs: 100 });
  await first;
  await clock.advance(40);
  worker.emit('message', { id: message.id, type: 'progress', partnerColdSolverHit: true });
  worker.emit('message', { id: message.id, result, evaluationMs: 140 });
  await until(() => partnerRecords().length === 1, () => `no preview-partner timing: ${JSON.stringify(records)}`);
  assert.equal(partnerRecords()[0].ms, 40, 'measured from partner start, not queuedAt');
  assert.equal(partnerRecords()[0].metadata.coldSolverHit, true, 'reports the partner solver observation');

  // A served Preview whose partner yields to queued interactive work never produced a pair.
  const second = scheduler.evaluate(state, 'actor1', 'predict', '12343', 'second', 'same');
  await until(() => sent('predict').length === 2, () => 'second Preview was not dispatched');
  const skipped = sent('predict')[1].message;
  worker.emit('message', { id: skipped.id, type: 'prediction-prepared', result, evaluationMs: 1 });
  await second;
  const third = scheduler.evaluate(state, 'actor1', 'predict', '12344', 'third', 'same');
  await until(() => sent('skip-partner').length === 1, () => 'queued work did not skip the partner');
  await clock.advance(30);
  worker.emit('message', { id: skipped.id, result, evaluationMs: 31 });
  await until(() => sent('predict').length === 3, () => 'third Preview was not dispatched');
  assert.equal(partnerRecords().length, 1, 'a skipped partner is not recorded');
  const last = sent('predict')[2].message;
  worker.emit('message', { id: last.id, type: 'prediction-prepared', result, evaluationMs: 1 });
  await third;
  worker.emit('message', { id: last.id, result, evaluationMs: 1 });
  await until(() => partnerRecords().length === 2, () => 'the unskipped partner was not recorded');
  assert.equal(partnerRecords()[1].ms, 0);

  // Explicit worker signal: partnerSkipped suppresses preview-partner (solo / warm restore).
  const fourth = scheduler.evaluate(state, 'actor1', 'predict', '12345', 'fourth', 'same');
  await until(() => sent('predict').length === 4, () => 'fourth Preview was not dispatched');
  const soloLike = sent('predict')[3].message;
  worker.emit('message', { id: soloLike.id, type: 'prediction-prepared', result, evaluationMs: 1 });
  await fourth;
  worker.emit('message', { id: soloLike.id, type: 'progress', partnerSkipped: true });
  worker.emit('message', { id: soloLike.id, result, evaluationMs: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(partnerRecords().length, 2, 'partnerSkipped prevents recording preview-partner');
});

test('cross-lane preemption skips partner when foreground was already waiting before owner reply', async t => {
  const { scheduler, sent } = await graceFixture(t, ['evaluate', 'predict'], { maxCalculators: 1 });
  const duo = createGroupState([{ id: 'actor1', name: 'Synth 1', unlocked: ['12341'] }, { id: 'reed', name: 'Synth 2', unlocked: ['12341'] }]);
  const preview = scheduler.evaluate(duo, 'actor1', 'predict', '12342', 'p1', 'same');
  await until(() => sent('predict').length === 1, () => 'predict was not dispatched');
  const { worker, message } = sent('predict')[0];
  // Queue foreground BEFORE the owner Preview reply arrives.
  const fg = scheduler.evaluate(duo, 'actor1', 'evaluate', undefined, 'fg1', 'same');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent('skip-partner').length, 0, 'not yet eligible to yield before owner reply');
  // Owner reply arrives -> pool already has interactive foreground waiting -> skip-partner fires immediately!
  worker.emit('message', { id: message.id, type: 'prediction-prepared', result: { delta: { tasksAdded: [] } }, evaluationMs: 5 });
  await preview;
  await until(() => sent('skip-partner').length === 1, () => 'skip-partner was not sent for already-waiting foreground');
  assert.equal(Atomics.load(new Int32Array(message.cancellation), 0), 2, 'atomic skip-partner flag set to 2');
  assert.equal(worker.terminated, undefined, 'worker was not killed');
  worker.emit('message', { id: message.id, result: { delta: { tasksAdded: [] } }, evaluationMs: 6 });
  await until(() => sent('evaluate').length === 1, () => 'foreground never acquired released calculator');
  const fgMsg = sent('evaluate')[0].message;
  worker.emit('message', { id: fgMsg.id, result: { tasks: [] }, evaluationMs: 1 });
  await fg;
});

test('already-owned multi-member Preview does not persist a pairless warm-store entry', async t => {
  const warmDir = await mkdtemp(path.join(tmpdir(), 'phase1-owned-warm-'));
  t.after(() => rm(warmDir, { recursive: true, force: true }));
  const world = buildWorld(definitions);
  const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), {
    workerData: genericWorkerData({ definitions, warmStoreDirectory: warmDir, world: { chunks: world.chunks, areas: world.areas }, extraRules: [] }),
  });
  t.after(() => worker.terminate());
  for (;;) { const [message] = await once(worker, 'message'); if (message.type === 'ready') break; }
  const duo = createGroupState([
    { id: 'actor1', name: 'Synth 1', unlocked: [ids[0]] },
    { id: 'actor2', name: 'Synth 2', unlocked: [ids[1]] },
  ]);
  const progress = [];
  worker.postMessage({ id: 1, type: 'predict', state: duo, memberId: 'actor1', chunkId: ids[0], input: 'owned-preview',
    predictionProgress: true, previewProgress: true, reportProgress: true });
  for (;;) {
    const [reply] = await once(worker, 'message');
    if (reply.id !== 1) continue;
    if (reply.type === 'progress') { progress.push(reply); continue; }
    if (reply.type) continue;
    assert.equal(reply.error, undefined, reply.error?.message);
    assert.equal(reply.partnerUnlockReuse, undefined);
    break;
  }
  assert.ok(progress.some(m => m.partnerSkipped === true), 'already-owned Preview signals partnerSkipped');
  const resultFiles = await readdir(path.join(warmDir, 'results')).catch(() => []);
  assert.equal(resultFiles.filter(name => !name.startsWith('.')).length, 0, 'no pairless warm-store entry persisted');
});
