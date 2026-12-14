import test from 'node:test';
import assert from 'node:assert/strict';
import { serialize } from 'node:v8';
import { spawnSync } from 'node:child_process';
import { createEligibilityCache, createEligibilityBudget, eligibilityResultBytes } from '../app/tasks/eligibility-cache.mjs';

const state = n => ({ schemaVersion: 1, revision: 7, rules: {}, tasks: [], history: [],
  members: [{ id: 'same', name: 'Player', unlocked: [String(10000 + n)], completedTasks: [], taskStatus: {} }] });
const proof = (n, label = 'alpha', length = 11000) => ({
  tasks: [{ id: 'task', record: { label, unlocked: String(10000 + n), payload: 'x'.repeat(length) } }], metrics: { elapsedMs: 1 },
});
const call = (cache, n, compute = () => proof(n), options) => cache.evaluate(state(n), 'same', options, compute);
function entryCost(n = 0, label = 'alpha') {
  const cache = createEligibilityCache({ byteLimit: 1024 * 1024 });
  call(cache, n, () => proof(n, label));
  assert.ok(cache.bytes > 0);
  return cache.bytes;
}

test('hot play proofs isolate nested evidence and preserve aliases and hidden processing facts', () => {
  const cache = createEligibilityCache(), options = { playFastPath: true };
  const compute = () => {
    const result = proof(1, 'original', 1), row = result.tasks[0];
    row.sources = [{ locations: ['10001'] }];
    row.blockers = [{ detail: 'original' }];
    result.diagnostics = [{ row }];
    Object.defineProperty(row, 'processingPrimary', { value: true });
    Object.defineProperty(result.metrics, 'playOnly', { value: true });
    Object.defineProperty(result.metrics, 'coldSolver', { value: { passes: [1] } });
    Object.defineProperty(result, 'processing', { value: { eligibleTaskIds: ['task'] } });
    return result;
  };
  for (const hit of [false, true, true]) {
    const value = call(cache, 1, compute, options), row = value.tasks[0];
    assert.equal(value.metrics.eligibilityCacheHit, hit);
    assert.equal(value.diagnostics[0].row, row);
    assert.equal(row.record.label, 'original');
    assert.deepEqual(row.sources[0].locations, ['10001']);
    assert.equal(row.blockers[0].detail, 'original');
    assert.deepEqual(value.processing.eligibleTaskIds, ['task']);
    assert.deepEqual(value.metrics.coldSolver.passes, [1]);
    assert.equal(row.processingPrimary, true);
    assert.equal(Object.getOwnPropertyDescriptor(row, 'processingPrimary').enumerable, false);
    assert.equal(Object.getOwnPropertyDescriptor(value, 'processing').enumerable, false);
    row.record.label = 'edited'; row.blockers[0].detail = 'edited'; row.sources[0].locations.pop();
    value.processing.eligibleTaskIds.pop(); value.metrics.coldSolver.passes.push(2);
  }
});

test('hot play checks custom task admission, undo, relock, shared partners, sections and rules', () => {
  const cache = createEligibilityCache(), input = state(1);
  input.members.push({ ...state(2).members[0], id: 'partner' });
  const read = () => cache.evaluate(input, 'same', { playFastPath: true }, () => {
    const result = proof(1, input.tasks[0]?.id ?? 'ordinary', 1);
    if (!input.tasks.length) Object.defineProperty(result.metrics, 'playOnly', { value: true });
    return result;
  });
  assert.equal(read().metrics.eligibilityCacheHit, false);
  for (const id of ['custom:goal', 'rs3:task:custom:goal']) {
    assert.equal(read().metrics.eligibilityCacheHit, true);
    input.tasks.push({ id, category: 'Custom', label: 'Goal' });
    const fallback = read();
    assert.equal(fallback.metrics.playOnly, undefined);
    assert.equal(fallback.tasks[0].record.label, id);
    input.tasks.pop(); input.revision++;
    assert.equal(read().metrics.playOnly, true, 'undo restores the original proof');
  }
  input.members[1].taskStatus.task = { challengeCompleted: true };
  assert.equal(read().tasks[0].challengeSatisfied, true);
  delete input.members[1].taskStatus.task;
  assert.equal(read().tasks[0].challengeSatisfied, false);
  for (const change of [
    () => input.members[0].unlocked.pop(),
    () => input.members[1].unlocked.push('10003'),
    () => { input.members[0].sectionOverrides = { '10001-1': true }; },
    () => { input.rules['access.shared'] = false; },
  ]) {
    change();
    assert.equal(read().metrics.eligibilityCacheHit, false);
    assert.equal(read().metrics.eligibilityCacheHit, true);
  }
});

test('content keys retain 32 distinct states with colliding member IDs and revisions', () => {
  const cache = createEligibilityCache({ limit: 64, byteLimit: 1024 * 1024 });
  const expected = [];
  for (let n = 0; n < 32; n++) {
    expected.push(call(cache, n, () => proof(n, 'alpha', 1000)));
    assert.equal(expected[n].metrics.eligibilityCacheHit, false);
  }
  for (let n = 0; n < 32; n++) {
    const warm = call(cache, n, () => assert.fail('Warm state recomputed.'));
    assert.equal(warm.metrics.eligibilityCacheHit, true);
    assert.deepEqual(warm, expected[n]);
    warm.tasks[0].record.label = 'caller edit';
    assert.equal(call(cache, n).tasks[0].record.label, 'alpha');
  }
});

test('a shared byte budget evicts across variants while keeping their values isolated', () => {
  const costs = [entryCost(), entryCost(0, 'bravo'), entryCost(1)];
  const byteLimit = 2 * Math.max(...costs);
  assert.ok(3 * Math.min(...costs) > byteLimit, 'The byte budget must fit two proofs but not three.');
  const budget = createEligibilityBudget({ byteLimit });
  const a = createEligibilityCache({ limit: 4, budget }), b = createEligibilityCache({ limit: 4, budget });
  const firstA = call(a, 0), firstB = call(b, 0, () => proof(0, 'bravo'));
  assert.notDeepEqual(firstA, firstB);
  assert.equal(budget.size, 2);
  assert.ok(budget.bytes <= byteLimit);
  assert.equal(a.bytes + b.bytes, budget.bytes);
  assert.deepEqual(call(a, 0), firstA); // Touch A globally; B must be oldest.
  call(a, 1);
  assert.equal(b.size, 0);
  assert.equal(b.bytes, 0);
  assert.equal(a.size, 2);
  assert.equal(a.bytes, budget.bytes);
  const rebuiltB = call(b, 0, () => proof(0, 'bravo'));
  assert.equal(rebuiltB.metrics.eligibilityCacheHit, false);
  assert.deepEqual(rebuiltB, firstB);
  assert.ok(budget.bytes <= budget.byteLimit);
  assert.equal(a.bytes + b.bytes, budget.bytes);
});

test('entry eviction releases its charge and oversized results stay uncached', () => {
  const cost = entryCost(), budget = createEligibilityBudget({ byteLimit: 4 * cost });
  const cache = createEligibilityCache({ limit: 1, budget });
  for (const n of [0,1,0]) {
    assert.equal(call(cache, n).metrics.eligibilityCacheHit, false);
    assert.equal(cache.size, 1);
    assert.equal(cache.bytes, entryCost(n));
    assert.equal(budget.size, 1);
    assert.equal(budget.bytes, cache.bytes);
  }
  const small = createEligibilityCache({ limit: 64, byteLimit: cost - 1 });
  for (let n = 0; n < 2; n++) {
    assert.deepEqual(call(small, 0), call(createEligibilityCache(), 0));
    assert.equal(small.size, 0);
    assert.equal(small.bytes, 0);
  }
});

test('the budget charges full backing stores rather than tiny buffer slices', () => {
  const slice = Buffer.alloc(4096).subarray(0, 1);
  const budget = createEligibilityBudget({ byteLimit: slice.buffer.byteLength - 1 });
  assert.equal(budget.admit(slice, () => assert.fail('Unretained buffer evicted.')), false);
  assert.equal(budget.bytes, 0);
  assert.equal(budget.size, 0);
});

test('zero bounds and transport bypass preserve ordinary results without retention', () => {
  for (const options of [{ limit: 0 }, { byteLimit: 0 }]) {
    const cache = createEligibilityCache(options);
    assert.deepEqual(call(cache, 0), call(createEligibilityCache(), 0));
    assert.equal(cache.bytes, 0);
    assert.equal(cache.size, 0);
  }
  const cache = createEligibilityCache();
  call(cache, 0); const bytes = cache.bytes;
  assert.equal(call(cache, 0, () => proof(0), { reuseEligibility: false }).metrics.eligibilityCacheHit, false);
  assert.equal(cache.bytes, bytes);
  assert.equal(call(cache, 0).metrics.eligibilityCacheHit, true);
});

test('zero-cost buffers remain entry bounded', () => {
  const budget = createEligibilityBudget({ byteLimit: 1, entryLimit: 2 });
  let evicted = 0;
  for (let n = 0; n < 3; n++) assert.equal(budget.admit(Buffer.alloc(0), () => evicted++), true);
  assert.equal(budget.bytes, 0);
  assert.equal(budget.size, 2);
  assert.equal(evicted, 1);
});

test('invalid entry and byte bounds are rejected', () => {
  for (const value of [-1, 1.5, Infinity, NaN]) {
    assert.throws(() => createEligibilityCache({ limit: value }), TypeError);
    assert.throws(() => createEligibilityCache({ byteLimit: value }), TypeError);
    assert.throws(() => createEligibilityBudget({ byteLimit: value }), TypeError);
    assert.throws(() => createEligibilityBudget({ entryLimit: value }), TypeError);
  }
});


test('idle compression keeps large bursts fully charged without reviving evicted entries', async () => {
  const budget = createEligibilityBudget({ byteLimit: 700000, eligibilityByteLimit: 500000 });
  const a = createEligibilityCache({ limit: 8, budget }), b = createEligibilityCache({ limit: 8, budget });
  const snapshot = {};
  assert.ok(budget.admit(snapshot, () => assert.fail('proof burst displaced snapshot'), { cost: 180000, owner: 'picker:peer' }));
  for (let i = 0; i < 50; i++) {
    call(i % 2 ? a : b, i, () => proof(i, 'large', 120000));
    assert.equal(budget.bytes, a.bytes + b.bytes + 180000);
    assert.ok(a.bytes + b.bytes <= 500000); assert.ok(budget.bytes <= budget.byteLimit);
  }
  const before = a.bytes + b.bytes, size = a.size + b.size;
  assert.ok(before >= size * 120000, 'pending raw buffers have their full charge');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(a.size + b.size, size, 'idle jobs cannot resurrect evicted proofs');
  assert.ok(a.bytes + b.bytes < before);
  assert.equal(budget.bytes, a.bytes + b.bytes + 180000);
  assert.equal(call(a, 49, () => assert.fail('compacted proof recomputed')).metrics.eligibilityCacheHit, true);
  // A raw proof exceeding the owner quota takes synchronous compressed admission.
  call(a, 51, () => proof(51, 'large', 600000));
  assert.ok(a.bytes + b.bytes <= 500000); assert.ok(budget.bytes <= budget.byteLimit);
});


for (const mode of ['idle', 'small', 'oversized']) test(`compression failure preserves results and full charges (${mode})`, () => {
  // Isolate the injected native failure: an uncaught idle exception must fail
  // this test without terminating the test runner or affecting other cases.
  const source = `
    import assert from 'node:assert/strict';
    import zlib from 'node:zlib';
    import { syncBuiltinESMExports } from 'node:module';
    import { createEligibilityCache, createEligibilityBudget, eligibilityResultBytes } from ${JSON.stringify(new URL('../app/tasks/eligibility-cache.mjs', import.meta.url).href)};
    let attempts = 0;
    zlib.zstdCompressSync = () => { attempts++; throw Object.assign(new Error('Compression failed'), { code: 'ERR_ZSTD_GENERIC' }); };
    syncBuiltinESMExports();
    const state = ${state.toString()}, proof = ${proof.toString()};
    const mode = ${JSON.stringify(mode)};
    const budget = createEligibilityBudget({ byteLimit: mode === 'oversized' ? 1000 : 200000 });
    const cache = createEligibilityCache({ limit: 1, budget });
    const expected = proof(0, 'alpha', mode === 'small' ? 1000 : 120000);
    expected.tasks[0].challengeSatisfied = false;
    const call = () => cache.evaluate(state(0), 'same', undefined, () => structuredClone(expected));
    assert.deepEqual(call(), expected);
    const before = cache.bytes;
    if (mode === 'idle') assert.equal(attempts, 0);
    if (mode !== 'oversized') assert.ok(before >= expected.tasks[0].record.payload.length);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(attempts, 1);
    assert.equal(cache.bytes, before);
    assert.equal(budget.bytes, cache.bytes);
    const warm = call();
    assert.deepEqual(warm, expected);
    assert.equal(warm.metrics.eligibilityCacheHit, mode !== 'oversized');
    if (mode === 'oversized') { assert.equal(cache.size, 0); assert.equal(budget.bytes, 0); }
    else {
      assert.equal(attempts, 1, 'failed compression is not retried on hits');
      assert.ok(budget.admit(Buffer.allocUnsafeSlow(200000), () => {}));
      assert.equal(cache.size, 0); assert.equal(cache.bytes, 0);
    }
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', source], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
});

test('large proofs preserve data, aliases and hidden facts before and after idle compression', async () => {
  const budget = createEligibilityBudget({ byteLimit: 500000 }), cache = createEligibilityCache({ budget });
  const expected = proof(0, 'large', 120000);
  expected.tasks[0].record.bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
  const processing = { diagnostics: [{ detail: 'fixture' }], bytes: expected.tasks[0].record.bytes };
  Object.defineProperty(expected, 'processing', { value: processing });
  Object.defineProperty(expected.tasks[0], 'processingPrimary', { value: false });
  Object.defineProperty(expected.metrics, 'processingPasses', { value: 3, configurable: true });
  const cold = call(cache, 0, () => expected), before = cache.bytes;
  const read = () => {
    const warm = call(cache, 0, () => assert.fail('proof recomputed'));
    assert.deepEqual(warm, cold);
    assert.deepEqual(warm.processing, processing);
    assert.equal(warm.processing.bytes, warm.tasks[0].record.bytes);
    for (const [left, right, key] of [[warm, cold, 'processing'], [warm.tasks[0], cold.tasks[0], 'processingPrimary'], [warm.metrics, cold.metrics, 'processingPasses']]) {
      assert.deepEqual(Object.getOwnPropertyDescriptor(left, key), Object.getOwnPropertyDescriptor(right, key));
    }
    return warm;
  };
  read().tasks[0].record.bytes.fill(0);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(cache.bytes < before);
  assert.equal(budget.bytes, cache.bytes);
  read();
});


test('one picker keeps its newest proof raw within quota and sharing resumes compaction', async () => {
  const budget = createEligibilityBudget({ byteLimit: 4 * 1024 * 1024, eligibilityByteLimit: 2 * 1024 * 1024 });
  budget.admit({}, () => {}, { cost: 1, owner: 'picker:one' });
  const cache = createEligibilityCache({ limit: 8, budget });
  call(cache, 0, () => proof(0, 'first', 100000));
  await new Promise(resolve => setImmediate(resolve));
  const raw = cache.bytes; assert.ok(raw >= 100000, 'newest raw backing store stays fully charged');
  const cold = call(cache, 1, () => proof(1, 'second', 100000));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(cache.bytes >= 100000 && cache.bytes < 2 * raw);
  const warm = call(cache, 1, () => assert.fail('hot proof recomputed'));
  assert.deepEqual(warm, cold); warm.tasks[0].record.label = 'changed';
  assert.equal(call(cache, 1).tasks[0].record.label, 'second');
  budget.admit({}, () => {}, { cost: 1, owner: 'picker:two' });
  call(cache, 2, () => proof(2, 'third', 100000));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(cache.bytes < 100000, 'shared pickers compact every proof');
  assert.equal(budget.bytes, cache.bytes + 2); assert.ok(budget.bytes <= budget.byteLimit);
});


test('raw proof decoding isolates every host view while preserving repeated view identity', () => {
  const cache = createEligibilityCache({ byteLimit: 4 * 1024 * 1024 });
  const result = proof(0, 'views', 100000), typed = new Uint16Array([11, 22]), data = new DataView(new ArrayBuffer(8));
  data.setUint32(0, 123); result.tasks[0].record.views = [typed, typed, data, Buffer.from([3, 4])];
  call(cache, 0, () => result);
  const first = call(cache, 0), views = first.tasks[0].record.views;
  assert.equal(views[0], views[1]); views[0][0] = 99; views[2].setUint32(0, 999); views[3][0] = 88;
  const next = call(cache, 0).tasks[0].record.views;
  assert.equal(next[0], next[1]); assert.deepEqual([...next[0]], [11, 22]);
  assert.equal(next[2].getUint32(0), 123); assert.deepEqual([...next[3]], [3, 4]);
});


test('proof producer bounds include completion overlays on cold and compressed hits', async () => {
  const producerBudget = createEligibilityBudget({ byteLimit: 8 * 1024 * 1024 });
  const cache = createEligibilityCache({ budget: producerBudget });
  const cold = producerBudget.measureResult(() => call(cache, 0, () => ({ tasks: Array.from({ length: 180 }, (_, i) => ({ id: `row-${i}`,
    record: { text: ('漢' + 'slice '.repeat(100)).slice(1), wide: '漢字'.repeat(60) } })), metrics: {} })));
  const bound = eligibilityResultBytes(cold);
  assert.ok(bound >= serialize(cold).byteLength);
  await new Promise(setImmediate);
  const warm = producerBudget.measureResult(() => call(cache, 0, () => assert.fail('A proof hit must not recompute.')));
  assert.ok(eligibilityResultBytes(warm) >= serialize(warm).byteLength);
  assert.deepEqual(warm, cold);
});

test('measurement scope restores on failure and does not mark ordinary proof results', () => {
  const budget = createEligibilityBudget({ byteLimit: 1024 * 1024 }), cache = createEligibilityCache({ budget });
  assert.throws(() => budget.measureResult(() => { throw new Error('stop'); }), /stop/);
  assert.equal(budget.measuringResult, false);
  const result = call(cache, 0); assert.equal(eligibilityResultBytes(result), undefined);
});

for (const mode of ['idle', 'small', 'oversized']) test(`worker retirement never constructs an eligibility zstd handle (${mode})`, () => {
  // Contain the pre-fix native abort in a subprocess. The options getter stops
  // Node's real zstd constructor after new binding.ZstdCompress(), before init.
  // The parent retires the worker at that boundary, reproducing the CI abort
  // deterministically. Fixed workers never enter that constructor at all.
  const workerSource = `
    import assert from 'node:assert/strict';
    import { parentPort } from 'node:worker_threads';
    import zlib from 'node:zlib';
    import { syncBuiltinESMExports } from 'node:module';
    import { createEligibilityCache, createEligibilityBudget } from ${JSON.stringify(new URL('../app/tasks/eligibility-cache.mjs', import.meta.url).href)};
    const compress = zlib.zstdCompressSync;
    zlib.zstdCompressSync = (raw, options) => compress(raw, {
      ...options,
      get pledgedSrcSize() {
        parentPort.postMessage('uninitialized-handle');
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);
      },
    });
    zlib.zstdDecompressSync = () => assert.fail('Workers must not create zstd decoders either');
    syncBuiltinESMExports();
    const state = ${state.toString()}, proof = ${proof.toString()};
    const mode = ${JSON.stringify(mode)};
    const budget = createEligibilityBudget({ byteLimit: mode === 'oversized' ? 1000 : 200000 });
    const cache = createEligibilityCache({ limit: 1, budget });
    const expected = proof(0, 'alpha', mode === 'small' ? 1000 : 120000);
    const call = () => cache.evaluate(state(0), 'same', undefined, () => structuredClone(expected));
    const cold = call(), before = cache.bytes;
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(cache.bytes, before, 'raw backing stores stay charged after idle');
    assert.equal(cache.bytes, budget.bytes);
    const warm = call();
    assert.deepEqual(warm, cold);
    assert.equal(warm.metrics.eligibilityCacheHit, mode !== 'oversized');
    if (mode === 'oversized') { assert.equal(cache.size, 0); assert.equal(cache.bytes, 0); }
    else {
      assert.equal(cache.size, 1);
      assert.ok(cache.bytes >= expected.tasks[0].record.payload.length);
      assert.ok(budget.admit(Buffer.allocUnsafeSlow(200000), () => {}));
      assert.equal(cache.size, 0); assert.equal(cache.bytes, 0);
    }
    parentPort.postMessage('checked');
  `;
  const source = `
    import assert from 'node:assert/strict';
    import { Worker } from 'node:worker_threads';
    import { once } from 'node:events';
    const worker = new Worker(new URL('data:text/javascript,' + encodeURIComponent(${JSON.stringify(workerSource)})));
    const [message] = await once(worker, 'message');
    await worker.terminate();
    assert.equal(message, 'checked');
  `;
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', source], { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 0, child.stderr);
});
