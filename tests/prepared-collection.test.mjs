import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { createHash } from 'node:crypto';
import { serialize } from 'node:v8';
import { mkdtemp, writeFile, readFile, readdir, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { fork, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { preparedCollectionKey, encodePreparedCollection, decodePreparedCollection, createWorkerPreparation,
  validPreparedCollectionEntry, PREPARED_COLLECTION_LIMIT, readPreparedCollectionFile, runCollectionPublisher } from '../app/tasks/prepared-collection.mjs';
import { createCalculatorPool } from '../app/tasks/calculator-pool.mjs';
import { canonical } from '../tools/calc-check/compare.mjs';
import { runWarmWriterProbe } from './helpers/pause-warm-writer.mjs';

process.env.RS3_DATASET = 'open-f2p';
const { selectedDataset } = await import('../app/dataset-runtime.mjs');
const { createCollectionEngine } = await import('../app/tasks/collection.mjs');
const { createTaskEngine } = await import('../app/tasks/engine.mjs');
const { createGroupState } = await import('../app/core/state.mjs');
const { ProcessWorker } = await import('../app/tasks/process-worker.mjs');
const { createTaskScheduler } = await import('../app/tasks/scheduler.mjs');
const { genericWorkerData } = await import('./helpers/worker-dataset.mjs');

const definitions = {
  chunks: { '12341': { Monster: { 'Test creature': true }, Shop: { 'Test shop': true } }, '12342': {} },
  walkableChunks: ['12341', '12342'], walkableChunksF2P: ['12341', '12342'], sections: {},
  challenges: { Quest: { 'Test quest': { Chunks: ['12341'], level: 2 } } },
  drops: { 'Test creature': { 'Test table': { '1': '1/2' } } },
  shopItems: { 'Test shop': { 'Test item': true } },
  codeItems: { dropTables: { 'Test table': { 'Test item': { '1': 'Always', '2': '1/2' }, 'Test table': { '1': 'Always' } } } },
};
const init = () => genericWorkerData({ definitions, datasetOptions: { cacheWalking: false, reviewedOverlays: false } });
function state() {
  const value = createGroupState([{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }]);
  for (const member of value.members) member.unlocked = ['12341'];
  return value;
}
function prepared() {
  let snapshot;
  const collection = createCollectionEngine(definitions, { onPrepared: value => { snapshot = value; } });
  const key = preparedCollectionKey(init());
  return { collection, snapshot, key, entry: encodePreparedCollection(key, snapshot) };
}

test('preparation key covers dataset, definition bytes, dataset options and inherited stages', () => {
  const data = init(), key = preparedCollectionKey(data);
  assert.match(key, /^[a-f0-9]{64}$/);
  for (const changed of [
    { ...data, datasetDigest: '0'.repeat(64) },
    { ...data, definitions: { ...definitions, challenges: {} } },
    { ...data, datasetOptions: { reviewedOverlays: true } },
    { ...data, preparedDatasetStages: ['equipmentCorrections'] },
  ]) assert.notEqual(preparedCollectionKey(changed), key);
  const bytes = Buffer.from(JSON.stringify(definitions)), shared = new SharedArrayBuffer(bytes.length);
  Buffer.from(shared).set(bytes);
  assert.equal(preparedCollectionKey({ ...data, definitions: undefined, definitionBytes: shared }), key);
  assert.equal(preparedCollectionKey({ get datasetDigest() { throw Error('unreadable'); } }), undefined);
});

test('mismatched hashes, corrupt/truncated entries and invalid decoded shapes fall back to rebuilding', () => {
  const { entry, key } = prepared();
  assert.ok(validPreparedCollectionEntry(entry, key));
  assert.ok(entry.bytes.length < PREPARED_COLLECTION_LIMIT);
  const badBytes = Buffer.from(entry.bytes); badBytes[0] ^= 1;
  const malformed = serialize({ channels: [], catalogue: new Map([['bad', {}]]), completionGroups: new Map() });
  for (const bad of [undefined, { ...entry, key: '0'.repeat(64) }, { ...entry, sha256: '0'.repeat(64) },
    { ...entry, bytes: badBytes }, { ...entry, bytes: entry.bytes.subarray(0, 4) },
    { ...entry, bytes: malformed, sha256: createHash('sha256').update(malformed).digest('hex') },
    { get key() { throw Error('unreadable'); } }]) {
    const decoded = decodePreparedCollection(bad, key);
    assert.equal(decoded, undefined);
    assert.deepEqual(createCollectionEngine(definitions, { prepared: decoded }).catalogue, prepared().collection.catalogue);
  }
});

test('restored collection catalogue, completion families and all generator results equal a normal build', () => {
  const { entry, key, collection } = prepared();
  const restored = createCollectionEngine(definitions, { prepared: decodePreparedCollection(entry, key) });
  assert.deepEqual(restored.catalogue, collection.catalogue);
  assert.ok(Object.isFrozen(restored.catalogue));
  const engine = createTaskEngine(definitions);
  for (const switches of [{}, { 'Kill X': true }, { 'Every Drop': true }, { 'All Droptables': true }, { 'All Shops': true },
    { 'Every Drop': true, 'All Droptables': true, 'All Shops': true }]) {
    const current = state();
    for (const member of current.members) member.taskRules = switches;
    current.rules['content.f2p'] = false;
    for (const member of current.members) {
      const result = engine.evaluate(current, member.id);
      const query = { obligationQueries: collection.catalogue.map(row => row.id) };
      assert.deepEqual(restored.evaluate(current, member.id, result, query), collection.evaluate(current, member.id, result, query));
    }
  }
});

test('catalogue-only variants defer geography; lazy and explicitly prepared evaluations are equivalent', () => {
  let reads = 0;
  const data = { ...definitions, get chunks() { reads++; return definitions.chunks; } };
  const lazy = createTaskEngine(data), afterCatalogue = reads;
  assert.ok(lazy.catalogue.length > 0);
  assert.equal(reads, afterCatalogue);
  const current = state();
  lazy.prepare(current.rules);
  assert.ok(reads > afterCatalogue, 'geography is first read by preparation');
  const cold = createTaskEngine(definitions);
  assert.deepEqual(cold.catalogue, lazy.catalogue);
  for (const member of current.members) assert.deepEqual(canonical(cold.evaluate(current, member.id)), canonical(lazy.evaluate(current, member.id)));
});

test('one scheduler entry is shared by lanes and removed on clear', () => {
  const cache = createWorkerPreparation(init(), { mode: 'memory' }), { entry } = prepared();
  assert.equal(cache.input().collectPreparedCollection, true);
  const ready = { preparedCollection: entry };
  cache.accept(ready);
  assert.equal(ready.preparedCollection, undefined);
  assert.equal(cache.input().preparedCollection, entry);
  assert.equal(cache.input().collectPreparedCollection, false);
  cache.accept({ preparedCollection: { ...entry, key: 'wrong' } });
  assert.equal(cache.input().preparedCollection, entry);
  cache.clear(); assert.equal(cache.input().preparedCollection, undefined);
});

async function runWorker(data, current) {
  const worker = new ProcessWorker(data);
  try {
    const [ready] = await once(worker, 'message');
    const results = [];
    for (const [index, member] of current.members.entries()) {
      const reply = once(worker, 'message');
      worker.postMessage({ id: index + 1, type: 'evaluate', state: current, memberId: member.id });
      const [message] = await reply;
      assert.equal(message.error, undefined); results.push(canonical(message.result));
    }
    return { ready, results };
  } finally { await worker.terminate(); }
}
test('process workers use prepared data and safely rebuild on wrong-hash or corrupt entries', async () => {
  const current = state(), cache = createWorkerPreparation(init(), { mode: 'memory' });
  const normal = await runWorker(cache.input(), current);
  assert.ok(normal.ready.preparedCollection);
  cache.accept(normal.ready);
  for (const entry of [cache.input().preparedCollection, { ...cache.input().preparedCollection, key: 'wrong' },
    { ...cache.input().preparedCollection, bytes: Buffer.from('corrupt') }]) {
    const restored = await runWorker({ ...cache.input(), preparedCollection: entry, omitReadyCatalogue: true }, current);
    assert.equal(restored.ready.catalogue, undefined);
    assert.equal(restored.ready.dynamicCatalogueBytes, undefined);
    assert.deepEqual(restored.results, normal.results);
  }
});

test('file preparation is published completely, verified on use and removed on close', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'prepared-test-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cache = createWorkerPreparation(init(), { directory }), { entry, key, collection } = prepared();
  cache.accept({ preparedCollection: entry });
  await cache.settled();
  const reference = cache.input().preparedCollectionFile;
  assert.equal(cache.input().preparedCollection, undefined, 'no large buffer crosses the wake IPC boundary');
  assert.equal(reference.bytes, entry.bytes.length);
  const read = () => decodePreparedCollection(readPreparedCollectionFile(reference, key), key);
  assert.deepEqual(createCollectionEngine(definitions, { prepared: read() }).catalogue, collection.catalogue);
  assert.equal(readPreparedCollectionFile({ ...reference, key: 'wrong' }, key), undefined);
  assert.equal(readPreparedCollectionFile({ ...reference, bytes: reference.bytes + 1 }, key), undefined);
  const bytes = await readFile(reference.file); bytes[0] ^= 1;
  await writeFile(reference.file, bytes);
  assert.equal(read(), undefined, 'corruption is checked against the parent-pinned checksum');
  await unlink(reference.file); assert.equal(read(), undefined, 'missing files are ordinary misses');
  await cache.clear(); assert.deepEqual(await readdir(directory), []);
});

test('file write failure disables preparation and close waits for its owned write/cleanup', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'prepared-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const blocked = path.join(directory, 'blocked'); await writeFile(blocked, 'fixture');
  const cache = createWorkerPreparation(init(), { directory: blocked }), { entry } = prepared();
  cache.accept({ preparedCollection: entry }); await cache.settled();
  assert.equal(cache.input().collectPreparedCollection, undefined);
  await cache.clear();
  const racing = createWorkerPreparation(init(), { directory });
  racing.accept({ preparedCollection: entry }); await racing.clear();
  assert.deepEqual(await readdir(directory), ['blocked']);
});

test('persistent collection launches and publication do no body I/O or hashing on the server thread', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'prepared-responsive-'));
  const cache = createWorkerPreparation(init(), { persistentDirectory: directory });
  t.after(async () => { await cache.clear(); await rm(directory, { recursive: true, force: true }); });
  const { key, snapshot } = prepared();
  const entry = encodePreparedCollection(key, { ...snapshot, syntheticPadding: 'x'.repeat(4 * 1024 * 1024) });
  const reads = [], writes = [], hashes = [];
  const read = fs.readSync, write = fs.writeFileSync, hash = crypto.createHash;
  t.mock.method(fs, 'readSync', (...args) => { if (args[4] >= 76) reads.push(args[3]); return read(...args); });
  t.mock.method(fs, 'writeFileSync', (...args) => { if (args[0].endsWith('.tmp') || args[0].endsWith('.warm')) writes.push(args[0]); return write(...args); });
  t.mock.method(crypto, 'createHash', (...args) => {
    const digest = hash(...args), update = digest.update;
    digest.update = function(bytes, ...rest) {
      if (bytes.byteLength >= entry.bytes.byteLength) hashes.push(bytes.byteLength);
      return update.call(this, bytes, ...rest);
    };
    return digest;
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const ready = { preparedCollection: entry };
  cache.accept(ready);
  assert.equal(ready.preparedCollection, undefined);
  // A foreground launch proceeds immediately while optional publication runs.
  assert.equal(cache.input().collectPreparedCollection, true);
  await cache.settled();
  const reference = cache.input().preparedCollectionFile;
  assert.ok(reference?.warm);
  const reopened = createWorkerPreparation(init(), { persistentDirectory: directory });
  try {
    assert.deepEqual(reopened.input().preparedCollectionFile, reference);
    assert.deepEqual(reopened.input().preparedCollectionFile, reference);
    cache.accept({ preparedCollection: entry }); await cache.settled();
    assert.deepEqual(reads, [], 'full-file validation belongs to calculators/publisher');
    assert.deepEqual(writes, [], 'publication belongs to the publisher');
    assert.deepEqual(hashes, [], 'neither launch nor accept hashes the collection body');
  } finally { await reopened.clear(); }
});

test('terminated collection publishers release only their own aged lock', { timeout: 20000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'prepared-publisher-exit-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await runWarmWriterProbe(directory, 'collections', `
  import { createWorkerPreparation, encodePreparedCollection, preparedCollectionKey, validPreparedCollectionEntry, readPreparedCollectionFile } from ${JSON.stringify(new URL('../app/tasks/prepared-collection.mjs', import.meta.url).href)};
  import { createCollectionEngine } from ${JSON.stringify(new URL('../app/tasks/collection.mjs', import.meta.url).href)};
  import { createWarmStore, warmHash } from ${JSON.stringify(new URL('../app/tasks/warm-store.mjs', import.meta.url).href)};
  import { genericWorkerData } from ${JSON.stringify(new URL('./helpers/worker-dataset.mjs', import.meta.url).href)};
  const definitions = ${JSON.stringify(definitions)}, input = genericWorkerData({ definitions });
  let snapshot;
  createCollectionEngine(definitions, { onPrepared: value => { snapshot = value; } });
  const entry = encodePreparedCollection(preparedCollectionKey(input), snapshot), caches = [];
  const open = () => { const cache = createWorkerPreparation(input, { persistentDirectory: directory }); caches.push(cache); return cache; };
  try {
  const first = open(); first.accept({ preparedCollection: entry });
  const { worker, stop } = await held(), partition = path.join(directory, 'collections'), lock = path.join(partition, '.write-lock');
  assert.equal(typeof worker.pid, 'number', 'the publisher is an owned process, not a server thread');
  const [token] = await readdir(lock);
  await utimes(lock, new Date(0), new Date(0));
  const contender = createWarmStore(partition);
  assert.equal(contender.put(warmHash('synthetic contention'), Buffer.from('synthetic reply')), undefined);
  assert.deepEqual(await readdir(lock), [token], 'live publishers retain their lock regardless of age');
  await stop(); await first.settled();
  const next = open(); next.accept({ preparedCollection: entry }); await next.settled();
  const reference = next.input().preparedCollectionFile;
  assert.ok(reference?.warm, 'a fresh publisher succeeds in the same server process');
  assert.ok(validPreparedCollectionEntry(readPreparedCollectionFile(reference, entry.key), entry.key));
  assert(!(await readdir(partition)).some(name => name.startsWith('.write-lock') || name.endsWith('.tmp')));
  } finally { for (const cache of caches) await cache.clear(); }
  `);
});

test('publisher rejects a wrong collection checksum and can retry a complete entry', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'prepared-publisher-integrity-'));
  const cache = createWorkerPreparation(init(), { persistentDirectory: directory }), { entry } = prepared();
  t.after(async () => { await cache.clear(); await rm(directory, { recursive: true, force: true }); });
  cache.accept({ preparedCollection: { ...entry, sha256: '0'.repeat(64) } });
  await cache.settled(); assert.equal(cache.input().preparedCollectionFile, undefined);
  cache.accept({ preparedCollection: entry });
  await cache.settled(); assert.ok(cache.input().preparedCollectionFile?.warm);
});

test('file-backed process workers return identical lists on hit, corrupt-file fallback and missing-file fallback', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'prepared-process-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cache = createWorkerPreparation(init(), { directory });
  t.after(() => cache.clear());
  const current = state(), normal = await runWorker(cache.input(), current);
  cache.accept(normal.ready); await cache.settled();
  const reference = cache.input().preparedCollectionFile;
  assert.ok(reference);
  for (const condition of ['hit', 'corrupt', 'missing']) {
    if (condition === 'corrupt') await writeFile(reference.file, Buffer.alloc(reference.bytes));
    if (condition === 'missing') await unlink(reference.file);
    const restored = await runWorker({ ...cache.input(), omitReadyCatalogue: true }, current);
    assert.equal(restored.ready.catalogue, undefined);
    assert.deepEqual(restored.results, normal.results);
  }
});

test('body-corrupt persistent collections rebuild, publish a repair and restore on the next calculator', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'prepared-body-repair-'));
  let cache = createWorkerPreparation(init(), { persistentDirectory: directory });
  t.after(async () => { await cache.clear(); await rm(directory, { recursive: true, force: true }); });
  const current = state(), cold = await runWorker(cache.input(), current);
  assert.ok(cold.ready.preparedCollection);
  cache.accept(cold.ready); await cache.settled();
  const reference = cache.input().preparedCollectionFile, original = await readFile(reference.file);
  const corrupt = Buffer.from(original); corrupt[corrupt.length - 1] ^= 1;
  await writeFile(reference.file, corrupt);
  assert.deepEqual(corrupt.subarray(0, 76), original.subarray(0, 76), 'the header and length stay intact');
  assert.equal(corrupt.length, original.length);
  await cache.clear();
  cache = createWorkerPreparation(init(), { persistentDirectory: directory });
  const input = cache.input();
  assert.ok(input.preparedCollectionFile?.warm, 'header-only launch validation accepts the reference');
  assert.equal(input.collectPreparedCollection, false, 'the calculator must enable collection after a body miss');
  assert.equal(readPreparedCollectionFile(input.preparedCollectionFile, reference.key), undefined);
  const rebuilt = await runWorker({ ...input, omitReadyCatalogue: true }, current);
  assert.deepEqual(rebuilt.results, cold.results, 'cold fallback preserves calculation results');
  assert.ok(validPreparedCollectionEntry(rebuilt.ready.preparedCollection, reference.key), 'the rebuilt preparation is returned for publication');
  cache.accept(rebuilt.ready); await cache.settled();
  assert.deepEqual(await readFile(reference.file), original, 'the publisher replaces the corrupt body');
  await cache.clear();
  cache = createWorkerPreparation(init(), { persistentDirectory: directory });
  const warm = await runWorker({ ...cache.input(), omitReadyCatalogue: true }, current);
  assert.deepEqual(warm.results, cold.results);
  assert.equal(warm.ready.preparedCollection, undefined, 'a valid warm restore needs no further rebuild/publication');
});

test('the pool labels physical foreground/advisory allocations for bounded preparation residency', async () => {
  const groups = [];
  const pool = createCalculatorPool({ limit: 2, idleMs: 1000,
    workerData: (include, group) => { groups.push(group); return {}; },
    workerFactory() {
      const worker = new EventEmitter();
      worker.terminate = async () => {}; worker.postMessage = () => {};
      queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [] }));
      return worker;
    },
  });
  try {
    await once(pool.createEndpoint(true), 'message');
    const advisory = pool.createEndpoint(false); await once(advisory, 'message');
    advisory.schedule(() => ({ pickerId: 'legacy-shared', interactive: true }), () => {});
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(groups, ['foreground', 'advisory']);
  } finally { await pool.close(); }
});

test('native foreground preserves catalogues through idle retirement and a coalesced wake', async t => {
  const scheduler = await createTaskScheduler({ workerData: init(), idleMs: 50 });
  t.after(() => scheduler.close());
  const catalogue = scheduler.catalogue, dynamic = scheduler.dynamicCatalogue;
  const deadline = Date.now() + 5000;
  while (scheduler.getHealth().status !== 'sleeping') {
    assert.ok(Date.now() < deadline); await new Promise(resolve => setTimeout(resolve, 10));
  }
  const current = state();
  const [a, b] = await Promise.all([scheduler.evaluate(current, 'a'), scheduler.evaluate(current, 'a')]);
  assert.deepEqual(a.result, b.result);
  assert.equal(scheduler.catalogue, catalogue); assert.equal(scheduler.dynamicCatalogue, dynamic);
  assert.equal(scheduler.getHealth().restarts, 0);
});


test('root collection file reads miss and preparation cannot launch a file publisher', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'prepared-root-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { entry, key } = prepared(), data = init();
  const existing = createWorkerPreparation(data, { directory });
  const getuid = process.getuid; process.getuid = () => 0;
  t.after(() => { if (getuid) process.getuid = getuid; else delete process.getuid; });
  const calls = [];
  for (const name of ['openSync', 'lstatSync', 'readFileSync', 'mkdirSync', 'readdirSync']) {
    t.mock.method(fs, name, () => { calls.push(name); throw Error('Root cache I/O forbidden.'); });
  }
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const warm of [false, true]) assert.equal(readPreparedCollectionFile({ file: path.join(directory, 'entry'),
    key, sha256: entry.sha256, bytes: entry.bytes.length, warm }, key), undefined);
  for (const cache of [existing, createWorkerPreparation(data, { directory }),
    createWorkerPreparation(data, { directory, persistentDirectory: directory })]) {
    cache.accept({ preparedCollection: entry }); await cache.settled();
    assert.equal(cache.input(), data);
    await cache.clear();
  }
  assert.deepEqual(calls, []);
  assert.deepEqual(await readdir(directory), []);
});

for (const persistent of [false, true]) test(`root collection publisher refuses cache filesystem access (persistent=${persistent})`, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'publisher-root-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { entry, key } = prepared();
  // The publication function must enforce the boundary itself, even if invoked
  // without the parent preparation guard. Mock both sync and async filesystem exports.
  const script = `
    const fs = require('node:fs'), { syncBuiltinESMExports } = require('node:module');
    const { parentPort, workerData } = require('node:worker_threads');
    process.getuid = () => 0;
    const calls = [];
    for (const name of ['mkdirSync', 'mkdtempSync', 'lstatSync', 'openSync', 'readFileSync',
      'writeFileSync', 'renameSync', 'unlinkSync', 'rmdirSync', 'chownSync', 'chmodSync']) {
      const original = fs[name];
      fs[name] = (file, ...args) => {
        // The module loader still reads public source files outside the cache.
        if (!String(file).startsWith(workerData.directory)
          && (name === 'readFileSync' || name === 'lstatSync'
            || name === 'openSync' && (args[0] === 'r' || args[0] === 0))) return original(file, ...args);
        calls.push(name); throw Error('Root cache I/O forbidden.');
      };
    }
    for (const name of ['mkdir', 'mkdtemp', 'writeFile', 'rename', 'rm', 'chown', 'chmod']) {
      fs.promises[name] = async () => { calls.push(name); throw Error('Root cache I/O forbidden.'); };
    }
    syncBuiltinESMExports();
    import(${JSON.stringify(new URL('../app/tasks/prepared-collection-publisher.mjs', import.meta.url).href)})
      .then(({ publishPreparedCollection }) => publishPreparedCollection(workerData))
      .then(result => parentPort.postMessage({ calls, result }));
  `;
  const worker = new Worker(script, { eval: true, workerData: { key, value: entry, directory,
    persistentDirectory: persistent ? directory : undefined } });
  t.after(() => worker.terminate());
  const messages = [];
  worker.on('message', message => messages.push(message));
  const [code] = await once(worker, 'exit');
  assert.equal(code, 0);
  assert.deepEqual(messages, [{ calls: [], result: undefined }]);
  assert.deepEqual(await readdir(directory), []);
});

// Regression: a server started with a larger V8 heap flag (for example a
// systemd drop-in adding --max-old-space-size=4096) previously made every
// in-process publisher thread refuse its 128 MiB ceiling, disabling preparation.
test('the owned publisher keeps its own heap policy under a larger parent heap flag or NODE_OPTIONS', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'prepared-publisher-heap-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const script = path.join(directory, 'parent.mjs');
  await writeFile(script, `
    import path from 'node:path';
    import { getHeapStatistics } from 'node:v8';
    import { createWorkerPreparation, encodePreparedCollection, preparedCollectionKey, readPreparedCollectionFile,
      validPreparedCollectionEntry } from ${JSON.stringify(new URL('../app/tasks/prepared-collection.mjs', import.meta.url).href)};
    const warnings = []; console.warn = (...args) => { warnings.push(args.join(' ')); };
    const data = { datasetDigest: 'synthetic-heap-policy', definitions: { synthetic: true } }, key = preparedCollectionKey(data);
    const entry = encodePreparedCollection(key, { channels: [], catalogue: new Map(), completionGroups: new Map(), padding: 'x'.repeat(8 * 1024 * 1024) });
    const published = [];
    for (const persistent of [false, true]) {
      const target = path.join(${JSON.stringify(directory)}, persistent ? 'persistent' : 'temporary');
      const cache = createWorkerPreparation(data, persistent ? { persistentDirectory: target } : { directory: target });
      cache.accept({ preparedCollection: entry }); await cache.settled();
      const reference = cache.input().preparedCollectionFile;
      published.push(Boolean(reference) && validPreparedCollectionEntry(readPreparedCollectionFile(reference, key), key));
      await cache.clear();
    }
    process.stdout.write(JSON.stringify({ parentHeapMiB: getHeapStatistics().heap_size_limit / 1048576, published, warnings }));
  `);
  for (const [args, nodeOptions] of [[['--max-old-space-size=4096'], process.env.NODE_OPTIONS],
    [[], [process.env.NODE_OPTIONS, '--max-old-space-size=4096'].filter(Boolean).join(' ')]]) {
    const env = { ...process.env, NODE_OPTIONS: nodeOptions ?? '' };
    const run = spawnSync(process.execPath, [...args, script], { encoding: 'utf8', timeout: 60000, env, windowsHide: true });
    assert.equal(run.status, 0, run.stderr);
    const report = JSON.parse(run.stdout);
    assert(report.parentHeapMiB >= 4096, 'the parent server process carries the larger heap flag');
    assert.deepEqual(report.published, [true, true], 'temporary and persistent publications complete and validate');
    assert.deepEqual(report.warnings, []);
  }
});

test('publisher failures distinguish a heap-policy refusal from an allocation reaching the ceiling', { timeout: 90000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'prepared-publisher-failure-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const { entry, key } = prepared(), data = init();
  const exhaust = path.join(directory, 'exhaust-heap.mjs');
  await writeFile(exhaust, `if (/prepared-collection-publisher-host\\.mjs$/.test(process.argv[1] ?? '')) {
    const rows = []; for (;;) rows.push({ row: rows.length, text: String(Math.random()) });
  }`);
  const cases = [
    // A later flag than the publisher's own simulates a configuration that still widens it.
    { name: 'heap-policy', code: 'ERR_PUBLISHER_HEAP_POLICY', warning: /refused to start: effective V8 heap limit \d+ MiB exceeds its 128 MiB policy/,
      forkProcess: (file, args, options) => fork(file, args, { ...options, execArgv: [...options.execArgv, '--max-old-space-size=4096'] }) },
    { name: 'ceiling', code: 'ERR_WORKER_OUT_OF_MEMORY', warning: /exceeded its memory ceiling/,
      forkProcess: (file, args, options) => fork(file, args, { ...options, stdio: ['pipe', 'ignore', 'ignore', 'ipc'],
        execArgv: [...options.execArgv, '--import', pathToFileURL(exhaust).href] }) },
  ];
  for (const { name, code, warning, forkProcess } of cases) {
    const target = path.join(directory, name);
    await assert.rejects(runCollectionPublisher({ key, value: entry, directory: target }, { forkProcess }), error => {
      assert.equal(error.code, code);
      if (name === 'heap-policy') assert(error.heapSizeLimit > 4096 * 1048576);
      return true;
    });
    const warnings = [], mock = t.mock.method(console, 'warn', (...args) => { warnings.push(args.join(' ')); });
    try {
      const cache = createWorkerPreparation(data, { directory: target, publisher: { forkProcess } });
      cache.accept({ preparedCollection: entry }); await cache.settled();
      assert.equal(cache.input(), data, 'the failure disables only the optional preparation');
      await cache.clear();
    } finally { mock.mock.restore(); }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], warning);
    if (name === 'heap-policy') assert.doesNotMatch(warnings[0], /exceeded its memory ceiling/);
    assert.deepEqual(await readdir(target).catch(() => []), [], 'no partial publication remains');
  }
});
