import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker, MessageChannel } from 'node:worker_threads';
import { once } from 'node:events';
import { createDeferredBookkeeping } from '../app/tasks/deferred-bookkeeping.mjs';
import { taskId } from '../app/tasks/engine.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { genericWorkerData } from './helpers/worker-dataset.mjs';

test('deferred bookkeeping runs once per job, in order, after the current turn', async () => {
  const order = [], queue = createDeferredBookkeeping();
  queue.defer(() => order.push('a')); queue.defer(() => order.push('b'));
  order.push('reply');
  assert.equal(queue.pending, 2);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(order, ['reply', 'a', 'b']);
  assert.equal(queue.pending, 0); assert.equal(queue.completed, 2);
});

test('drain settles synchronously, tolerates re-entry and records failures without throwing', () => {
  let scheduled = 0;
  const queue = createDeferredBookkeeping({ schedule: () => { scheduled++; } }), order = [];
  queue.defer(() => { order.push(1); queue.drain(); });
  queue.defer(() => { throw new Error('synthetic admission failure'); });
  queue.defer(() => order.push(3));
  assert.equal(scheduled, 1, 'one check-phase callback serves a burst');
  queue.drain();
  assert.deepEqual(order, [1, 3]);
  assert.equal(queue.failures, 1); assert.equal(queue.lastError.message, 'synthetic admission failure');
  assert.equal(queue.pending, 0);
  // The stale scheduled callback finds nothing left to do.
  queue.drain(); assert.equal(queue.completed, 2);
});

test('an overflowing queue drains synchronously instead of growing', () => {
  const queue = createDeferredBookkeeping({ limit: 2, schedule: () => {} }), ran = [];
  for (const id of [1, 2]) queue.defer(() => ran.push(id));
  assert.equal(queue.pending, 2);
  queue.defer(() => ran.push(3));
  assert.deepEqual(ran, [1, 2, 3]); assert.equal(queue.pending, 0);
  assert.throws(() => createDeferredBookkeeping({ limit: 0 }), TypeError);
  assert.throws(() => queue.defer(undefined), TypeError);
});

const definitions = { challenges: { Extra: { Alpha: { Chunks: ['12850'] }, Beta: { Chunks: ['12851'] } } }, drops: {}, equipment: {}, codeItems: {},
  chunks: { '12850': {}, '12851': {} }, walkableChunks: ['12850', '12851'], walkableChunksF2P: ['12850', '12851'] };
const syntheticState = () => createGroupState([{ id: 'one', name: 'Synthetic Explorer', unlocked: ['12850'] }]);
const shared = value => {
  const bytes = Buffer.from(JSON.stringify(value)), result = new SharedArrayBuffer(bytes.length);
  Buffer.from(result).set(bytes); return result;
};

async function calculator(t) {
  const world = buildWorld(definitions), { port1, port2 } = new MessageChannel();
  const worker = new Worker(new URL('./helpers/deferred-bookkeeping-worker.mjs', import.meta.url), {
    workerData: { ...genericWorkerData({ definitions, world: { chunks: world.chunks, surface: world.surface } }), probePort: port2 },
    transferList: [port2] });
  t.after(async () => { port1.close(); await worker.terminate(); });
  await once(worker, 'message');
  let sequence = 0;
  const pending = new Map();
  worker.on('message', message => {
    if (message.type === 'progress') return;
    pending.get(message.id)?.(message); pending.delete(message.id);
  });
  const send = message => new Promise(resolve => {
    const id = ++sequence; pending.set(id, resolve);
    worker.postMessage({ id, memberId: 'one', type: 'evaluate', input: 'synthetic', ...message });
  });
  const probe = async command => { port1.postMessage(command); const [reply] = await once(port1, 'message'); return reply; };
  const ledgers = () => probe('read');
  return { send, ledgers, probe };
}

test('a cache reader queued behind an evaluation sees its deferred snapshot admission', async t => {
  const { send } = await calculator(t);
  const state = syntheticState(), subject = taskId('Extra', 'Alpha', definitions.challenges.Extra.Alpha);
  // Both messages are queued before the calculator turns: no check phase can
  // run between them, so only the reader's own drain can admit the snapshot.
  // Only an HTTP (json-shared-v1) evaluation defers its admission.
  const [evaluated, why] = await Promise.all([send({ state, resultTransport: 'json-shared-v1' }),
    send({ state, type: 'why-task', chunkId: subject })]);
  assert.equal(evaluated.error, undefined); assert.equal(why.error, undefined);
  assert.notDeepEqual(why.result, { unavailable: true }, 'the deferred snapshot is resident for the next reader');
  const play = JSON.parse(Buffer.from(evaluated.playJSON).toString());
  assert.equal(why.result.task.status, play.tasks.find(task => task.id === subject).status);
});

test('ledger probes drain held deferred admissions and report settled, capped charges', async t => {
  const { send, ledgers, probe } = await calculator(t);
  await probe('hold');
  const state = syntheticState(), json = shared(state);
  const reply = await send({ pickerId: 'p_' + 'a'.repeat(32), stateTransport: 'json-shared-v1', stateJSON: json, stateJSONBytes: json.byteLength,
    stateRevision: state.revision, stateMemberIds: ['one'], input: 'synthetic-json', snapshotKey: JSON.stringify([state.revision, 'synthetic-json']),
    resultTransport: 'json-shared-v1', resultView: 'play-v1' });
  assert.equal(reply.error, undefined);
  assert(reply.playJSON instanceof SharedArrayBuffer);
  // The scheduled check-phase callback is still held when the reply arrives, so
  // only ownerLedgers()'s own drain can settle the snapshot charge.
  assert((await probe('held-count')).held > 0, 'admission is still pending when the evaluation reply is sent');
  const census = await ledgers();
  assert.equal(census.error, undefined);
  const cache = census.ledgers.find(row => row.id === 'worker-cache');
  assert(cache.dimensions.every(row => row.used <= row.cap));
  assert(cache.dimensions.find(row => row.unit === 'entries').used > 0, 'the snapshot (and its proof) are charged once settled');
  assert(cache.partitions.snapshotBytes > 0);
  await probe('release');
});
