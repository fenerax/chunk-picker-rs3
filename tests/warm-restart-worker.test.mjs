import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdir, mkdtemp, rm, readdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { canonical } from '../tools/calc-check/compare.mjs';
import { runWarmWriterProbe } from './helpers/pause-warm-writer.mjs';
process.env.RS3_DATASET = 'open-f2p';
const { ProcessWorker } = await import('../app/tasks/process-worker.mjs');
const { createWorkerPreparation } = await import('../app/tasks/prepared-collection.mjs');
const { createGroupState } = await import('../app/core/state.mjs');
const { genericWorkerData } = await import('./helpers/worker-dataset.mjs');
const { buildWorld } = await import('../app/data/world.mjs');
const definitions = { chunks: { '12341': {}, '12342': {} }, walkableChunks: ['12341', '12342'], walkableChunksF2P: ['12341', '12342'],
  challenges: { Test: { 'Synthetic task': { Chunks: ['12342'] } } } };
const world = buildWorld(definitions);
const data = directory => genericWorkerData({ definitions, world: { chunks: world.chunks, areas: world.areas }, extraRules: [], ...(directory ? { warmStoreDirectory: directory } : {}) });
const state = createGroupState([{ id: 'a', name: 'A', unlocked: ['12341'] }, { id: 'b', name: 'B', unlocked: ['12341'] }]);

for (const maxCalculators of [undefined, 1]) test(`terminated thread calculator releases its aged lock without a service restart (${maxCalculators ? 'pool' : 'lane'})`, { timeout: 20000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'warm-thread-exit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await runWarmWriterProbe(directory, 'results', `
  import { createTaskScheduler } from ${JSON.stringify(new URL('../app/tasks/scheduler.mjs', import.meta.url).href)};
  import { createWarmStore, warmHash } from ${JSON.stringify(new URL('../app/tasks/warm-store.mjs', import.meta.url).href)};
  import { genericWorkerData } from ${JSON.stringify(new URL('./helpers/worker-dataset.mjs', import.meta.url).href)};
  const state = ${JSON.stringify(state)};
  const data = () => genericWorkerData({ definitions: ${JSON.stringify(definitions)} });
  const open = () => createTaskScheduler({ workerData: data(), warmStoreDirectory: directory, maxCalculators: ${JSON.stringify(maxCalculators) ?? 'undefined'} });
  let scheduler;
  try {
  scheduler = await open();
  const pending = scheduler.evaluate(state, 'a').catch(error => error);
  const { worker, file } = await held(), partition = path.join(directory, 'results'), lock = path.join(partition, '.write-lock');
  const [token] = await readdir(lock), owner = JSON.parse(await readFile(path.join(lock, token), 'utf8'));
  assert.equal(owner.pid, process.pid);
  assert.equal(owner.threadId, worker.threadId);
  assert.match(owner.instanceId, /^[a-f0-9-]{36}$/);
  await utimes(lock, new Date(0), new Date(0));
  const contender = createWarmStore(partition), cacheKey = warmHash('synthetic replacement');
  assert.equal(contender.put(cacheKey, Buffer.from('synthetic reply')), undefined, 'an aged live thread retains exclusive ownership');
  assert.ok((await readFile(file)).length, 'contention must not prune a live writer temp file');
  assert.deepEqual(await readdir(lock), [token]);
  const started = Date.now();
  await scheduler.close(); scheduler = undefined;
  assert.ok(await pending instanceof Error);
  assert.ok(contender.put(cacheKey, Buffer.from('synthetic reply')), 'parent exit cleanup allows immediate publication');
  assert.ok(Date.now() - started < 5000, 'recovery needs neither the stale-lock minute nor a service restart');
  scheduler = await open();
  const recovered = await scheduler.evaluate(state, 'a');
  assert.ok(recovered.result);
  await scheduler.close(); scheduler = undefined;
  scheduler = await open();
  const restored = await scheduler.evaluate(state, 'a');
  assert.deepEqual(restored.resultJSON, recovered.resultJSON);
  assert.equal(restored.timingMs.engineMs, 0, 'instance identity must not invalidate persisted reply keys');
  } finally { await scheduler?.close(); }
  `);
});

test('process calculator lock failures reach service stderr once without failing requests', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'warm-worker-warning-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const blocked = path.join(directory, 'blocked'), script = path.join(directory, 'probe.mjs');
  await writeFile(blocked, 'synthetic obstruction');
  await writeFile(script, `import assert from 'node:assert/strict';
    import { once } from 'node:events';
    import { ProcessWorker } from ${JSON.stringify(new URL('../app/tasks/process-worker.mjs', import.meta.url).href)};
    import { genericWorkerData } from ${JSON.stringify(new URL('./helpers/worker-dataset.mjs', import.meta.url).href)};
    const worker = new ProcessWorker(genericWorkerData({ definitions: ${JSON.stringify(definitions)}, warmStoreDirectory: ${JSON.stringify(blocked)} }));
    try {
      const [ready] = await once(worker, 'message'); assert.equal(ready.type, 'ready');
      for (let id = 1; id <= 2; id++) {
        const reply = once(worker, 'message');
        worker.postMessage({ id, type: 'evaluate', state: ${JSON.stringify(state)}, memberId: 'a' });
        assert.equal((await reply)[0].error, undefined);
      }
    } finally { await worker.terminate(); }
  `);
  const child = spawn(process.execPath, [script], { env: { ...process.env, RS3_DATASET: 'open-f2p' }, stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
  let stderr = '';
  child.stderr.on('data', bytes => { stderr += bytes; });
  const [code] = await once(child, 'close');
  assert.equal(code, 0, stderr);
  assert.equal((stderr.match(/\[warm-store\].*lock/gi) ?? []).length, 1, stderr);
});
async function run(directory) {
  const input = data(directory), preparation = createWorkerPreparation(input, { persistentDirectory: directory });
  const worker = new ProcessWorker(preparation.input());
  try {
    const [ready] = await once(worker, 'message'); preparation.accept(ready); await preparation.settled();
    const replies = [];
    for (const extra of [{ type: 'evaluate' }, { type: 'evaluate', resultView: 'play-v1', resultTransport: 'json-shared-v1', duoSidebarProjection: true },
      { type: 'roll-pool' }, { type: 'predict', chunkId: '12342', predictionProgress: true, previewProgress: true }]) {
      const id = replies.length + 1, progress = [];
      const reply = new Promise((resolve, reject) => {
        const listener = message => { if (message.id !== id) return; if (message.type === 'prediction-prepared') { progress.push(message); return; } worker.off('message', listener); resolve(message); };
        worker.on('message', listener); worker.once('error', reject);
      });
      worker.postMessage({ id, state, memberId: 'a', input: 'input', ...extra });
      const message = await reply; assert.equal(message.error, undefined);
      const normalize = message => {
        delete message.id; delete message.evaluationMs; delete message.timingMs;
        for (const name of ['playJSON', 'duoSidebarJSON']) if (message[name]) message[name] = JSON.parse(Buffer.from(message[name]));
        for (const role of ['unlockReuse', 'partnerUnlockReuse']) if (message[role]) for (const name of ['playJSON', 'duoJSON', 'duoSidebarJSON']) message[role][name] = JSON.parse(Buffer.from(message[role][name]));
        return canonical(message);
      };
      replies.push({ final: normalize(message), progress: progress.map(normalize) });
    }
    return replies;
  } finally { await worker.terminate(); await preparation.clear(); }
}
test('process restart restores collection, full/play lists, pool and complete paired Preview without result differences', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'warm-restart-worker-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cold = await run(), seeded = await run(directory), warm = await run(directory);
  assert.deepEqual(seeded, cold); assert.deepEqual(warm, cold);
  const files = [];
  for (const partition of ['collections', 'results']) for (const file of await readdir(path.join(directory, partition))) files.push(path.join(directory, partition, file));
  assert.ok(files.length >= 5);
  for (const file of files) await writeFile(file, 'truncated');
  assert.deepEqual(await run(directory), cold, 'corrupt artifacts safely rebuild');
  assert.deepEqual(await run(directory), cold, 'rebuilt artifacts can be restored');
});

test('scheduler startup/task warm queues restore exact list bytes and revision changes miss', async t => {
  process.env.RS3_TASK_WORKER_MODE = 'process';
  const { createTaskScheduler } = await import('../app/tasks/scheduler.mjs');
  const directory = await mkdtemp(path.join(tmpdir(), 'warm-restart-scheduler-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = () => createTaskScheduler({ workerData: data(), warmStoreDirectory: directory, maxCalculators: 1 });
  let scheduler = await open();
  const first = await scheduler.evaluate(state, 'a', 'evaluate', undefined, 'list', 'input');
  await scheduler.close();
  scheduler = await open();
  t.after(() => scheduler.close());
  const admitted = scheduler.prewarmTasks(state, 'input', ['a']);
  assert.equal(admitted.queued, 1);
  const deadline = Date.now() + 10000;
  while (scheduler.getDiagnostics().queue.active || scheduler.getDiagnostics().prewarm.pending) {
    assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10));
  }
  const second = await scheduler.evaluate(state, 'a', 'evaluate', undefined, 'restored', 'input');
  assert.deepEqual(second.resultJSON, first.resultJSON, 'the full serialized result is byte-identical');
  assert.deepEqual(second.playJSON, first.playJSON);
  assert.equal(second.timingMs.engineMs, 0, 'restoration does not evaluate the engine');
  const changed = await scheduler.evaluate({ ...state, revision: state.revision + 1 }, 'a', 'evaluate', undefined, 'new-revision', 'input');
  assert.ok(changed.timingMs.engineMs > 0, 'even an unchanged input label cannot reuse another revision');
  assert.deepEqual(canonical(changed.result), canonical(first.result));
});

for (const maxCalculators of [undefined, 1]) test(`graceful shutdown flushes deferred play-v1 and roll-pool warm writes (${maxCalculators ? 'pool' : 'lane'})`, async t => {
  const { createTaskScheduler } = await import('../app/tasks/scheduler.mjs');
  const directory = await mkdtemp(path.join(tmpdir(), 'warm-deferred-close-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = () => createTaskScheduler({ workerData: data(), warmStoreDirectory: directory, ...(maxCalculators ? { maxCalculators } : {}) });
  const buf = Buffer.from(JSON.stringify(state));
  const shared = new SharedArrayBuffer(buf.length);
  Buffer.from(shared).set(buf);
  const stateInput = { stateJSON: shared, inputKey: 'input' };
  let scheduler = await open();
  const playReply = await scheduler.evaluate(state, 'a', 'evaluate', undefined, 'play-list', 'input', undefined, [], 'play-v1', stateInput);
  const poolReply = await scheduler.evaluate(state, 'a', 'roll-pool', undefined, 'roll-pool-key', 'input', undefined, [], 'full', stateInput);
  assert.ok(playReply.playJSON);
  assert.ok(poolReply.result);
  // Close immediately without waiting for the deferred bookkeeping grace timer.
  await scheduler.close();
  const warmFiles = (await readdir(path.join(directory, 'results'))).filter(name => name.endsWith('.warm'));
  assert.ok(warmFiles.length >= 2, `expected immediate close to flush play-v1 and roll-pool warm files, got ${warmFiles.length}`);
  scheduler = await open();
  t.after(() => scheduler.close());
  const restoredPlay = await scheduler.evaluate(state, 'a', 'evaluate', undefined, 'play-list-2', 'input', undefined, [], 'play-v1', stateInput);
  assert.deepEqual(restoredPlay.playJSON, playReply.playJSON);
  assert.equal(restoredPlay.timingMs.engineMs, 0, 'restored compact play-v1 reply came from warm store');
  const restoredPool = await scheduler.evaluate(state, 'a', 'roll-pool', undefined, 'roll-pool-key-2', 'input', undefined, [], 'full', stateInput);
  assert.deepEqual(restoredPool.result, poolReply.result);
  assert.equal(restoredPool.timingMs.rollPoolMs, undefined, 'restored roll-pool reply came from warm store without recomputing');
});

for (const maxCalculators of [undefined, 2]) test(`concurrent multi-calculator shutdown flushes all deferred warm writes (${maxCalculators ? 'pool' : 'lane'})`, async t => {
  const { createTaskScheduler } = await import('../app/tasks/scheduler.mjs');
  const directory = await mkdtemp(path.join(tmpdir(), 'warm-multi-close-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = () => createTaskScheduler({ workerData: data(), warmStoreDirectory: directory, ...(maxCalculators ? { maxCalculators } : {}) });
  const buf = Buffer.from(JSON.stringify(state));
  const shared = new SharedArrayBuffer(buf.length);
  Buffer.from(shared).set(buf);
  const stateInput = { stateJSON: shared, inputKey: 'input' };
  let scheduler = await open();
  // Run transported play-v1 on foreground ('a') and duo ('b') across separate calculators.
  const [replyA, replyB] = await Promise.all([
    scheduler.evaluate(state, 'a', 'evaluate', undefined, 'play-a', 'input', undefined, [], 'play-v1', stateInput, 'foreground'),
    scheduler.evaluate(state, 'b', 'evaluate', undefined, 'play-b', 'input', undefined, [], 'play-v1', stateInput, 'duo'),
  ]);
  assert.ok(replyA.playJSON);
  assert.ok(replyB.playJSON);
  await scheduler.close();
  scheduler = await open();
  t.after(() => scheduler.close());
  const restoredA = await scheduler.evaluate(state, 'a', 'evaluate', undefined, 'play-a-2', 'input', undefined, [], 'play-v1', stateInput, 'foreground');
  const restoredB = await scheduler.evaluate(state, 'b', 'evaluate', undefined, 'play-b-2', 'input', undefined, [], 'play-v1', stateInput, 'duo');
  assert.deepEqual(restoredA.playJSON, replyA.playJSON);
  assert.deepEqual(restoredB.playJSON, replyB.playJSON);
  assert.equal(restoredA.timingMs.engineMs, 0, 'foreground play-v1 restored from warm store');
  assert.equal(restoredB.timingMs.engineMs, 0, 'duo play-v1 restored from warm store');
});

for (const maxCalculators of [undefined, 1]) test(`idle retirement flushes deferred play-v1 warm writes (${maxCalculators ? 'pool' : 'lane'})`, async t => {
  const { createTaskScheduler } = await import('../app/tasks/scheduler.mjs');
  const directory = await mkdtemp(path.join(tmpdir(), 'warm-idle-flush-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = () => createTaskScheduler({ workerData: data(), warmStoreDirectory: directory, idleMs: 1, ...(maxCalculators ? { maxCalculators } : {}) });
  const buf = Buffer.from(JSON.stringify(state));
  const shared = new SharedArrayBuffer(buf.length);
  Buffer.from(shared).set(buf);
  const stateInput = { stateJSON: shared, inputKey: 'input' };
  const scheduler = await open();
  t.after(() => scheduler.close());
  const first = await scheduler.evaluate(state, 'a', 'evaluate', undefined, 'play-idle-1', 'input', undefined, [], 'play-v1', stateInput);
  assert.ok(first.playJSON);
  // Wait for the calculator to retire on its 1 ms idle timeout.
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const health = scheduler.getHealth();
    if (health.status === 'sleeping' || health.resident === false) break;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  const retired = scheduler.getHealth();
  assert.ok(retired.status === 'sleeping' || retired.resident === false, 'worker retired on idle timeout');
  const restored = await scheduler.evaluate(state, 'a', 'evaluate', undefined, 'play-idle-2', 'input', undefined, [], 'play-v1', stateInput);
  assert.deepEqual(restored.playJSON, first.playJSON);
  assert.equal(restored.timingMs.engineMs, 0, 'idle-retired play-v1 reply restored from warm store');
});

for (const maxCalculators of [undefined, 2]) test(`held write lock during multi-calculator shutdown retries skipped deferred writes (${maxCalculators ? 'pool' : 'lane'})`, async t => {
  const { createTaskScheduler } = await import('../app/tasks/scheduler.mjs');
  const directory = await mkdtemp(path.join(tmpdir(), 'warm-contended-close-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const open = () => createTaskScheduler({ workerData: data(), warmStoreDirectory: directory, ...(maxCalculators ? { maxCalculators } : {}) });
  const buf = Buffer.from(JSON.stringify(state));
  const shared = new SharedArrayBuffer(buf.length);
  Buffer.from(shared).set(buf);
  const stateInput = { stateJSON: shared, inputKey: 'input' };
  let scheduler = await open();
  const lockDir = path.join(directory, 'results', '.write-lock');
  await mkdir(lockDir, { recursive: true });
  await writeFile(path.join(lockDir, 'owner'), JSON.stringify({ pid: process.pid, threadId: 0, instanceId: 'synthetic-holder' }));
  const [replyA, replyB] = await Promise.all([
    scheduler.evaluate(state, 'a', 'evaluate', undefined, 'play-a', 'input', undefined, [], 'play-v1', stateInput, 'foreground'),
    scheduler.evaluate(state, 'b', 'evaluate', undefined, 'play-b', 'input', undefined, [], 'play-v1', stateInput, 'duo'),
  ]);
  assert.ok(replyA.playJSON);
  assert.ok(replyB.playJSON);
  // Hold the results write lock for 120 ms across the 25 ms background timer
  // while both calculators close, then release it inside the flush retry window.
  const release = setTimeout(() => { void rm(lockDir, { recursive: true, force: true }).catch(() => {}); }, 120);
  try { await scheduler.close(); } finally { clearTimeout(release); await rm(lockDir, { recursive: true, force: true }).catch(() => {}); }
  scheduler = await open();
  t.after(() => scheduler.close());
  const restoredA = await scheduler.evaluate(state, 'a', 'evaluate', undefined, 'play-a-2', 'input', undefined, [], 'play-v1', stateInput, 'foreground');
  const restoredB = await scheduler.evaluate(state, 'b', 'evaluate', undefined, 'play-b-2', 'input', undefined, [], 'play-v1', stateInput, 'duo');
  assert.deepEqual(restoredA.playJSON, replyA.playJSON);
  assert.deepEqual(restoredB.playJSON, replyB.playJSON);
  assert.equal(restoredA.timingMs.engineMs, 0, 'foreground play-v1 restored after contended shutdown');
  assert.equal(restoredB.timingMs.engineMs, 0, 'duo play-v1 restored after contended shutdown');
});
