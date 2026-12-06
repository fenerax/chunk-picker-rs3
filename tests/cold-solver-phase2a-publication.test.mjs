// @test full solo
// Closure-solver phase 2A background publication: per-variant FIFO queue,
// cooldown re-arming, and live worker eviction-before-load recovery. Separated
// from tests/cold-solver-phase2a.test.mjs so timing-sensitive worker/timer
// tests receive 50x PR stability proof without re-running deterministic WASM/JS
// parity differentials 50 times per shard. All states are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions, preparedDefinitionStages } from '../app/dataset-pipeline.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { EARLY_TRAVEL_UNLOCKS_RULE } from '../app/data/settings.mjs';
import { createColdSolverPublication, coldSolverVariantKey, coldSolverPackRequest, COLD_SOLVER_DEFAULT_VARIANT } from '../app/tasks/cold-solver/pack-publication.mjs';

const DEFAULT = COLD_SOLVER_DEFAULT_VARIANT;
const GUIDE_CORRECTIONS = 'true:true:false:false', GUIDE_ALL = 'true:true:true:false', EARLY = 'false:false:false:true';

// value: '0', '1' or undefined (unset: cached mode).
const withMode = (value, run) => {
  const before = process.env.RS3_WASM_SOLVER;
  if (value === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = value;
  try { return run(); } finally { if (before === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = before; }
};

test('variant keys and maintenance requests keep the default wire shape', () => {
  assert.equal(coldSolverVariantKey(undefined), DEFAULT);
  assert.equal(coldSolverVariantKey(null), DEFAULT);
  assert.equal(coldSolverVariantKey(GUIDE_ALL), GUIDE_ALL);
  for (const invalid of ['', 'true:true', 'yes:no:no:no', 'true:true:true:true:true', 7, {}]) assert.equal(coldSolverVariantKey(invalid), undefined, String(invalid));
  assert.deepEqual(coldSolverPackRequest(DEFAULT), { type: 'cold-solver-pack' });
  assert.deepEqual(coldSolverPackRequest(EARLY), { type: 'cold-solver-pack', coldSolverVariant: EARLY });
});

test('publication queues missing variants FIFO, deduplicates them, runs one at a time and disables only a variant it cannot store', async t => {
  const keepAlive = setInterval(() => {}, 20);
  t.after(() => clearInterval(keepAlive));
  const directory = path.resolve('warm-store');
  const requests = [];
  let running = 0, maxRunning = 0, yields = 0;
  const replies = { [GUIDE_ALL]: { published: false, reason: 'memory-cap' } };
  const publication = createColdSolverPublication({ semantic: true }, { persistentDirectory: directory, delayMs: 2, rearmCooldownMs: 60000,
    run: message => {
      requests.push(message);
      running++; maxRunning = Math.max(maxRunning, running);
      const variant = coldSolverVariantKey(message.coldSolverVariant);
      const promise = new Promise((resolve, reject) => setTimeout(() => {
        running--;
        // The first Early Travel attempt yields to interactive work.
        if (variant === EARLY && yields++ === 0) reject(Object.assign(new Error('yielded'), { code: 'MAINTENANCE_YIELDED' }));
        else resolve(replies[variant] ?? { published: true, reason: 'compiled', variant });
      }, 5));
      return { promise, cancel() {} };
    } });
  const missing = coldSolverVariant => ({ id: 1, type: 'progress', coldSolverPack: 'missing', ...(coldSolverVariant ? { coldSolverVariant } : {}) });
  withMode(undefined, () => {
    publication.accept({ type: 'ready', coldSolverPack: 'missing' });
    for (const variant of [EARLY, GUIDE_CORRECTIONS, EARLY, GUIDE_ALL, GUIDE_CORRECTIONS]) {
      const message = missing(variant);
      publication.accept(message);
      assert.deepEqual([message.coldSolverPack, message.coldSolverVariant], [undefined, undefined], 'the flag and variant are consumed');
    }
    publication.accept(missing('not-a-variant'));
    publication.accept({ type: 'progress', coldSolverVariant: GUIDE_ALL });
  });
  withMode('1', () => publication.accept(missing('false:true:false:false')));
  assert.equal(publication.status, 'scheduled');
  assert.equal(requests.length, 0, 'nothing starts before the delay');
  while (publication.status === 'scheduled' || publication.status === 'running') await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(maxRunning, 1, 'one publication at a time');
  assert.deepEqual(requests, [{ type: 'cold-solver-pack' }, coldSolverPackRequest(EARLY), coldSolverPackRequest(EARLY),
    coldSolverPackRequest(GUIDE_CORRECTIONS), coldSolverPackRequest(GUIDE_ALL)], 'FIFO, deduplicated, a yielded variant keeps its place');
  assert.deepEqual([DEFAULT, EARLY, GUIDE_CORRECTIONS, GUIDE_ALL, 'false:true:false:false'].map(key => publication.variantStatus(key)),
    ['done', 'done', 'done', 'disabled', 'idle']);
  // A variant that could not be stored stays disabled; the others still publish.
  withMode(undefined, () => { publication.accept(missing(GUIDE_ALL)); publication.accept(missing(GUIDE_CORRECTIONS)); publication.accept(missing('false:true:false:false')); });
  while (publication.status === 'scheduled' || publication.status === 'running') await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(requests.slice(5), [coldSolverPackRequest('false:true:false:false')], 'disabled and recently published variants are not requeued');
  assert.equal(publication.variantStatus('false:true:false:false'), 'done');
  await publication.clear();
  assert.equal(publication.variantStatus(EARLY), 'closed');
});

test('a failed publication disables every queued variant', async t => {
  const keepAlive = setInterval(() => {}, 20);
  t.after(() => clearInterval(keepAlive));
  const requests = [];
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  const publication = createColdSolverPublication({}, { persistentDirectory: path.resolve('warm-store'), delayMs: 1,
    run: message => { requests.push(message); return { promise: Promise.reject(Object.assign(new Error('out of memory'), { name: 'RangeError' })), cancel() {} }; } });
  withMode(undefined, () => { for (const variant of [EARLY, GUIDE_ALL]) publication.accept({ type: 'progress', coldSolverPack: 'missing', coldSolverVariant: variant }); });
  while (publication.status === 'scheduled' || publication.status === 'running') await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(publication.status, 'disabled');
  assert.deepEqual(requests, [coldSolverPackRequest(EARLY)]);
  withMode(undefined, () => publication.accept({ type: 'ready', coldSolverPack: 'missing' }));
  assert.equal(publication.status, 'disabled');
  await publication.clear();
});

test('a miss reported during the rearm cooldown publishes once the cooldown ends; cancel, clear and a failure drop the wait', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 });
  const warn = console.warn; console.warn = () => {};
  t.after(() => { console.warn = warn; });
  const create = requests => createColdSolverPublication({}, { persistentDirectory: path.resolve('warm-store'), delayMs: 10, rearmCooldownMs: 1000,
    run: message => {
      requests.push(message);
      return { promise: message.coldSolverVariant === GUIDE_ALL ? Promise.reject(Object.assign(new Error('out of memory'), { name: 'RangeError' }))
        : Promise.resolve({ published: true, reason: 'compiled' }), cancel() {} };
    } });
  const miss = (publication, variant = EARLY) => withMode(undefined, () => publication.accept({ type: 'progress', coldSolverPack: 'missing', coldSolverVariant: variant }));
  // run() and its settlement chain, then the next publication's arm.
  const publish = async publication => { t.mock.timers.tick(10); await publication.settled(); for (let i = 0; i < 5; i++) await Promise.resolve(); };

  const requests = [], publication = create(requests);
  miss(publication);
  await publish(publication);
  assert.deepEqual([requests.length, publication.variantStatus(EARLY)], [1, 'done']);
  // The pack is evicted before a lane loads it; the lane reports the miss once, inside the cooldown.
  t.mock.timers.tick(400);
  miss(publication); miss(publication);
  assert.deepEqual(publication.coolingDown, [EARLY], 'the miss is kept, once');
  assert.equal(publication.status, 'done');
  t.mock.timers.tick(599);
  assert.deepEqual([requests.length, publication.status], [1, 'done'], 'nothing before the cooldown ends');
  t.mock.timers.tick(1);
  assert.deepEqual([publication.coolingDown, publication.status], [[], 'scheduled'], 'the cooldown end queues the variant without another report');
  await publish(publication);
  assert.deepEqual(requests, [coldSolverPackRequest(EARLY), coldSolverPackRequest(EARLY)]);
  assert.equal(publication.variantStatus(EARLY), 'done');
  // A miss after the cooldown re-arms at once, as before.
  t.mock.timers.tick(1000);
  miss(publication);
  assert.deepEqual([publication.coolingDown, publication.status], [[], 'scheduled']);
  await publish(publication);
  assert.equal(requests.length, 3);
  // cancel() and clear() drop a pending cooldown.
  t.mock.timers.tick(100);
  miss(publication);
  assert.deepEqual(publication.coolingDown, [EARLY]);
  publication.cancel();
  assert.deepEqual(publication.coolingDown, []);
  await publication.clear();
  t.mock.timers.tick(5000);
  assert.deepEqual([requests.length, publication.status], [3, 'closed']);

  // A fatal failure of another variant during the cooldown disables the wait too.
  const failing = [], other = create(failing);
  miss(other);
  await publish(other);
  t.mock.timers.tick(100);
  miss(other);
  miss(other, GUIDE_ALL);
  await publish(other);
  assert.deepEqual([other.status, other.coolingDown], ['disabled', []]);
  t.mock.timers.tick(5000);
  assert.deepEqual(failing, [coldSolverPackRequest(EARLY), coldSolverPackRequest(GUIDE_ALL)], 'no publication after the failure');
  await other.clear();
});

const native = await (async () => {
  if (!selectedDataset.capabilities?.cacheWalking) return null;
  try {
    const loaded = await loadDatasetInputs(selectedDataset, { loadTaskMap: false });
    const definitions = prepareServerDefinitions(JSON.parse(loaded.definitionBytes), selectedDataset, { reviewedOverlays: true });
    return { definitions, world: buildWorld(definitions, { dataset: selectedDataset, reviewedOverlays: true }) };
  } catch (error) {
    if (process.env.RS3_COLD_SOLVER_REQUIRE_NATIVE === '1') throw error;
    return null;
  }
})();
if (process.env.RS3_COLD_SOLVER_REQUIRE_NATIVE === '1' && !native) {
  throw new Error('cold-solver CI requires the native cache-walking dataset; refusing to skip publication test.');
}
const skip = native ? false : 'needs the native cache-walking dataset';

function region(start, size) {
  const { world } = native, queue = [start], found = new Set();
  while (queue.length && found.size < size) {
    const chunk = queue.shift();
    if (found.has(chunk) || !world.surface.has(chunk)) continue;
    found.add(chunk); queue.push(...[...world.neighbors.get(chunk) ?? []].sort((a, b) => a - b));
  }
  return [...found];
}
function duo(size = 20) {
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.members[0].unlocked = region('12850', size); state.members[1].unlocked = region('12854', size);
  return state;
}

async function startWorker(warmStoreDirectory, extraEnv = {}) {
  const { definitions, world } = native;
  const env = { ...process.env, ...extraEnv };
  delete env.RS3_WASM_SOLVER;
  const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), {
    env,
    workerData: { definitions, datasetSelection: selectedDataset.workerSelection(), datasetDigest: selectedDataset.digest,
      datasetOptions: { reviewedOverlays: true }, preparedDatasetStages: preparedDefinitionStages(definitions),
      world: { chunks: world.chunks, areas: world.areas, surface: world.surface }, extraRules: [], warmStoreDirectory },
  });
  for (;;) { const [message] = await once(worker, 'message'); if (message.type === 'ready') { worker.ready = message; break; } }
  return worker;
}
let sequence = 0;
// The reply and the progress messages posted for its request.
async function request(worker, message) {
  const id = ++sequence, progress = [];
  worker.postMessage({ id, ...message });
  for (;;) {
    const [reply] = await once(worker, 'message');
    if (reply.id !== id) continue;
    if (reply.type === 'progress') { progress.push(reply); continue; }
    if (reply.type) continue;
    assert.equal(reply.error, undefined, reply.error?.message);
    return { reply, progress };
  }
}

test('a cached-mode worker reports a missing variant pack, re-reports after eviction past cooldown, and picks up the published pack', { skip }, async t => {
  const directory = mkdtempSync(path.join(tmpdir(), 'rs3-cold-solver-phase2a-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const reportCooldownMs = 12000;
  const lane = await startWorker(directory, { RS3_COLD_SOLVER_REARM_COOLDOWN_MS: String(reportCooldownMs) });
  t.after(() => lane.terminate());
  assert.equal(lane.ready.coldSolverPack, 'missing', 'the default variant is reported at ready');
  const early = size => { const state = duo(size); for (const member of state.members) member.taskRules = { [EARLY_TRAVEL_UNLOCKS_RULE]: true }; return state; };
  const evaluate = (input, state) => request(lane, { type: 'evaluate', state, memberId: 'p1', input, reportProgress: true });
  const first = await evaluate('phase2a-early-1', early(18));
  const firstReportedAt = performance.now();
  const missing = first.progress.filter(message => message.coldSolverPack === 'missing');
  assert.deepEqual(missing.map(message => message.coldSolverVariant), [EARLY], 'only the newly evaluated variant is reported');
  assert.equal(first.progress.some(message => message.coldSolverHit === true), false, 'no pack, no solver run');
  const second = await evaluate('phase2a-early-2', early(17));
  assert.equal(second.progress.some(message => message.coldSolverPack === 'missing'), false, 'a reported variant is suppressed inside the cooldown');

  // The scheduler's maintenance request, in a calculator of its own.
  const publisher = await startWorker(directory);
  try {
    const { reply } = await request(publisher, coldSolverPackRequest(EARLY));
    assert.deepEqual([reply.result.published, reply.result.reason, reply.result.variant], [true, 'compiled', EARLY], JSON.stringify(reply.result));
    assert.equal(reply.result.state.variants[EARLY]?.status ?? 'idle', 'idle', 'publishing never loads the pack into the publisher');
    const again = await request(publisher, coldSolverPackRequest(EARLY));
    assert.equal(again.reply.result.reason, 'cached');
    const unknown = await request(publisher, { type: 'cold-solver-pack', coldSolverVariant: 'not-a-variant' });
    assert.deepEqual([unknown.reply.result.published, unknown.reply.result.reason], [false, 'unknown-variant']);

    // Evict the published pack before the lane loads it: once the report
    // cooldown and store recheck elapse, the lane must report the miss again
    // instead of staying stranded on JS discovery.
    rmSync(path.join(directory, 'cold-solver'), { recursive: true, force: true });
    const waitMs = Math.max(2100, reportCooldownMs + 250 - (performance.now() - firstReportedAt));
    await new Promise(resolve => setTimeout(resolve, waitMs));
    const afterEviction = await evaluate('phase2a-early-evicted', early(16));
    assert.equal(afterEviction.progress.some(message => message.coldSolverHit === true), false, 'evicted pack cannot serve the lane');
    assert.deepEqual(
      afterEviction.progress.filter(message => message.coldSolverPack === 'missing').map(message => message.coldSolverVariant),
      [EARLY],
      'a still-missing variant re-reports after cooldown so publication can recover',
    );
    const immediateRetry = await evaluate('phase2a-early-evicted-cooldown', early(15));
    assert.equal(immediateRetry.progress.some(message => message.coldSolverPack === 'missing'), false, 'repeat reports stay rate-limited inside cooldown');

    // Re-publish the evicted pack and confirm the lane loads it without restart.
    const republished = await request(publisher, coldSolverPackRequest(EARLY));
    assert.deepEqual([republished.reply.result.published, republished.reply.result.reason, republished.reply.result.variant], [true, 'compiled', EARLY]);
  } finally { await publisher.terminate(); }

  // The running lane rechecks the store and answers a new state with the solver.
  await new Promise(resolve => setTimeout(resolve, 2100));
  const third = await evaluate('phase2a-early-3', early(19));
  assert(third.progress.some(message => message.coldSolverHit === true), 'the published pack serves the lane without a restart');
  assert.equal(third.progress.some(message => message.coldSolverPack === 'missing'), false);
});
