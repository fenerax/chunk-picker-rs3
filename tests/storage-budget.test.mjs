// @test dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { link, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { gunzipSync } from 'node:zlib';
import { serialize } from 'node:v8';
import { storageBudget, storageUsage, storagePressure, withStorageBudget, DEFAULT_STORAGE_BUDGET, CAPTURE_FILE_BUDGET } from '../app/storage/storage-budget.mjs';
import { openStore } from '../app/storage/store.mjs';
import { JOURNAL_FILE, parseJournal } from '../app/storage/store-journal.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { collectStorage, evaluate, monitor } from '../scripts/linux/monitor.mjs';
import { runtimeEnvironment } from '../scripts/linux/runtime.mjs';

const fixed = '2026-10-07T00:00:00.000Z';
const state = () => createGroupState([{ id: 'one', name: 'Synthetic One' }, { id: 'two', name: 'Synthetic Two' }]);
const command = revision => ({ type: 'set-rule', ruleId: 'access.shared', value: Boolean(revision % 2) });
async function fixture(t) {
  const base = path.resolve('.local/storage-budget-tests');
  await mkdir(base, { recursive: true });
  const root = await mkdtemp(path.join(base, 'run-'));
  t.after(async () => { assert(root.startsWith(base + path.sep)); await rm(root, { recursive: true }); });
  return root;
}
function environment(t, values) {
  for (const [key, value] of Object.entries(values)) {
    const previous = process.env[key];
    process.env[key] = String(value);
    t.after(() => { if (previous === undefined) delete process.env[key]; else process.env[key] = previous; });
  }
}
function disk(t, bytes) {
  const original = fs.statfs;
  fs.statfs = async () => ({ bavail: BigInt(bytes), bsize: 1n }); syncBuiltinESMExports();
  t.after(() => { fs.statfs = original; syncBuiltinESMExports(); });
}
const refusal = error => error.status === 507 && error.code === 'STORAGE_BUDGET_EXCEEDED'
  && /History and backup downloads remain available/.test(error.message);

test('budget settings are bounded, preserve descriptor margin and reach the Linux child environment', () => {
  assert.deepEqual(storageBudget({}, {}), DEFAULT_STORAGE_BUDGET);
  assert(DEFAULT_STORAGE_BUDGET.maxFiles + 512 <= CAPTURE_FILE_BUDGET);
  assert.equal(storageBudget({}, { RS3_STORE_MAX_BYTES: '123' }).maxBytes, 123);
  for (const value of ['0', '-1', '1.5', 'NaN', '', '9007199254740992'])
    assert.throws(() => storageBudget({}, { RS3_STORE_MAX_BYTES: value }), /Invalid/);
  assert.throws(() => storageBudget({ maxFiles: 4096 }, {}), /3584/);
  assert.throws(() => storageBudget({ unknown: 1 }, {}), /Invalid/);
});

test('Linux serving and monitoring use the same configured environment budgets', t => {
  environment(t, { RS3_STORE_MAX_BYTES: 123456, RS3_STORE_MAX_FILES: 1234, RS3_STORE_MIN_FREE_BYTES: 456789 });
  const env = runtimeEnvironment({ datasetId: 'open-f2p' });
  assert.deepEqual(storageBudget({}, env), storageBudget());
});

test('metadata accounting includes packed and standalone copies, History, static fields and binding, excluding capture exclusions', async t => {
  const root = await fixture(t), dir = path.join(root, 'group');
  const rows = ['backups/copy.gz', 'backups/archives/pack.gz', 'history/events.gz', 'static/tasks.gz', 'state.json'];
  for (const file of rows) { await mkdir(path.dirname(path.join(dir, file)), { recursive: true }); await writeFile(path.join(dir, file), '12345'); }
  await mkdir(path.join(dir, 'warm-store')); await writeFile(path.join(dir, 'warm-store', 'cache'), 'disposable');
  await writeFile(path.join(dir, 'store.lock'), 'lock'); await writeFile(dir + '.dataset.json', 'binding');
  assert.deepEqual(await storageUsage(dir), { bytes: 32, files: 6 });
  await link(path.join(dir, 'state.json'), path.join(dir, 'duplicate.json'));
  assert.deepEqual(await storageUsage(dir), { bytes: 37, files: 7 }, 'each capture path is charged even when its inode is shared');
});

test('replacement accounting uses net group growth while headroom reserves the full atomic output', async t => {
  const root = await fixture(t), file = path.join(root, 'state.json');
  await writeFile(file, 'x'.repeat(20));
  const limits = storageBudget({ maxBytes: 25, maxFiles: 20, minFreeBytes: 1 });
  await withStorageBudget(root, [{ file, bytes: 'x'.repeat(25) }], limits, () => writeFile(file, 'x'.repeat(25)));
  assert.equal((await storageUsage(root)).bytes, 25);
  await assert.rejects(withStorageBudget(root, [{ file, bytes: 'x'.repeat(26) }], limits, () => assert.fail('must refuse before publication')), refusal);
  disk(t, 100);
  await assert.rejects(withStorageBudget(root, [{ file, bytes: 'x' }], limits, () => assert.fail('temporary must fit too')), refusal);
});

test('metadata sampling tolerates a regular file being unlinked by packing', async t => {
  const root = await fixture(t);
  await writeFile(path.join(root, 'copy.gz'), '12345');
  const original = fs.lstat;
  fs.lstat = async (...args) => { const info = await original(...args); if (info.isFile()) info.nlink = 0; return info; };
  syncBuiltinESMExports();
  t.after(() => { fs.lstat = original; syncBuiltinESMExports(); });
  assert.deepEqual(await storageUsage(root), { bytes: 5, files: 1 });
});

test('concurrent groups cannot reserve the same filesystem space, and failures release reservations', async t => {
  const root = await fixture(t), a = path.join(root, 'a'), b = path.join(root, 'b');
  await mkdir(a); await mkdir(b);
  const limits = storageBudget({ minFreeBytes: 1000 });
  disk(t, 1000 + 1024 * 1024 + 8192);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const plan = dir => [{ file: path.join(dir, 'state.json'), bytes: Buffer.alloc(4096) }];
  const first = withStorageBudget(a, plan(a), limits, async () => { entered.resolve(); await release.promise; throw Error('synthetic write failure'); });
  const failed = assert.rejects(first, /synthetic write failure/);
  t.after(() => release.resolve());
  await entered.promise;
  await assert.rejects(withStorageBudget(b, plan(b), limits, () => assert.fail('space already reserved')), refusal);
  release.resolve(); await failed;
  await withStorageBudget(b, plan(b), limits, async () => {});
});

test('large multi-file publications are refused as a whole before any dependency is written', async t => {
  const root = await fixture(t), limits = storageBudget({ maxBytes: 1024 * 1024 });
  const rows = ['state.json', 'backups/preimage.gz', 'static/tasks.gz'].map(file => ({ file: path.join(root, file), bytes: Buffer.alloc(400000) }));
  await assert.rejects(withStorageBudget(root, rows, limits, () => assert.fail('aggregate exceeds group budget')), refusal);
  assert.deepEqual(await readdir(root), []);
});

test('an already over-budget save can reopen on the next day without writing a startup observation', async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group'), progressQuestPoints = new Map();
  let store = await openStore({ dataDir, initialState: state(), now: fixed, retention: false, progressQuestPoints });
  t.after(() => store.close());
  const saved = await readFile(path.join(dataDir, 'state.json'));
  await store.close();
  environment(t, { RS3_STORE_MAX_BYTES: 1 });
  store = await openStore({ dataDir, now: '2026-10-08T00:00:00.000Z', retention: false, progressQuestPoints });
  assert.equal(store.getState().revision, 0);
  assert.deepEqual(await readFile(path.join(dataDir, 'state.json')), saved);
  assert.equal((await store.backup()).state.revision, 0);
});

for (const dimension of ['bytes', 'files', 'headroom']) test(`${dimension} refusal preserves the current save, History, exports and all retained downloads`, async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group');
  let store = await openStore({ dataDir, initialState: state(), now: fixed, retention: { historyEntries: 2 } });
  t.after(() => store.close());
  for (let revision = 0; revision < 5; revision++) await store.command(command(revision), revision);
  const saved = await readFile(path.join(dataDir, 'state.json')), rows = await store.listBackups(), usage = await store.storageUsage();
  await store.close();
  environment(t, dimension === 'bytes' ? { RS3_STORE_MAX_BYTES: usage.bytes + 1 }
    : dimension === 'files' ? { RS3_STORE_MAX_FILES: usage.files + 8 } : {});
  store = await openStore({ dataDir, now: fixed, retention: { historyEntries: 2 } });
  if (dimension === 'headroom') disk(t, 1);
  const before = await storageUsage(dataDir);
  await assert.rejects(store.command(command(5), 5), refusal);
  const document = await store.backup();
  await assert.rejects(store.replace(document, 5), refusal);
  const dataset = { datasetId: 'duo-legacy', datasetContractVersion: 1, digest: 'synthetic', capabilities: {} };
  const prepared = await store.prepareTransfer(serialize({ backup: document }), { dataset, world: { chunks: new Map() }, route: '/api/restore/preview' });
  await assert.rejects(store.applyTransfer(prepared.ticket, 5), refusal);
  assert.equal(store.getState().revision, 5);
  assert.deepEqual(await readFile(path.join(dataDir, 'state.json')), saved);
  assert.deepEqual(await storageUsage(dataDir), before, 'refusal writes no orphan preimages or dependencies');
  assert.equal(document.state.history.length, 5);
  assert.equal((await store.queryHistory({ limit: 20 })).history.length, 5);
  const exported = await store.exportBackup({ dataset, gzip: true });
  assert.equal(JSON.parse(gunzipSync(exported.bytes ?? exported)).state.revision, 5);
  for (const row of rows) assert.equal((await store.readBackup(row.id)).state.revision, row.revision);
});

test('existing packing reduces file pressure without discarding snapshots, even while gameplay is over budget', async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group');
  let store = await openStore({ dataDir, initialState: state(), retention: false, now: '2026-01-01T00:00:00.000Z' });
  t.after(() => store.close());
  for (let revision = 0; revision < 8; revision++) await store.command(command(revision), revision);
  const before = await storageUsage(dataDir), snapshots = await store.listBackups(); await store.close();
  environment(t, { RS3_STORE_MAX_FILES: before.files + 8 });
  store = await openStore({ dataDir, now: fixed, retention: { backupDays: 1 } });
  await store.prepareSnapshot();
  assert((await storageUsage(dataDir)).files < before.files);
  assert.equal((await store.listBackups()).length, snapshots.length);
  for (const row of snapshots) assert.equal((await store.readBackup(row.id)).state.revision, row.revision);
  await store.command(command(8), 8);
});

// File pressure: young standalone copies are packed once a group passes half
// its file ceiling. Synthetic stores only; small injected ceilings stand in
// for the default 3,584 files.
const standaloneDir = dataDir => path.join(dataDir, 'backups');
async function standaloneIds(dataDir) {
  return (await readdir(standaloneDir(dataDir))).filter(name => /^\d{16}-[a-f0-9]{16}\.json\.gz$/.test(name));
}
async function packedDocuments(dataDir) {
  const archives = path.join(standaloneDir(dataDir), 'archives'), documents = new Map();
  let names = [];
  try { names = await readdir(archives); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  for (const name of names) {
    const pack = JSON.parse(gunzipSync(await readFile(path.join(archives, name))).toString('utf8'));
    assert.equal(pack.format, 'rs3-chunk-picker-retained-archive');
    for (const snapshot of pack.snapshots) documents.set(snapshot.id, snapshot.document);
  }
  return documents;
}
// Young copies, all written on one UTC day, with one pinned (replace) preimage.
async function youngStore(t, dataDir, changes = 50) {
  const store = await openStore({ dataDir, initialState: state(), retention: false, now: fixed });
  t.after(() => store.close());
  for (let revision = 0; revision < changes; revision++) {
    if (revision === 20) await store.replace(await store.backup(), revision);
    else await store.command(command(revision), revision);
  }
  const ids = await standaloneIds(dataDir), originals = new Map();
  for (const id of ids) originals.set(id, gunzipSync(await readFile(path.join(standaloneDir(dataDir), id))).toString('utf8'));
  const pinned = ids.filter(id => JSON.parse(originals.get(id)).retentionPinned);
  assert.equal(pinned.length, 1);
  const rows = await store.listBackups(), restored = new Map();
  for (const row of rows) restored.set(row.id, await store.readBackup(row.id));
  await store.close();
  return { ids, originals, pinned, rows, restored, usage: await storageUsage(dataDir) };
}

test('file pressure packs young backups below the threshold, keeps protections and restores the original bytes', async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group');
  const before = await youngStore(t, dataDir);
  const maxFiles = before.usage.files + 8;
  environment(t, { RS3_STORE_MAX_FILES: maxFiles });
  const store = await openStore({ dataDir, now: fixed });
  t.after(() => store.close());
  await store.prepareSnapshot();
  assert.equal(store.getInfo().retention.failure, undefined);
  const after = await storageUsage(dataDir);
  assert(after.files <= Math.floor(maxFiles * 0.4), `${after.files} files after packing, ceiling ${maxFiles}`);
  const standalone = new Set(await standaloneIds(dataDir)), packed = await packedDocuments(dataDir);
  assert(packed.size > 0);
  // Pinned, first and latest copies stay standalone; nothing is lost or duplicated.
  const byRevision = [...before.ids].sort();
  for (const id of [...before.pinned, byRevision[0], byRevision.at(-1)]) assert(standalone.has(id), id);
  for (const id of before.ids) assert.notEqual(standalone.has(id), packed.has(id), `${id} kept exactly once`);
  for (const [id, document] of packed) assert.equal(document, before.originals.get(id), 'packed document is byte-identical');
  assert.deepEqual((await store.listBackups()).map(row => row.id).sort(), before.rows.map(row => row.id).sort());
  for (const [id, backup] of before.restored) assert.deepEqual(await store.readBackup(id), backup);
  // Restoring a pressure-packed copy brings back exactly that state.
  const target = before.rows.find(row => packed.has(row.id) && row.revision === 5);
  assert(target);
  const revision = store.getState().revision;
  await store.replace(await store.readBackup(target.id), revision);
  assert.deepEqual(store.getState().rules, before.restored.get(target.id).state.rules);
  await store.command(command(revision + 1), revision + 1);
  await store.close();
});

test('below half the file ceiling, young backups stay standalone and age-based packing is unchanged', async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group');
  const before = await youngStore(t, dataDir, 40);
  environment(t, { RS3_STORE_MAX_FILES: before.usage.files * 2 + 2 });
  const store = await openStore({ dataDir, now: fixed });
  t.after(() => store.close());
  await store.prepareSnapshot();
  assert.deepEqual((await standaloneIds(dataDir)).sort(), [...before.ids].sort());
  assert.equal((await packedDocuments(dataDir)).size, 0);
  await store.close();
  // The same copies, once older than backupDays, pack by age as before:
  // the newest copy and the day's checkpoint (here the same), the first and the pin remain.
  const aged = await openStore({ dataDir, now: '2027-03-01T00:00:00.000Z' });
  t.after(() => aged.close());
  await aged.prepareSnapshot();
  assert.equal(aged.getInfo().retention.failure, undefined);
  const kept = new Set(await standaloneIds(dataDir)), byRevision = [...before.ids].sort();
  assert.deepEqual(before.ids.filter(id => kept.has(id)).sort(), [byRevision[0], ...before.pinned, byRevision.at(-1)].sort());
  for (const [id, backup] of before.restored) assert.deepEqual(await aged.readBackup(id), backup);
  await aged.close();
});

test('saving continues far past the old file limit as routine maintenance packs young backups', async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group'), maxFiles = 120;
  environment(t, { RS3_STORE_MAX_FILES: maxFiles });
  const store = await openStore({ dataDir, initialState: state(), now: fixed });
  t.after(() => store.close());
  // Without pressure packing every change keeps a young file: refusal near 110 changes.
  // Every 50th change schedules maintenance; browsing backups waits for it, which
  // keeps this small ceiling deterministic (the default leaves ~1,700 files of room).
  const changes = 330;
  for (let revision = 0; revision < changes; revision++) {
    await store.command(command(revision), revision);
    if ((revision + 1) % 50 === 0) await store.listBackups();
  }
  await store.prepareSnapshot();
  assert.equal(store.getInfo().retention.failure, undefined);
  const usage = await storageUsage(dataDir);
  assert(usage.files <= maxFiles / 2, `${usage.files} files after ${changes} changes`);
  const rows = await store.listBackups();
  assert.equal(rows.length, changes);
  for (const revision of [0, 1, 150, 250, changes - 1]) {
    assert.equal((await store.readBackup(rows.find(row => row.revision === revision).id)).state.revision, revision);
  }
  await store.close();
});

test('a lowered file ceiling schedules passes often enough to keep saving', async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group');
  environment(t, { RS3_STORE_MAX_FILES: 40 });
  const store = await openStore({ dataDir, initialState: state(), now: fixed });
  t.after(() => store.close());
  // Every 50 changes would be too late: 32 counted files fill this ceiling.
  for (let revision = 0; revision < 80; revision++) {
    await store.command(command(revision), revision);
    if ((revision + 1) % 5 === 0) await store.listBackups();
  }
  assert.equal(store.getInfo().retention.failure, undefined);
  assert((await storageUsage(dataDir)).files <= 32);
  assert.equal((await store.listBackups()).length, 80);
  await store.close();
});

test('an interrupted pressure pack leaves duplicates only and the next pass finishes it', async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group');
  const before = await youngStore(t, dataDir);
  environment(t, { RS3_STORE_MAX_FILES: before.usage.files + 8 });
  // Fail after the pack is durable and three standalone copies were removed,
  // as a crash between pack publication and source removal would.
  const original = fs.unlink;
  let removed = 0;
  fs.unlink = async file => {
    if (path.dirname(path.resolve(String(file))) === path.resolve(standaloneDir(dataDir)) && ++removed > 3) throw new Error('Synthetic interruption');
    return original(file);
  };
  syncBuiltinESMExports();
  const restore = () => { if (fs.unlink !== original) { fs.unlink = original; syncBuiltinESMExports(); } };
  t.after(restore);
  let store = await openStore({ dataDir, now: fixed });
  t.after(() => store.close());
  await store.prepareSnapshot();
  assert.match(store.getInfo().retention.failure, /Synthetic interruption/);
  const interrupted = await packedDocuments(dataDir), standalone = await standaloneIds(dataDir);
  assert(interrupted.size > 0);
  for (const id of before.ids) assert(standalone.includes(id) || interrupted.has(id), `${id} survives the interruption`);
  assert(standalone.some(id => interrupted.has(id)), 'the interruption left duplicate copies');
  for (const [id, backup] of before.restored) assert.deepEqual(await store.readBackup(id), backup);
  await store.close();
  restore();
  store = await openStore({ dataDir, now: fixed });
  await store.prepareSnapshot();
  assert.equal(store.getInfo().retention.failure, undefined);
  const packed = await packedDocuments(dataDir), remaining = new Set(await standaloneIds(dataDir));
  for (const id of before.ids) assert.notEqual(remaining.has(id), packed.has(id), `${id} kept exactly once`);
  for (const [id, document] of packed) assert.equal(document, before.originals.get(id));
  for (const [id, backup] of before.restored) assert.deepEqual(await store.readBackup(id), backup);
  assert((await storageUsage(dataDir)).files <= Math.floor((before.usage.files + 8) * 0.4));
  await store.close();
});

test('pressure packing leaves the backups an open save journal still references', async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group');
  const before = await youngStore(t, dataDir);
  environment(t, { RS3_STORE_MAX_FILES: before.usage.files + 30 });
  const store = await openStore({ dataDir, now: fixed, journaledSave: { idleMs: 600_000 } });
  t.after(() => store.close());
  let revision = store.getState().revision;
  for (let index = 0; index < 10; index++, revision++) await store.command(command(revision), revision);
  await store.prepareSnapshot();
  assert.equal(store.getInfo().retention.failure, undefined);
  assert((await packedDocuments(dataDir)).size > 0);
  const { records } = parseJournal(await readFile(path.join(dataDir, JOURNAL_FILE)));
  const referenced = records.map(record => record.payload).filter(record => record.kind === 'commit' && record.backup).map(record => record.backup.id);
  assert.equal(referenced.length, 10);
  const standalone = new Set(await standaloneIds(dataDir));
  for (const id of referenced) assert(standalone.has(id), `${id} stays standalone while its journal is open`);
  await store.close();
});

test('a backlog larger than one pass is packed down to the target by follow-up passes', async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group');
  let store = await openStore({ dataDir, initialState: state(), retention: false, now: fixed });
  t.after(() => store.close());
  for (let revision = 0; revision < 300; revision++) await store.command(command(revision), revision);
  const before = await storageUsage(dataDir), rows = await store.listBackups();
  await store.close();
  // Even over the ceiling, packing still runs; it needs more than 256 copies.
  const maxFiles = 100;
  environment(t, { RS3_STORE_MAX_FILES: maxFiles });
  assert(before.files - Math.floor(maxFiles * 0.4) > 256);
  store = await openStore({ dataDir, now: fixed });
  await store.prepareSnapshot();
  // A follow-up pass is queued once its predecessor leaves the queue (on the
  // next turn of the event loop); browsing then waits for it.
  for (let pass = 0; pass < 10 && (await storageUsage(dataDir)).files > Math.floor(maxFiles * 0.4); pass++) {
    await new Promise(resolve => setImmediate(resolve));
    await store.listBackups();
  }
  assert.equal(store.getInfo().retention.failure, undefined);
  const after = await storageUsage(dataDir);
  assert(after.files <= Math.floor(maxFiles * 0.4), `${after.files} files after follow-up passes`);
  assert.deepEqual((await store.listBackups()).map(row => row.id).sort(), rows.map(row => row.id).sort());
  for (const row of [rows[0], rows[150], rows.at(-1)]) assert.equal((await store.readBackup(row.id)).state.revision, row.revision);
  await store.command(command(300), 300);
  await store.close();
});

for (const checkpoint of ['journal compaction', 'a full save']) test(`${checkpoint} resumes pressure packing that waited for the journal`, async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group');
  environment(t, { RS3_STORE_MAX_FILES: 64 });
  const store = await openStore({ dataDir, initialState: state(), now: fixed, journaledSave: { idleMs: 600_000, maxRecords: 40 } });
  t.after(() => store.close());
  for (let revision = 0; revision < 39; revision++) await store.command(command(revision), revision);
  // Above half the ceiling, but the open journal references every young copy.
  await store.prepareSnapshot();
  assert.equal((await packedDocuments(dataDir)).size, 0);
  if (checkpoint === 'journal compaction') {
    // The 40th record compacts the journal; the next save follows that compaction.
    await store.command(command(39), 39);
    await store.command(command(40), 40);
  } else await store.replace(await store.backup(), 39);
  await store.listBackups();
  assert.equal(store.getInfo().retention.failure, undefined);
  assert((await packedDocuments(dataDir)).size > 0);
  assert((await storageUsage(dataDir)).files <= Math.floor(64 * 0.4) + 2);
  assert.equal((await store.listBackups()).length, checkpoint === 'journal compaction' ? 41 : 40);
  await store.close();
});

test('duo-sized synthetic retained store has clear default budget margin', async t => {
  const root = await fixture(t), dataDir = path.join(root, 'group');
  const store = await openStore({ dataDir, initialState: state(), now: fixed, retention: { historyEntries: 100 } });
  t.after(() => store.close());
  for (let revision = 0; revision < 450; revision++) await store.command(command(revision), revision);
  const usage = await store.storageUsage();
  assert(usage.files >= 450); assert(usage.files < DEFAULT_STORAGE_BUDGET.maxFiles / 7);
  assert(usage.bytes < DEFAULT_STORAGE_BUDGET.maxBytes / 100);
  assert.equal(storagePressure(usage), null);
  t.diagnostic(`Synthetic duo, 450 commits: ${usage.files} files, ${usage.bytes} bytes; defaults ${usage.limits.maxFiles} files, ${usage.limits.maxBytes} bytes.`);
});

test('monitor inventories every group, warns before the capture limit, escalates and recovers through existing notifications', async t => {
  const root = await fixture(t), dataDir = path.join(root, 'legacy'), pickerRoot = path.join(root, 'pickers');
  const group = 'p_' + 'a'.repeat(32), groupDir = path.join(pickerRoot, group);
  await mkdir(dataDir); await mkdir(groupDir, { recursive: true });
  await writeFile(path.join(dataDir, 'state.json'), '123'); await writeFile(path.join(groupDir, 'state.json'), '12345');
  const storage = await collectStorage({ dataDir, multiPicker: { pickerRoot } });
  assert.deepEqual(storage.map(row => [row.group, row.bytes, row.files]), [['legacy', 3, 1], [group, 5, 1]]);
  const limits = storageBudget(), warnAt = Math.ceil(limits.maxFiles * 0.8);
  assert(warnAt < CAPTURE_FILE_BUDGET);
  const sample = { writerActive: true, backup: { snapshotAt: fixed }, offhost: { snapshotAt: fixed, lastSuccessAt: fixed },
    diskBytes: 20 * 1024 ** 3, ramBytes: 3 * 1024 ** 3, storage: [{ ...storage[1], files: warnAt }] };
  const now = Date.parse(fixed), sent = [], controlDir = path.join(root, 'control'), send = async text => sent.push(text);
  assert.equal(evaluate(sample, {}, now).faults['group-storage'], 'warning');
  await monitor({ controlDir }, { sample, now, send });
  await monitor({ controlDir }, { sample, now: now + 31000, send });
  assert.equal(sent.length, 1, 'repeat warning is silent');
  assert(!sent[0].includes(group));
  sample.storage[0].files = limits.maxFiles;
  await monitor({ controlDir }, { sample, now: now + 62000, send });
  assert.match(sent[1], /CRITICAL: A group/);
  const observed = JSON.parse(await readFile(path.join(controlDir, 'monitor-state.json')));
  assert.equal(observed.faults['group-storage'], 'critical');
  assert.equal(observed.storage, undefined, 'accounting does not add a durable monitor format');
  sample.storage[0].files = 1;
  await monitor({ controlDir }, { sample, now: now + 93000, send });
  assert.match(sent[2], /RECOVERED: A group/);
  assert.equal(storagePressure({ bytes: limits.maxBytes, files: 1 }, limits), 'critical');
});

test('a free-space sample that overlaps another group\'s release still counts that group\'s output as used', async t => {
  const root = await fixture(t), a = path.join(root, 'a'), b = path.join(root, 'b');
  await mkdir(a); await mkdir(b);
  const limits = storageBudget({ minFreeBytes: 1000 });
  const plan = dir => [{ file: path.join(dir, 'state.json'), bytes: Buffer.alloc(4096) }];
  const reservation = 1024 * 1024 + 4096 + 4096;
  // The sample stays constant: it never sees the first group's written bytes.
  let sampling, called;
  const original = fs.statfs;
  fs.statfs = async () => { called?.resolve(); await sampling; return { bavail: BigInt(1000 + reservation + 4096), bsize: 1n }; }; syncBuiltinESMExports();
  t.after(() => { fs.statfs = original; syncBuiltinESMExports(); });
  const entered = Promise.withResolvers(), finish = Promise.withResolvers(), sampled = Promise.withResolvers();
  const first = withStorageBudget(a, plan(a), limits, async () => { entered.resolve(); await finish.promise; });
  await entered.promise;
  sampling = sampled.promise; called = Promise.withResolvers();
  const second = withStorageBudget(b, plan(b), limits, () => assert.fail('stale sample admitted the second output'));
  await called.promise;
  finish.resolve(); await first;
  sampled.resolve(); called = undefined;
  await assert.rejects(second, refusal);
  // A sample taken after the release is trusted again.
  sampling = undefined;
  await withStorageBudget(b, plan(b), limits, async () => {});
});

test('stale-sample compensation applies only to that admission and never stays reserved', async t => {
  const root = await fixture(t), a = path.join(root, 'a'), b = path.join(root, 'b'), c = path.join(root, 'c');
  await mkdir(a); await mkdir(b); await mkdir(c);
  const limits = storageBudget({ minFreeBytes: 1000 });
  const plan = dir => [{ file: path.join(dir, 'state.json'), bytes: Buffer.alloc(4096) }];
  const reservation = 1024 * 1024 + 4096 + 4096;
  // Room for two outputs: B is admitted even after counting A's released bytes.
  let sampling, called, free = 1000 + 2 * reservation;
  const original = fs.statfs;
  fs.statfs = async () => { called?.resolve(); await sampling; return { bavail: BigInt(free), bsize: 1n }; }; syncBuiltinESMExports();
  t.after(() => { fs.statfs = original; syncBuiltinESMExports(); });
  const entered = Promise.withResolvers(), finish = Promise.withResolvers(), sampled = Promise.withResolvers();
  const holdB = Promise.withResolvers(), enteredB = Promise.withResolvers();
  const first = withStorageBudget(a, plan(a), limits, async () => { entered.resolve(); await finish.promise; });
  await entered.promise;
  sampling = sampled.promise; called = Promise.withResolvers();
  const second = withStorageBudget(b, plan(b), limits, async () => { enteredB.resolve(); await holdB.promise; });
  await called.promise;
  finish.resolve(); await first;
  sampled.resolve(); called = undefined; sampling = undefined;
  await enteredB.promise;
  // While B holds only its own reservation, C fits in the remaining room.
  await withStorageBudget(c, plan(c), limits, async () => {});
  holdB.resolve(); await second;
});

test('repeated refusals reuse the last walk; a smaller write, admission or maintenance rescans', async t => {
  const root = await fixture(t), file = path.join(root, 'state.json'), extra = path.join(root, 'extra.json');
  await writeFile(file, 'x'.repeat(20)); await writeFile(extra, 'x'.repeat(5));
  const limits = storageBudget({ maxBytes: 25, maxFiles: 20, minFreeBytes: 1 });
  const write = bytes => withStorageBudget(root, [{ file, bytes }], limits, () => writeFile(file, bytes));
  await assert.rejects(write('x'.repeat(21)), refusal);
  // Freed space is not seen until a rescan: the cached walk still refuses.
  await rm(extra);
  await assert.rejects(write('x'.repeat(21)), refusal);
  // Maintenance clears the cached walk, so the same write is admitted.
  await withStorageBudget(root, [{ file: path.join(root, 'pack.tmp'), bytes: '' }], limits, async () => {}, { maintenance: true });
  await write('x'.repeat(21));
  assert.equal((await storageUsage(root)).bytes, 21);
  // A write that fits under the cached usage is confirmed by a fresh walk,
  // which sees the freed space; admission then clears the cached refusal.
  await writeFile(extra, 'x'.repeat(4));
  await assert.rejects(write('x'.repeat(22)), refusal);
  await rm(extra);
  await assert.rejects(write('x'.repeat(22)), refusal);
  await write('x'.repeat(20));
  await write('x'.repeat(22));
  assert.equal((await storageUsage(root)).bytes, 22);
});
