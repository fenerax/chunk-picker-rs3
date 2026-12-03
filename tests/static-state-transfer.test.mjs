import { genericWorkerData } from './helpers/worker-dataset.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createGroupState } from '../app/core/state.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { createStaticStateResolver, staticFieldDigest, staticStateTransfer } from '../app/tasks/static-state-transfer.mjs';
import { createStateSnapshotCache, retainedDataBytes } from '../app/tasks/retained-data.mjs';
import { createIdentityDictionary } from '../app/tasks/identity-dictionary.mjs';
import { warmResultKey } from '../app/tasks/warm-results.mjs';
import { createTaskScheduler } from '../app/tasks/scheduler.mjs';
import { EventEmitter } from 'node:events';

// Synthetic in-memory fixtures only; no store, server, or captured save.
function encoder() {
  const tokens = new WeakMap();
  return { fieldJSON: (key, value) => JSON.stringify(value),
    tokenFor: (value, json) => { if (!tokens.has(value)) tokens.set(value, staticFieldDigest(json)); return tokens.get(value); },
    bytesFor: (value, json) => Buffer.byteLength(json) };
}
function shared(text) {
  const bytes = Buffer.from(text), buffer = new SharedArrayBuffer(bytes.length);
  Buffer.from(buffer).set(bytes); return buffer;
}
const syntheticState = revision => ({ schemaVersion: 1, revision, rules: { synthetic: true }, members: [{ id: 'player1', unlocked: [String(revision)] }],
  tasks: [{ id: 'synthetic-task', label: 'Synthetic ✓ task' }], identityRegistry: { entries: { one: { id: 'one' } } }, history: [], legacy: { maps: {} } });

test('static delta rebuilds the exact document from resident values and fails closed on every mismatch', () => {
  const encode = encoder(), first = syntheticState(1), next = { ...syntheticState(2), tasks: first.tasks, identityRegistry: first.identityRegistry, legacy: first.legacy };
  const firstTransfer = staticStateTransfer(first, encode), transfer = staticStateTransfer(next, encode);
  assert.deepEqual(transfer.fields.map(([key]) => key), ['tasks', 'identityRegistry', 'legacy']);
  assert.deepEqual(transfer.fields.map(field => field[1]), firstTransfer.fields.map(field => field[1]), 'unchanged values keep their token');
  const fullBytes = Buffer.byteLength(JSON.stringify(next));
  const resolver = createStaticStateResolver();
  assert.equal(resolver.validate(transfer, fullBytes), transfer);
  assert.equal(resolver.resolve(transfer, []), undefined, 'nothing resident: full parse');
  const parsed = JSON.parse(JSON.stringify(first));
  resolver.remember(parsed, resolver.validate(firstTransfer, Buffer.byteLength(JSON.stringify(first))));
  const rebuilt = resolver.resolve(transfer, [parsed]);
  assert.equal(JSON.stringify(rebuilt), JSON.stringify(next), 'same keys, order and content as the full document');
  for (const key of ['tasks', 'identityRegistry', 'legacy']) assert.equal(rebuilt[key], parsed[key], `${key} reuses the resident value`);
  // A changed field gets a new token and therefore misses.
  const changed = { ...next, tasks: [...next.tasks, { id: 'other' }] }, changedTransfer = staticStateTransfer(changed, encode);
  assert.notEqual(changedTransfer.fields[0][1], transfer.fields[0][1]);
  assert.equal(resolver.resolve(resolver.validate(changedTransfer, Buffer.byteLength(JSON.stringify(changed))), [parsed]), undefined);
  // Size bookkeeping must add up to the full bytes, or the full bytes win.
  assert.equal(resolver.validate(transfer, fullBytes + 1), undefined);
  const wrongBytes = { delta: transfer.delta, fields: transfer.fields.map(([key, token, bytes], index) => [key, token, index ? bytes : bytes + 1]) };
  assert.equal(resolver.resolve(wrongBytes, [parsed]), undefined);
  // A delta that does not carry the placeholder, or is not JSON, misses.
  const text = Buffer.from(transfer.delta).toString();
  for (const delta of [text.replace('"tasks":0', '"tasks":1'), text.replace('"tasks":0', '"tazks":0'), `${text.slice(0, -1)}x`]) {
    assert.equal(resolver.resolve({ delta: shared(delta), fields: transfer.fields }, [parsed]), undefined);
  }
  // A rejected delta (bad placeholder, same-length content mismatch, mismatched field bytes, or mismatched non-static field)
  // must never register its bindings on fallback parse.
  const freshResolver = createStaticStateResolver();
  const badPlaceholder = { delta: shared(text.replace('"tasks":0', '"tasks":1')), fields: firstTransfer.fields };
  const wrongTasksSameBytes = { ...first, tasks: [{ id: 'different-id!!', label: 'Different ✓ task' }] };
  assert.equal(Buffer.byteLength(JSON.stringify(wrongTasksSameBytes.tasks)), Buffer.byteLength(JSON.stringify(first.tasks)));
  assert.equal(freshResolver.remember(wrongTasksSameBytes, badPlaceholder), false);
  assert.equal(freshResolver.remember(wrongTasksSameBytes, firstTransfer), false, 'valid-looking delta with same-length different content must not register');
  assert.equal(freshResolver.has(wrongTasksSameBytes.tasks), false);
  assert.equal(freshResolver.resolve(transfer, [wrongTasksSameBytes]), undefined, 'rejected delta must never poison later reuse');
  const mismatchedFieldBytes = { delta: firstTransfer.delta, fields: firstTransfer.fields.map(([key, token, bytes], i) => [key, token, i === 0 ? bytes + 1 : bytes]) };
  assert.equal(freshResolver.remember(JSON.parse(JSON.stringify(first)), mismatchedFieldBytes), false);
  const mismatchedNonStatic = { ...first, revision: 999 };
  assert.equal(freshResolver.remember(mismatchedNonStatic, firstTransfer), false);
  for (const invalid of [null, [], { delta: transfer.delta }, { delta: new ArrayBuffer(4), fields: transfer.fields },
    { delta: transfer.delta, fields: [] }, { delta: transfer.delta, fields: [['history', transfer.fields[0][1], 2]] },
    { delta: transfer.delta, fields: [['tasks', 'not-a-token', 2]] }, { delta: transfer.delta, fields: [transfer.fields[0], transfer.fields[0]] },
    { delta: transfer.delta, fields: transfer.fields, extra: true }]) assert.throws(() => resolver.validate(invalid, fullBytes), TypeError);
});

test('real worker rebuilds shared-JSON state from resident static fields and falls back to the full bytes per picker', async t => {
  const definitions = { chunks: { '12850': { Object: { 'Test ore': true } }, '12851': {} },
    sections: { '12850': { '0': ['12851'] }, '12851': { '0': ['12850'] } },
    walkableChunks: ['12850', '12851'], walkableChunksF2P: ['12850', '12851'],
    challenges: { Mining: { 'Mine test ore': { Level: 1, Primary: true, Objects: ['Test ore'] } } } };
  const world = buildWorld(definitions);
  const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), {
    workerData: genericWorkerData({ definitions, world: { chunks: world.chunks, surface: world.surface }, skillGuideCatalogue: { skills: [], tasks: [] } }),
  });
  t.after(() => worker.terminate());
  const requests = new Map();
  await new Promise((resolve, reject) => {
    worker.once('error', reject);
    worker.on('message', message => {
      if (message.type === 'ready') { resolve(); return; }
      const complete = requests.get(message.id);
      if (complete && message.type === undefined) { requests.delete(message.id); complete(message); }
    });
  });
  let id = 0;
  const send = options => new Promise(resolve => { requests.set(++id, resolve); worker.postMessage({ id, type: 'area-check', memberId: 'player1', chunkId: { chunkIds: ['12850'], asMembers: false }, ...options }); });
  const encode = encoder(), first = createGroupState([{ id: 'player1', name: 'Player 1', unlocked: ['12851'] }]);
  const message = (state, input, transfer, text = JSON.stringify(state)) => ({ stateTransport: 'json-shared-v1', stateJSON: shared(text),
    stateJSONBytes: Buffer.byteLength(text), stateRevision: state.revision, stateMemberIds: ['player1'], input,
    snapshotKey: JSON.stringify([state.revision, input]), stateStatic: transfer });
  const pickerId = 'p_' + 'b'.repeat(32), otherPicker = 'p_' + 'c'.repeat(32);
  const firstReply = await send({ pickerId, ...message(first, 'input-1', staticStateTransfer(first, encode)) });
  assert.equal(firstReply.error, undefined); assert.equal(firstReply.result.stateRevision, 0);
  // Same static values at the next revision. The full bytes are deliberately
  // unparseable: a reply proves the worker rebuilt from the delta instead.
  const next = { ...first, revision: 1 }, transfer = staticStateTransfer(next, encode);
  const unparseable = 'x'.repeat(Buffer.byteLength(JSON.stringify(next)));
  const hit = await send({ pickerId, ...message(next, 'input-2', transfer, unparseable) });
  assert.equal(hit.error, undefined); assert.equal(hit.result.stateRevision, 1);
  // Another picker never resolves this picker's resident values.
  const foreign = await send({ pickerId: otherPicker, ...message({ ...next, revision: 2 }, 'input-3', staticStateTransfer({ ...next, revision: 2 }, encode), unparseable) });
  assert.equal(foreign.error?.name, 'TypeError'); assert.match(foreign.error.message, /state JSON is invalid/);
  // An unknown digest (changed static content) falls back to the full bytes.
  const replaced = { ...next, revision: 3, tasks: [{ id: 'added-task', label: 'Added' }] }, miss = staticStateTransfer(replaced, encode);
  const fallback = await send({ pickerId, ...message(replaced, 'input-4', miss, 'x'.repeat(Buffer.byteLength(JSON.stringify(replaced)))) });
  assert.equal(fallback.error?.name, 'TypeError'); assert.match(fallback.error.message, /state JSON is invalid/);
  const full = await send({ pickerId, ...message(replaced, 'input-4', miss) });
  assert.equal(full.error, undefined); assert.equal(full.result.stateRevision, 3);
  // Static metadata never travels without the complete bytes or with owned transport.
  const bare = message(next, 'input-5', transfer); delete bare.stateJSON;
  assert.equal((await send({ pickerId, ...bare })).error?.name, 'TypeError');
  assert.equal((await send({ pickerId, ...message(next, 'input-6', { delta: transfer.delta }) })).error?.name, 'TypeError');
});

test('state snapshot charges reuse only caller-established immutable children and never undercharge mutable ones', () => {
  const identity = createIdentityDictionary(Object.freeze({ synthetic: Object.freeze({ id: 'synthetic', label: 'payload'.repeat(40) }) }));
  const first = { ...syntheticState(1), identity }, next = { ...syntheticState(2), tasks: first.tasks, identity };
  const cost = state => retainedDataBytes([state]) + retainedDataBytes(['k']) + 256;
  const immutable = new WeakSet([first.tasks, identity]);
  const cache = createStateSnapshotCache({ maxEntries: 4, isImmutableChild: value => immutable.has(value) });
  cache.set('k', first); assert.equal(cache.bytes, cost(first));
  cache.clear(); cache.set('k', next); assert.equal(cache.bytes, cost(next), 'memoized immutable fields charge exactly one fresh walk');
  // Overlapping immutable fields are charged once per field, never less than a fresh walk.
  const overlap = { revision: 3, a: first.tasks, b: first.tasks };
  cache.clear(); cache.set('k', overlap); assert(cache.bytes >= cost(overlap));
  // Accessors, symbols and non-plain roots keep the complete reference walk.
  const accessor = Object.defineProperty({ revision: 4 }, 'tasks', { get: () => first.tasks, enumerable: true });
  cache.clear(); cache.set('k', accessor); assert.equal(cache.bytes, cost(accessor));
  assert.deepEqual(cache.entries().map(([key]) => key), ['k']);
  // Without caller-established immutability, mutating a shared child must never undercharge.
  const mutableTasks = [];
  const defaultCache = createStateSnapshotCache({ maxEntries: 4 });
  defaultCache.set('k', { revision: 1, tasks: mutableTasks });
  defaultCache.clear();
  for (let i = 0; i < 100; i++) mutableTasks.push({ id: `task-${i}`, label: 'grown-payload' });
  const grown = { revision: 2, tasks: mutableTasks };
  defaultCache.set('k', grown);
  assert.equal(defaultCache.bytes, cost(grown), 'mutable child is walked fresh and charged accurately');
});

test('warm keys digest static fields once per immutable value without losing any input', () => {
  const namespace = 'f'.repeat(64), digests = new WeakMap(), state = syntheticState(1);
  const request = { type: 'roll-pool', state, memberId: 'player1', input: 'input' };
  const key = warmResultKey(namespace, request);
  assert.match(key, /^[a-f0-9]{64}$/);
  assert.equal(warmResultKey(namespace, request, digests), key, 'memoized and fresh digests agree');
  assert.equal(warmResultKey(namespace, { ...request, state: { ...state, revision: 2, members: state.members } }, digests),
    warmResultKey(namespace, { ...request, state: { ...state, revision: 2 } }));
  for (const changed of [{ tasks: [] }, { identityRegistry: { entries: {} } }, { legacy: { maps: { other: {} } } }, { legacy: null }, { history: [{ revision: 1 }] }]) {
    assert.notEqual(warmResultKey(namespace, { ...request, state: { ...state, ...changed } }), key, Object.keys(changed)[0]);
  }
  // A static key moved into the remaining state cannot alias its digest form.
  assert.notEqual(warmResultKey(namespace, { ...request, state: { ...state, tasks: undefined, other: state.tasks } }), key);
  // Key order (moving a static field across a non-static field) changes the warm key.
  const reordered = { schemaVersion: state.schemaVersion, revision: state.revision, tasks: state.tasks, rules: state.rules,
    members: state.members, identityRegistry: state.identityRegistry, history: state.history, legacy: state.legacy };
  assert.notEqual(warmResultKey(namespace, { ...request, state: reordered }), key, 'field ordering must change warm key');
  // An own __proto__ property on a JSON-parsed state must not be dropped.
  const withProto = JSON.parse(JSON.stringify(state).replace('{', '{"__proto__":{"marker":1},'));
  assert.notEqual(warmResultKey(namespace, { ...request, state: withProto }), key, 'own __proto__ property must change warm key');
});

test('preferGzip preserves original Accept-Encoding identity fallback under compression budget pressure', async () => {
  const { createRepresentation, sendRepresentation } = await import('../app/http-response.mjs');
  const { createResponseCacheBudget } = await import('../app/response-cache-budget.mjs');
  const payload = Buffer.from(JSON.stringify({ state: { revision: 1 }, tasks: { format: 'play-v2' } }));
  const sendWith = async acceptEncoding => {
    const rep = createRepresentation(payload, { cacheControl: 'private, no-store' });
    rep.encodingBudget = createResponseCacheBudget({ maxBytes: 1024, maxEncodingBytes: 0 });
    let status, headers, body;
    const response = {
      destroyed: false,
      writeHead(code, hdrs) { status = code; headers = hdrs; },
      end(buf) { body = buf; },
    };
    await sendRepresentation({ method: 'POST', aborted: false, headers: { 'accept-encoding': acceptEncoding } }, response, rep, { conditional: false, preferGzip: true });
    return { status, headers, body };
  };
  const fallback = await sendWith('br, gzip');
  assert.equal(fallback.status, 200);
  assert.equal(fallback.headers['Content-Encoding'], undefined, 'falls back to identity instead of failing with 503');
  assert.deepEqual(JSON.parse(fallback.body.toString('utf8')), { state: { revision: 1 }, tasks: { format: 'play-v2' } });
  await assert.rejects(() => sendWith('gzip, identity;q=0'), error => error.code === 'RESPONSE_ENCODING_BUSY');
});

test('scheduler drops optional stateStatic delta when full input fits maxQueuedInputBytes on its own', async t => {
  const work = [], waiting = [];
  const nextJob = () => work.length ? Promise.resolve(work.shift()) : new Promise(resolve => waiting.push(resolve));
  const st = syntheticState(1), fullJSON = JSON.stringify(st), fullShared = shared(fullJSON);
  const transfer = staticStateTransfer(st, encoder());
  const deltaBytes = transfer.delta.byteLength;
  assert(deltaBytes > 50);
  // Set cap so the full snapshot + metadata fits without deltaBytes, but exceeds with deltaBytes.
  const maxQueuedInputBytes = fullShared.byteLength + 160 + Math.floor(deltaBytes / 2);
  const scheduler = await createTaskScheduler({
    idleMs: 1000000, maxRestarts: 0, maxQueuedInputBytes,
    workerFactory() {
      const worker = new EventEmitter();
      worker.terminate = async () => { worker.emit('exit', 0); };
      worker.postMessage = message => {
        if (!message.id || ['cancel', 'supersede'].includes(message.type)) return;
        const job = { worker, message };
        if (waiting.length) waiting.shift()(job); else work.push(job);
      };
      queueMicrotask(() => worker.emit('message', { type: 'ready', supports: ['evaluate', 'roll-pool'], catalogue: [] }));
      return worker;
    },
  });
  t.after(() => scheduler.close());
  const picker = scheduler.forPicker('p_' + '1'.repeat(32));
  const first = picker.evaluate({ revision: 1, members: [{ id: 'player1' }] }, 'player1', 'evaluate', undefined, 'k1', 'in1', undefined, [], 'play-v1',
    { stateJSON: fullShared, stateStatic: transfer, inputKey: 'in1' });
  const job1 = await nextJob();
  const second = picker.evaluate({ revision: 1, members: [{ id: 'player1' }] }, 'player1', 'roll-pool', undefined, 'k2', 'in2', undefined, [], 'full',
    { stateJSON: fullShared, stateStatic: transfer, inputKey: 'in2' });
  job1.worker.emit('message', { id: job1.message.id, result: { tasks: [] }, evaluationMs: 0 });
  assert.deepEqual((await first).result, { tasks: [] });
  const job2 = await nextJob();
  assert.equal(job2.message.stateStatic, undefined, 'optional delta dropped under tight queue cap instead of 429');
  job2.worker.emit('message', { id: job2.message.id, result: { eligible: [] }, evaluationMs: 0 });
  assert.deepEqual((await second).result, { eligible: [] });
});

test('scheduler reclaims earlier queued optional deltas before refusing a later job under maxQueuedInputBytes', async t => {
  const work = [], waiting = [];
  const nextJob = () => work.length ? Promise.resolve(work.shift()) : new Promise(resolve => waiting.push(resolve));
  const st = syntheticState(1), fullJSON = JSON.stringify(st), fullShared = shared(fullJSON);
  const transfer = staticStateTransfer(st, encoder());
  const deltaBytes = transfer.delta.byteLength;
  // Cap fits two full queued inputs, plus one optional delta, but NOT two full inputs + delta.
  const singleBaseEstimate = fullShared.byteLength + 170;
  const maxQueuedInputBytes = singleBaseEstimate * 2 + Math.floor(deltaBytes / 2);
  const scheduler = await createTaskScheduler({
    idleMs: 1000000, maxRestarts: 0, maxQueuedInputBytes,
    workerFactory() {
      const worker = new EventEmitter();
      worker.terminate = async () => { worker.emit('exit', 0); };
      worker.postMessage = message => {
        if (!message.id || ['cancel', 'supersede'].includes(message.type)) return;
        const job = { worker, message };
        if (waiting.length) waiting.shift()(job); else work.push(job);
      };
      queueMicrotask(() => worker.emit('message', { type: 'ready', supports: ['evaluate', 'roll-pool'], catalogue: [] }));
      return worker;
    },
  });
  t.after(() => scheduler.close());
  const picker1 = scheduler.forPicker('p_' + '2'.repeat(32));
  const picker2 = scheduler.forPicker('p_' + '3'.repeat(32));
  const activeJob = picker1.evaluate({ revision: 1, members: [{ id: 'player1' }] }, 'player1', 'evaluate', undefined, 'a1', 'in1', undefined, [], 'play-v1',
    { stateJSON: fullShared, stateStatic: transfer, inputKey: 'in1' });
  const job1 = await nextJob();
  // First queued job keeps its optional delta (plenty of room under cap).
  const queued1 = picker1.evaluate({ revision: 1, members: [{ id: 'player1' }] }, 'player1', 'roll-pool', undefined, 'q1', 'in2', undefined, [], 'full',
    { stateJSON: fullShared, stateStatic: transfer, inputKey: 'in2' });
  // Second queued job requires reclaiming queued1's optional delta to fit without 429.
  const queued2 = picker2.evaluate({ revision: 1, members: [{ id: 'player1' }] }, 'player1', 'roll-pool', undefined, 'q2', 'in3', undefined, [], 'full',
    { stateJSON: fullShared, stateStatic: transfer, inputKey: 'in3' });
  job1.worker.emit('message', { id: job1.message.id, result: { tasks: [] }, evaluationMs: 0 });
  assert.deepEqual((await activeJob).result, { tasks: [] });
  const job2 = await nextJob();
  assert.equal(job2.message.stateStatic, undefined, 'first queued job shed its optional delta so second job was not refused');
  job2.worker.emit('message', { id: job2.message.id, result: { eligible: ['a'] }, evaluationMs: 0 });
  assert.deepEqual((await queued1).result, { eligible: ['a'] });
  const job3 = await nextJob();
  assert.equal(job3.message.stateStatic, undefined);
  job3.worker.emit('message', { id: job3.message.id, result: { eligible: ['b'] }, evaluationMs: 0 });
  assert.deepEqual((await queued2).result, { eligible: ['b'] });
});
