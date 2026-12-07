import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { once } from 'node:events';
import { createGroupState } from '../app/core/state.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { genericWorkerData } from './helpers/worker-dataset.mjs';

const definitions = { challenges: { Extra: { Alpha: { Chunks: ['12850'] }, Beta: { Chunks: ['12851'] }, Draft: { Chunks: ['12852'] } } },
  drops: {}, equipment: {}, codeItems: {}, chunks: { '12850': {}, '12851': {}, '12852': {} },
  walkableChunks: ['12850','12851','12852'], walkableChunksF2P: ['12850','12851','12852'] };
function state(index) {
  const value = createGroupState(['one','two'].map(id => ({ id, name: `Player ${index}`, unlocked: [index % 2 ? '12851' : '12850'] })));
  value.tasks = [{ id: 'custom:cache', category: 'Custom', label: `Picker ${index}` }];
  return value;
}
// Observe the retained graph and ledger at reply time without adding production
// protocol fields. The loader fails closed if the cache implementation moves.
const accountingProbe = `
import { registerHooks } from 'node:module';
import { parentPort } from 'node:worker_threads';
const measures = [];
let ledger;
globalThis.__cacheAccounting = { measures, encodes: 0, setLedger: value => { ledger = value; } };
registerHooks({ load(url, context, next) {
  const result = next(url, context);
  let source = String(result.source), anchor, replacement;
  if (url.endsWith('/tasks/serialized-snapshot-cache.mjs')) {
    const wire = 'const wire = (value, checkpoint = noCheckpoint) => {';
    if (!source.includes(wire)) throw new Error('Snapshot wire probe anchor changed.');
    source = source.replace(wire, wire + ' globalThis.__cacheAccounting.encodes++;');
    anchor = 'const stage = (key, value, _state, owner) => {';
    replacement = \`
  globalThis.__cacheAccounting.measures.push(() => [...entries].map(([key, record]) => {
      if (Object.keys(record).some(key => !['bytes', 'owner', 'cost', 'value', 'heapCost'].includes(key))) throw new Error('Unknown retained representation.');
      const { snapshot, deferred, mapLocations } = record.value ? { snapshot: record.value, deferred: context(record.value.baseline), mapLocations: locations(record.value.baseline) } : decode(record.bytes);
      let minimum;
      if (record.value) {
        const meter = createSnapshotHeapMeter();
        meter.visit({ ...snapshot, predict: undefined }); meter.visit(deferred); meter.visit(locations(snapshot.baseline));
        minimum = meter.bytes + (record.bytes?.buffer.byteLength ?? 0);
      } else minimum = serializedSnapshotBytes(key, record.owner, record.bytes);
      if (record.cost < minimum) throw new Error('Retained snapshot is undercharged.');
      return { projectionOnly: !snapshot.baseline && !!snapshot.playResult, sandbox: !!snapshot.playResult,
        ownsState: !!deferred?.state, owner: 'picker:' + record.owner,
        cost: record.cost, mapLocations };
    }));\` + anchor;
  } else if (url.endsWith('/tasks/worker.mjs')) {
    // Observe settled residency: admissions queued behind the reply run first.
    anchor = 'const engineOptions = ';
    replacement = 'globalThis.__cacheAccounting.settle = () => bookkeeping.drain();\\n' + anchor;
  } else if (url.endsWith('/tasks/eligibility-cache.mjs')) {
    anchor = 'const retained = new Map();';
    replacement = anchor + \`
  globalThis.__cacheAccounting.setLedger(() => [...retained.values()].map(({ cost, owner }) => ({ cost, owner })));\`;
  } else return result;
  if (!source.includes(anchor)) throw new Error('Cache accounting probe anchor changed.');
  return { ...result, source: source.replace(anchor, replacement) };
} });
const post = parentPort.postMessage.bind(parentPort);
parentPort.postMessage = (message, ...rest) => {
  if (message.id !== undefined) globalThis.__cacheAccounting.settle();
  if (message.id !== undefined) message = { ...message,
    accounting: { measured: measures.flatMap(measure => measure()), charged: ledger(), encodes: globalThis.__cacheAccounting.encodes } };
  return post(message, ...rest);
};
`;
async function fixture(t, cacheBytes, accounting = false, hotSnapshots) {
  const world = buildWorld(definitions);
  const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), {
    env: { ...process.env, ...(cacheBytes ? { RS3_CALCULATOR_CACHE_BYTES: String(cacheBytes) } : {}),
      ...(hotSnapshots !== undefined ? { RS3_CALCULATOR_HOT_SNAPSHOTS: String(hotSnapshots) } : {}) },
    workerData: genericWorkerData({ definitions, world: { chunks: world.chunks, surface: world.surface } }),
    ...(accounting ? { execArgv: ['--import', 'data:text/javascript,' + encodeURIComponent(accountingProbe)] } : {}),
  });
  t.after(() => worker.terminate());
  assert.equal((await once(worker, 'message'))[0].type, 'ready');
  let sequence = 0;
  return async (picker, memberId, parameters) => {
    const response = once(worker, 'message');
    // Deliberately collide revision, member IDs, opaque input and draft across
    // all pickers. Only the picker namespace separates complete snapshots.
    worker.postMessage({ id: ++sequence, pickerId: `picker-${picker}`, state: state(picker), memberId, input: 'same', ...parameters });
    const message = (await response)[0];
    assert.equal(message.error, undefined);
    if (parameters.resultTransport === 'json-shared-v1') return message;
    return accounting ? { ...message.result, accounting: message.accounting } : message.result;
  };
}

test('compact evaluations charge and encode their map locations in one snapshot admission', async t => {
  const send = await fixture(t, 1024 * 1024, true, 0);
  const request = { type: 'evaluate', resultTransport: 'json-shared-v1', resultView: 'play-v1' };
  const cold = await send(0, 'one', request);
  const play = JSON.parse(Buffer.from(cold.playJSON).toString());
  assert.ok(Object.keys(play.taskLocations).length > 0, 'exercise a nonempty location projection');
  assert.equal(cold.accounting.encodes, 1, 'the baseline must not be encoded before locations are ready');
  assert.equal(cold.accounting.measured.length, 1);
  assert.deepEqual(cold.accounting.measured[0].mapLocations, play.taskLocations);
  const warm = await send(0, 'one', request);
  assert.equal(warm.accounting.encodes, 1, 'an unchanged evaluation reuses its charged bytes');
  assert.deepEqual(normalize(JSON.parse(Buffer.from(warm.playJSON).toString())), normalize(play));
});
const normalize = result => {
  const copy = structuredClone(result);
  delete copy.cache;
  if (copy.metrics) delete copy.metrics.elapsedMs;
  if (copy.result?.metrics) delete copy.result.metrics.elapsedMs;
  return copy;
};

test('eight duo pickers retain 16 isolated complete snapshots with identical member IDs and revisions', async t => {
  const send = await fixture(t), expected = new Map();
  for (let picker = 0; picker < 8; picker++) for (const member of ['one','two']) {
    const cold = await send(picker, member, { type: 'death-estimates', chunkIds: [] });
    assert.equal(cold.cache.baselineHit, false);
    expected.set(`${picker}:${member}`, normalize(await send(picker, member, { type: 'evaluate' })));
  }
  assert.notDeepEqual(expected.get('0:one'), expected.get('1:one'));
  for (let picker = 0; picker < 8; picker++) for (const member of ['one','two']) {
    assert.equal((await send(picker, member, { type: 'death-estimates', chunkIds: [] })).cache.baselineHit, true);
    assert.deepEqual(normalize(await send(picker, member, { type: 'evaluate' })), expected.get(`${picker}:${member}`));
  }
});

test('16 sandbox drafts remain warm and cannot reuse another picker’s state', async t => {
  const send = await fixture(t), expected = new Map();
  const draft = { type: 'sandbox', chunkId: { changes: { unlockChunks: ['12852'] } } };
  for (let picker = 0; picker < 8; picker++) for (const member of ['one','two']) {
    const cold = await send(picker, member, draft);
    assert.equal(cold.cache.hypotheticalHit, false);
    expected.set(`${picker}:${member}`, normalize(cold));
  }
  assert.notDeepEqual(expected.get('0:one'), expected.get('1:one'));
  for (let picker = 0; picker < 8; picker++) for (const member of ['one','two']) {
    const warm = await send(picker, member, draft);
    assert.equal(warm.cache.baselineHit, true);
    assert.equal(warm.cache.hypotheticalHit, true);
    assert.deepEqual(normalize(warm), expected.get(`${picker}:${member}`));
  }
});

test('complete and sandbox caches share a bounded byte LRU under picker churn', async t => {
  const send = await fixture(t, 1024 * 1024), request = { type: 'sandbox', chunkId: { changes: { unlockChunks: ['12852'] } } };
  for (let picker = 0; picker < 64; picker++) await send(picker, 'one', request);
  await send(0, 'one', request);
  assert.equal((await send(0, 'one', request)).cache.hypotheticalHit, true);
  await send(64, 'one', request);
  const retained = await send(0, 'one', request);
  assert.equal(retained.cache.baselineHit, true);
  assert.equal(retained.cache.hypotheticalHit, true);
  const evicted = await send(1, 'one', request);
  assert.equal(evicted.cache.baselineHit, false);
  assert.equal(evicted.cache.hypotheticalHit, false);
});


test('empty sandbox retained projections are charged to their owning cache before reply', async t => {
  const limit = 256 * 1024, send = await fixture(t, limit, true);
  const sum = rows => rows.reduce((total, row) => total + row.cost, 0);
  let maxEntries = 0;
  for (let input = 0; input < 48; input++) {
    const { accounting: { measured, charged }, cache } = await send(input % 2, 'one', {
      type: 'sandbox', input: String(input), chunkId: { changes: {} },
    });
    assert.equal(cache.baselineHit, false);
    const snapshots = charged.filter(row => row.owner !== 'eligibility');
    assert.ok(measured.length > 0, 'exercise retained snapshots, not oversized bypass');
    assert.equal(sum(measured), sum(snapshots), 'measured snapshot payload must equal the charged payload');
    assert.ok(sum(charged) <= limit, 'shared budget');
    assert.ok(sum(measured) <= limit - Math.floor(limit / 3), 'snapshot pool budget');
    for (const owner of new Set(measured.map(row => row.owner))) {
      assert.ok(sum(measured.filter(row => row.owner === owner)) <= Math.floor(limit / 2), 'per-picker budget');
    }
    maxEntries = Math.max(maxEntries, measured.length);
  }
  assert.ok(maxEntries > 1 && maxEntries < 48, 'multiple inputs must be retained and then evicted');
});

test('sandbox drafts retain reusable baselines without owning deferred view state', async t => {
  const send = await fixture(t, 1024 * 1024, true);
  const draft = { changes: { unlockChunks: ['12852'] } };
  const request = { type: 'sandbox', chunkId: draft };
  const cold = await send(0, 'one', request);
  const warm = await send(0, 'one', request);
  assert.equal(cold.cache.hypotheticalHit, false);
  assert.equal(warm.cache.hypotheticalHit, true);
  assert.ok(warm.accounting.measured.some(row => row.sandbox && !row.ownsState), 'retain the full reusable draft without its unused deferred-view state');
  const content = ({ accounting, prediction, ...value }) => normalize(value);
  assert.deepEqual(content(warm), content(cold));
  const detailedRequest = { type: 'sandbox', chunkId: { ...draft, previewChunkId: '12851', planningChunkId: '12852' } };
  const detailed = await send(0, 'one', detailedRequest);
  const control = await send(0, 'one', { ...detailedRequest, input: 'uncached-control' });
  assert.equal(detailed.cache.hypotheticalHit, true);
  assert.deepEqual(content(detailed), content(control));
  assert.deepEqual(detailed.prediction.delta, control.prediction.delta);
  assert.deepEqual(detailed.prediction.coverage, control.prediction.coverage);
  const plainAgain = await send(0, 'one', request);
  assert.deepEqual(content(plainAgain), content(cold));
  for (const reply of [cold, warm, detailed, control, plainAgain]) {
    const { measured, charged } = reply.accounting;
    const sum = rows => rows.reduce((total, row) => total + row.cost, 0);
    assert.equal(sum(measured), sum(charged.filter(row => row.owner !== 'eligibility')));
    assert.ok(sum(charged) <= 1024 * 1024);
  }
});


test('shared picker workers retain ordinary projections within the same ledger', async t => {
  const send = await fixture(t, 1024 * 1024, true), request = { type: 'sandbox', chunkId: { changes: { unlockChunks: ['12852'] } } };
  await send(0, 'one', request);
  const second = await send(1, 'one', request), warm = await send(1, 'one', request);
  assert.ok(second.accounting.measured.some(row => row.projectionOnly));
  assert.equal(warm.cache.baselineHit, true); assert.equal(warm.cache.hypotheticalHit, true);
  const { measured, charged } = warm.accounting;
  assert.equal(measured.reduce((n, row) => n + row.cost, 0), charged.filter(row => row.owner !== 'eligibility').reduce((n, row) => n + row.cost, 0));
  assert.ok(charged.reduce((n, row) => n + row.cost, 0) <= 1024 * 1024);
});


test('shared picker workers keep a planning draft baseline across a plain request', async t => {
  const send = await fixture(t, 1024 * 1024, true), draft = { changes: { unlockChunks: ['12852'] } };
  const planningRequest = { type: 'sandbox', chunkId: { ...draft, planningChunkId: '12852' } };
  // A second picker on the worker makes ordinary drafts eligible for trimming.
  await send(1, 'one', { type: 'sandbox', chunkId: draft });
  const sandboxRows = reply => reply.accounting.measured.filter(row => row.sandbox && row.owner === 'picker:picker-0');
  const planned = await send(0, 'one', planningRequest);
  assert.ok(sandboxRows(planned).length > 0 && sandboxRows(planned).every(row => !row.projectionOnly), 'planning keeps its baseline');
  const plain = await send(0, 'one', { type: 'sandbox', chunkId: draft });
  assert.equal(plain.cache.hypotheticalHit, true);
  assert.ok(sandboxRows(plain).every(row => !row.projectionOnly), 'a plain hit does not trim a draft that served planning');
  const again = await send(0, 'one', planningRequest), control = await send(0, 'one', { ...planningRequest, input: 'uncached-control' });
  assert.equal(again.cache.hypotheticalHit, true);
  assert.deepEqual(again.planning, control.planning);
});


test('cached detailed and ordinary drafts stay warm when valid admission evicts the current baseline', async t => {
  const request = { type: 'sandbox', chunkId: { changes: { unlockChunks: ['12852'] }, previewChunkId: '12851', planningChunkId: '12852' } };
  const control = await fixture(t, 1024 * 1024, true), expected = await control(0, 'one', request);
  const draftCost = expected.accounting.measured.find(row => row.sandbox).cost;
  const send = await fixture(t, 2 * (draftCost + 256), true), cold = await send(0, 'one', request);
  assert.equal(cold.accounting.measured.filter(row => !row.sandbox).length, 0, 'valid final admission may evict the current baseline');
  const warm = await send(0, 'one', request), ordinary = await send(0, 'one', { type: 'sandbox', chunkId: { changes: { unlockChunks: ['12852'] } } });
  assert.equal(warm.cache.baselineHit, false); assert.equal(warm.cache.hypotheticalHit, true);
  assert.equal(ordinary.cache.baselineHit, false); assert.equal(ordinary.cache.hypotheticalHit, true);
  const content = ({ accounting, prediction, ...value }) => normalize(value);
  assert.deepEqual(content(cold), content(expected)); assert.deepEqual(content(warm), content(expected));
  assert.deepEqual(warm.prediction.delta, expected.prediction.delta);
  for (const value of [cold, warm, ordinary]) {
    const { measured, charged } = value.accounting;
    assert.equal(measured.reduce((n, row) => n + row.cost, 0), charged.filter(row => row.owner !== 'eligibility').reduce((n, row) => n + row.cost, 0));
    assert.ok(charged.reduce((n, row) => n + row.cost, 0) <= 2 * (draftCost + 256));
  }
});
