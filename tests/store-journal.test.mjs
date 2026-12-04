import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, cp, mkdir, mkdtemp, readFile, readdir, rm, stat, truncate, unlink, writeFile } from 'node:fs/promises';
import fs from 'node:fs';
import zlib from 'node:zlib';
import { execFile } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import os from 'node:os';
import { openStore } from '../app/storage/store.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { JOURNAL_FILE, frameRecord, parseJournal } from '../app/storage/store-journal.mjs';
import { checkStoreInitialization } from '../app/storage/initialization.mjs';
import { runtimeEnvironment } from '../scripts/linux/runtime.mjs';
import { snapshotPath, snapshotStore } from '../app/storage/snapshot.mjs';
import { capturePluginItemFiles } from '../app/storage/plugin-item-snapshot.mjs';
import { fixture as ownedFixture, options as ownedOptions, commands as ownedCommands, now as ownedNow, world as ownedWorld,
  taskCatalogue as ownedCatalogue } from './helpers/owned-format2-fixture.mjs';

const world = { chunks: new Map([['100', { id: '100' }], ['200', { id: '200' }]]), neighbors: new Map(), walkable: new Set(['100', '200']), f2p: new Set(['100', '200']) };
const now = () => new Date('2026-10-25T12:00:00.000Z');
const keyId = '11111111-1111-4111-8111-111111111111', clientId = '9f1c6f4e-2b7a-4c39-9d55-0d3c1f0b8a21';
const idFor = (session, sequence = 1) => `v3.${session.scope}.${session.slot}.${session.generation}.${sequence}`;
const actor = memberId => ({ kind: 'invite', label: 'Synthetic login', inviteId: 'synthetic-' + memberId, memberId });
function seed() {
  const state = createGroupState([{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }]);
  state.tasks = Array.from({ length: 8 }, (_, index) => ({ id: `custom:${index}`, label: `Synthetic task ${index}`, category: 'custom' }));
  state.members[0].selected = ['100', '200'];
  state.members[0].runescapeName = 'SyntheticOne'; state.members[1].runescapeName = 'SyntheticTwo';
  return state;
}
// Every ordinary command family that should stay on the append path.
const script = [
  { type: 'claim-task', memberId: 'one', taskId: 'custom:0' },
  { type: 'complete-task', memberId: 'one', taskId: 'custom:0', completed: true },
  { type: 'undo' },
  { type: 'roll', memberId: 'one', count: 2 },
  { type: 'set-note', memberId: 'two', chunkId: '100', note: 'Synthetic note with "quotes" and ☃' },
  { type: 'complete-task', memberId: 'two', taskId: 'custom:3', completed: true },
  { type: 'set-rule', ruleId: 'access.shared', value: false },
  { type: 'set-preference', memberId: 'one', preferenceId: 'advanced', value: true },
];

// One cleanup per test: close every store it opened, then remove the root.
const cleanups = new WeakMap();
function cleanup(t) {
  if (!cleanups.has(t)) {
    const state = { stores: [], roots: [] };
    cleanups.set(t, state);
    t.after(async () => {
      for (const store of state.stores.reverse()) await store.close().catch(() => {});
      for (const root of state.roots) await rm(root, { recursive: true, force: true });
    });
  }
  return cleanups.get(t);
}
async function directory(t, prefix = 'rs3-store-journal-') {
  const root = await mkdtemp(path.join(os.tmpdir(), prefix));
  cleanup(t).roots.push(root);
  return root;
}
function opener(t) {
  return async (dataDir, extra = {}) => {
    const store = await openStore({ dataDir, initialState: seed(), world, now, random: () => 0, ...extra });
    cleanup(t).stores.push(store); return store;
  };
}
const exists = file => stat(file).then(() => true, error => { if (error.code === 'ENOENT') return false; throw error; });
const diskRevision = async dataDir => JSON.parse(await readFile(path.join(dataDir, 'state.json'))).state.revision;
async function journalRecords(dataDir) {
  return parseJournal(await readFile(path.join(dataDir, JOURNAL_FILE))).records.map(record => record.payload);
}
// The files a power cut would leave: everything but the live writer's lock.
// Backups the journal still owes can optionally be dropped, as if the
// process died before its background backup publication. Skips atomic .tmp
// files and tolerates a live background rename out from under readdir.
async function copyCrashTree(source, target) {
  await mkdir(target, { recursive: true });
  for (const entry of await readdir(source, { withFileTypes: true })) {
    if (entry.name.startsWith('store.lock') || entry.name.endsWith('.tmp')) continue;
    const from = path.join(source, entry.name), to = path.join(target, entry.name);
    if (entry.isDirectory()) { await copyCrashTree(from, to); continue; }
    try { await cp(from, to); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}
async function crashImage(source, target, { dropDeferred = false } = {}) {
  await copyCrashTree(source, target);
  if (!dropDeferred) return [];
  const ids = (await journalRecords(target)).filter(record => record.backup).map(record => record.backup.id);
  for (const id of ids) await unlink(path.join(target, 'backups', id)).catch(error => { if (error.code !== 'ENOENT') throw error; });
  return ids;
}
async function play(stores, commands = script) {
  for (const command of commands) {
    const revisions = new Set(stores.map(store => store.getState().revision));
    assert.equal(revisions.size, 1);
    for (const store of stores) await store.command(command, [...revisions][0]);
  }
}
// Fault injection: wrap one fs/promises function for the rest of the test (or
// until the returned restore runs). Named ESM imports follow the patch.
function patchFs(t, name, wrap) {
  const original = fs.promises[name];
  fs.promises[name] = wrap(original);
  syncBuiltinESMExports();
  const restore = () => { if (fs.promises[name] !== original) { fs.promises[name] = original; syncBuiltinESMExports(); } };
  t.after(restore);
  return restore;
}
const failure = (code, message = 'Synthetic ' + code) => Object.assign(new Error(message), { code });
const same = (a, b) => path.resolve(String(a)) === path.resolve(String(b));
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex');
const quiet = t => t.mock.method(console, 'warn', () => {});
const warned = (spy, pattern) => spy.mock.calls.some(call => pattern.test(String(call.arguments[0])));
// A read-only opener in another process: no in-process lock orders it after
// the live writer, as for a sibling server or an isolated export worker.
const storeModule = pathToFileURL(path.resolve(import.meta.dirname, '../app/storage/store.mjs')).href;
async function otherProcessRevision(dataDir) {
  const code = `import { openStore } from ${JSON.stringify(storeModule)};
const world = { chunks: new Map([['100', { id: '100' }], ['200', { id: '200' }]]), neighbors: new Map(), walkable: new Set(['100', '200']), f2p: new Set(['100', '200']) };
const store = await openStore({ dataDir: process.argv[1], readOnly: true, world, now: () => new Date(${JSON.stringify(now().toISOString())}) });
process.stdout.write(String(store.getState().revision));
await store.close();`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', code, dataDir], { timeout: 60000 });
  return Number(stdout);
}
async function backupsOf(store) {
  const rows = await store.listBackups();
  return Promise.all(rows.map(async row => ({ id: row.id, revision: row.revision, state: (await store.readBackup(row.id)).state })));
}

test('journaledSave option is validated', async t => {
  const dataDir = await directory(t);
  await assert.rejects(openStore({ dataDir, journaledSave: { idle: 1 } }), TypeError);
  await assert.rejects(openStore({ dataDir, journaledSave: 'yes' }), TypeError);
});

test('journaled commands, receipts and plugin currency recover exactly across a crash and match full checkpoints', async t => {
  const root = await directory(t), open = opener(t);
  const journaledDir = path.join(root, 'journaled'), plainDir = path.join(root, 'plain');
  const journaled = await open(journaledDir, { journaledSave: true }), plain = await open(plainDir);
  // Receipts: the session opening is a full checkpoint; the command commits
  // its receipt in the same journal record as the gameplay change.
  const requestId = idFor(await journaled.openActionSession(clientId, { actor: actor('one') }));
  await journaled.command(script[0], 0, { requestId, actor: actor('one') });
  // Session scopes are random per store; the receipts are otherwise alike.
  await plain.command(script[0], 0, { requestId: idFor(await plain.openActionSession(clientId, { actor: actor('one') })), actor: actor('one') });
  await play([journaled, plain], script.slice(1));
  const sentAt = now().toISOString();
  for (const store of [journaled, plain]) await store.observePluginCurrency({ memberId: 'one', keyId, seq: 1, sentAt, coins: 1234 });
  const revision = journaled.getState().revision;
  assert.equal(revision, script.length + 1);
  assert.deepEqual(journaled.getState(), plain.getState());

  // Ordinary commands appended instead of rewriting state.json.
  assert.equal(await diskRevision(journaledDir), 0);
  const records = await journalRecords(journaledDir);
  assert.equal(records[0].kind, 'base'); assert.equal(records.length, revision + 1);
  assert.deepEqual(records.slice(1).map(record => record.revision), Array.from({ length: revision }, (_, index) => index + 1));

  // A crash before any background backup was published.
  const crashed = path.join(root, 'crashed'), owed = await crashImage(journaledDir, crashed, { dropDeferred: true });
  assert(owed.length > 0, 'the crash image owes deferred backups');
  const reader = await open(crashed, { readOnly: true });
  assert.equal(reader.getState().revision, revision);
  assert.deepEqual(reader.getState(), plain.getState());
  assert.deepEqual(reader.getReadState(), plain.getReadState());
  assert.deepEqual(reader.getTaskClaimReadState(), plain.getTaskClaimReadState());
  await reader.close();
  assert(await exists(path.join(crashed, JOURNAL_FILE)), 'a read-only open never truncates or compacts');

  const recovered = await open(crashed, { journaledSave: true });
  assert.deepEqual(recovered.getState(), plain.getState());
  assert.equal(await exists(path.join(crashed, JOURNAL_FILE)), false, 'a writable open folds the journal into state.json');
  assert.equal(await diskRevision(crashed), revision);
  // The durable receipt still answers its retry without a new revision, and
  // still refuses a different command under the same request ID.
  assert.equal((await recovered.command(script[0], 0, { requestId, actor: actor('one') })).revision, revision);
  assert.equal(recovered.getState().revision, revision);
  await assert.rejects(recovered.command(script[6], 0, { requestId, actor: actor('one') }), { code: 'REQUEST_ID_MISMATCH' });
  for (const id of owed) assert(await exists(path.join(crashed, 'backups', id)), `recovered deferred backup ${id}`);
  const expected = await backupsOf(plain), actual = await backupsOf(recovered);
  assert.deepEqual(actual.map(row => [row.revision, row.state]), expected.map(row => [row.revision, row.state]));
  assert.deepEqual((await backupsOf(journaled)).map(row => row.id), actual.map(row => row.id), 'record backup ids are deterministic');
  assert.deepEqual((await recovered.backup()).state, (await plain.backup()).state);

  // The same exact document results from compaction in every lineage.
  await recovered.close(); await journaled.close(); await plain.close();
  const bytes = await readFile(path.join(journaledDir, 'state.json'));
  assert.deepEqual(await readFile(path.join(crashed, 'state.json')), bytes);
  assert.equal(await exists(path.join(journaledDir, JOURNAL_FILE)), false);
  const document = JSON.parse(bytes), reference = JSON.parse(await readFile(path.join(plainDir, 'state.json')));
  assert.deepEqual(document.state, reference.state);
  assert.deepEqual(Object.keys(document), Object.keys(reference));
  assert.equal(document.actionReceipts.slots[0].receipt.requestId, requestId);
});

test('torn tails, mid-journal corruption, mismatched bases, stale journals and interrupted compaction', async t => {
  const root = await directory(t), open = opener(t), source = path.join(root, 'source');
  const store = await open(source, { journaledSave: { idleMs: 3_600_000 } });
  await play([store], script.slice(0, 4));
  const journalBytes = await readFile(path.join(source, JOURNAL_FILE)), parsed = parseJournal(journalBytes);
  const image = async name => { const target = path.join(root, name); await crashImage(source, target); return target; };

  // A partial final append (header written, payload not) is ignored read-only
  // and truncated by a writer.
  const torn = await image('torn');
  const unfinished = frameRecord(JSON.stringify({ kind: 'commit', padding: 'x'.repeat(300) }));
  const tail = unfinished.subarray(0, unfinished.indexOf(0x0a) + 13);
  await appendFile(path.join(torn, JOURNAL_FILE), tail);
  const tornReader = await open(torn, { readOnly: true });
  assert.equal(tornReader.getState().revision, 4); await tornReader.close();
  assert.equal((await readFile(path.join(torn, JOURNAL_FILE))).length, journalBytes.length + tail.length, 'read-only leaves the tail');
  const tornWriter = await open(torn, { journaledSave: true });
  assert.equal(tornWriter.getState().revision, 4);
  assert.equal(await diskRevision(torn), 4);

  // A final record cut short loses only that unacknowledged command.
  const cut = await image('cut');
  await truncate(path.join(cut, JOURNAL_FILE), journalBytes.length - 7);
  const cutReader = await open(cut, { readOnly: true });
  assert.equal(cutReader.getState().revision, 3); await cutReader.close();
  const cutWriter = await open(cut, { journaledSave: true });
  assert.equal(cutWriter.getState().revision, 3);
  await cutWriter.command(script[4], 3);
  assert.equal(cutWriter.getState().revision, 4);

  // A published (newline-terminated) final frame with a flipped payload byte
  // already passed sync: never silently drop it as a torn tail.
  const publishedCorrupt = await image('published-corrupt');
  const flipped = Buffer.from(journalBytes); flipped[flipped.length - 3] ^= 1;
  await writeFile(path.join(publishedCorrupt, JOURNAL_FILE), flipped);
  assert.throws(() => parseJournal(flipped), { code: 'STORE_JOURNAL_CORRUPT' });
  await assert.rejects(open(publishedCorrupt, { readOnly: true }), { code: 'STORE_JOURNAL_CORRUPT' });
  await assert.rejects(open(publishedCorrupt, { journaledSave: true }), { code: 'STORE_JOURNAL_CORRUPT' });
  assert.deepEqual(await readFile(path.join(publishedCorrupt, JOURNAL_FILE)), flipped, 'published corruption keeps the journal');
  // By contrast, an unsynced pending (NUL-terminated) final frame with a bad
  // checksum is a torn append and recovers cleanly to the prior revision.
  const pendingDamaged = Buffer.from(flipped); pendingDamaged[pendingDamaged.length - 1] = 0;
  assert.equal(parseJournal(pendingDamaged).torn, 'checksum');
  assert.equal(parseJournal(pendingDamaged).records.length, 4);

  // Corruption before the final record is never silently skipped.
  const corrupt = await image('corrupt'), middle = parsed.records[2];
  const damaged = Buffer.from(journalBytes); damaged[middle.end - 3] ^= 1;
  await writeFile(path.join(corrupt, JOURNAL_FILE), damaged);
  await assert.rejects(open(corrupt, { readOnly: true }), { code: 'STORE_JOURNAL_CORRUPT' });
  await assert.rejects(open(corrupt, { journaledSave: true }), { code: 'STORE_JOURNAL_CORRUPT' });
  assert.deepEqual(await readFile(path.join(corrupt, JOURNAL_FILE)), damaged, 'a refused open keeps the evidence');

  // A damaged length in a middle frame header must not turn every later
  // record into an ignorable torn tail. The header digest catches the damage;
  // a length that still passes it (forged, or a digest collision) reaches past
  // the end of the file, and the later intact frames are found anyway.
  const second = parsed.records[2], lineEnd = journalBytes.indexOf(0x0a, second.start);
  const [, length, digest, sum] = /^RJ1 (\d+) ([a-f0-9]{64}) ([a-f0-9]{16})$/.exec(journalBytes.subarray(second.start, lineEnd).toString('latin1'));
  const withHeader = line => Buffer.concat([journalBytes.subarray(0, second.start), Buffer.from(line), journalBytes.subarray(lineEnd)]);
  const longer = `RJ1 ${Number(length) + 100000} ${digest}`;
  for (const [name, bytes] of [['relength', withHeader(`${longer} ${sum}`)], ['forged', withHeader(`${longer} ${sha256(longer).slice(0, 16)}`)]]) {
    const target = await image(name);
    await writeFile(path.join(target, JOURNAL_FILE), bytes);
    assert.throws(() => parseJournal(bytes), { code: 'STORE_JOURNAL_CORRUPT' }, name);
    await assert.rejects(open(target, { readOnly: true }), { code: 'STORE_JOURNAL_CORRUPT' }, name);
    await assert.rejects(open(target, { journaledSave: true }), { code: 'STORE_JOURNAL_CORRUPT' }, name);
    assert.deepEqual(await readFile(path.join(target, JOURNAL_FILE)), bytes, `${name}: nothing was truncated`);
  }

  // Another save's journal beside a checkpoint at the same revision is not
  // proven stale: nothing in it names this state.json, so it is refused.
  const foreign = await image('foreign'), other = path.join(root, 'other');
  const otherStore = await open(other, { journaledSave: true });
  await play([otherStore], script.slice(4, 8));
  await otherStore.close();
  assert.equal(await diskRevision(other), 4);
  await cp(path.join(other, 'state.json'), path.join(foreign, 'state.json'));
  await assert.rejects(open(foreign, { journaledSave: true }), { code: 'STORE_JOURNAL_CORRUPT' });
  await assert.rejects(open(foreign), { code: 'STORE_JOURNAL_CORRUPT' });
  assert.deepEqual(await readFile(path.join(foreign, JOURNAL_FILE)), journalBytes, 'the foreign journal is kept as evidence');

  // A journal whose base is not this state.json, which is not ahead of it.
  const rebased = await image('rebased'), checkpoint = JSON.parse(await readFile(path.join(rebased, 'state.json')));
  await writeFile(path.join(rebased, 'state.json'), JSON.stringify(checkpoint, null, 1));
  await assert.rejects(open(rebased, { journaledSave: true }), { code: 'STORE_JOURNAL_CORRUPT' });
  await assert.rejects(open(rebased), { code: 'STORE_JOURNAL_CORRUPT' }, 'a non-journaling writer refuses it too');

  // Compaction replaced state.json, then the journal was not removed (as if
  // the process died first). Its final checkpoint marker names exactly that
  // state.json, so the journal is provably stale and discarded.
  quiet(t);
  const stale = await image('stale'), staleJournal = path.join(stale, JOURNAL_FILE);
  const keepJournal = patchFs(t, 'unlink', original => async function (file, ...rest) {
    if (same(file, staleJournal)) throw failure('EBUSY');
    return original.call(this, file, ...rest);
  });
  const folder = await open(stale);
  assert.equal(await diskRevision(stale), 4, 'the recovering open compacted');
  await assert.rejects(folder.close(), { code: 'STORE_JOURNAL_NOT_COMPACTED' }, 'close reports a journal it could not remove');
  keepJournal();
  const staleRecords = await journalRecords(stale);
  assert.equal(staleRecords.at(-1).kind, 'checkpoint');
  assert.equal(staleRecords.at(-1).next, sha256(await readFile(path.join(stale, 'state.json'))));
  const staleReader = await open(stale, { readOnly: true });
  assert.equal(staleReader.getState().revision, 4); await staleReader.close();
  const staleWriter = await open(stale, { journaledSave: true });
  assert.equal(staleWriter.getState().revision, 4);
  assert.equal(await exists(path.join(stale, JOURNAL_FILE)), false);

  // Compaction died before its rename: an orphan temporary beside the old
  // checkpoint and the complete journal.
  const interrupted = await image('interrupted');
  await writeFile(path.join(interrupted, `state.json.${process.pid}.0123456789abcdef.tmp`), '{"partial":');
  const resumed = await open(interrupted, { journaledSave: true });
  assert.equal(resumed.getState().revision, 4);
  assert.deepEqual(resumed.getState(), store.getState());
});

test('a live read-only reader and the backup export worker see the latest journaled revision', async t => {
  const root = await directory(t), open = opener(t), dataDir = path.join(root, 'live');
  const writer = await open(dataDir, { journaledSave: true });
  await play([writer], script.slice(0, 3));
  const reader = await open(dataDir, { readOnly: true });
  assert.equal(reader.getState().revision, 3);
  assert.deepEqual(reader.getState(), writer.getState());
  const snapshot = writer.getReadState();
  await play([writer], script.slice(3, 5));
  assert.equal(snapshot.revision, 3, 'captured read snapshots stay at their revision');
  assert.equal((await writer.backup()).state.revision, 5);
  assert.deepEqual((await writer.backup()).state, writer.getState());
  const later = await open(dataDir, { readOnly: true });
  assert.deepEqual(later.getState(), writer.getState());
  assert.deepEqual(later.getReadState(), writer.getReadState());
});

test('store snapshots and evidence captures take the journal with its state.json generation', async t => {
  const root = await directory(t), open = opener(t), dataDir = path.join(root, 'live');
  const writer = await open(dataDir, { journaledSave: true });
  await play([writer], script.slice(0, 3));
  const captured = await capturePluginItemFiles(dataDir);
  assert.deepEqual(captured['state.journal'], await readFile(path.join(dataDir, JOURNAL_FILE)));
  assert.deepEqual(captured['state.json'], await readFile(path.join(dataDir, 'state.json')));
  const id = '00000000-0000-4000-8000-000000000001';
  await writeFile(dataDir + '.dataset.json', '{"synthetic":true}\n');
  await snapshotStore(dataDir, id);
  await play([writer], script.slice(3, 5));
  const copy = path.join(snapshotPath(dataDir, id), 'store');
  assert.equal(await diskRevision(copy), 0);
  assert.equal((await journalRecords(copy)).length, 4);
  const reader = await open(copy, { readOnly: true });
  assert.equal(reader.getState().revision, 3);
  assert.deepEqual(reader.getState().members, (await writer.readBackup((await writer.listBackups()).find(row => row.revision === 3).id)).state.members);
});

test('beforeCommit refusal and beforeMemberNameChange keep durable state unchanged', async t => {
  const root = await directory(t), open = opener(t);
  let refuse = false, refuseName = false;
  const names = [];
  const hooks = {
    beforeCommit() { if (refuse) throw Object.assign(new Error('Synthetic commit refusal'), { status: 503 }); },
    beforeMemberNameChange(changes) { if (refuseName) throw Object.assign(new Error('Synthetic rename refusal'), { status: 503 }); names.push(changes); },
  };
  const journaledDir = path.join(root, 'journaled'), plainDir = path.join(root, 'plain');
  const journaled = await open(journaledDir, { journaledSave: true, ...hooks }), plain = await open(plainDir, hooks);
  await play([journaled, plain], script.slice(0, 2));
  const before = await readFile(path.join(journaledDir, JOURNAL_FILE));
  refuse = true;
  for (const store of [journaled, plain]) await assert.rejects(store.command(script[2], 2), /Synthetic commit refusal/);
  refuse = false;
  assert.deepEqual(await readFile(path.join(journaledDir, JOURNAL_FILE)), before, 'a refused command appends nothing');
  assert.equal(journaled.getState().revision, 2);
  assert.deepEqual((await journaled.listBackups()).map(row => row.revision), (await plain.listBackups()).map(row => row.revision));

  for (const store of [journaled, plain]) {
    await store.command({ type: 'set-runescape-name', memberId: 'two', name: 'SynthRenamed' }, 2, { actor: actor('two') });
  }
  assert.equal(names.length, 2); assert.deepEqual(names[0], names[1]);
  refuseName = true;
  const renameBefore = await readFile(path.join(journaledDir, JOURNAL_FILE));
  for (const store of [journaled, plain]) {
    await assert.rejects(store.command({ type: 'set-runescape-name', memberId: 'two', name: 'SynthRefused' }, 3, { actor: actor('two') }), /Synthetic rename refusal/);
  }
  refuseName = false;
  assert.deepEqual(await readFile(path.join(journaledDir, JOURNAL_FILE)), renameBefore);
  const crashed = path.join(root, 'crashed'); await crashImage(journaledDir, crashed);
  const recovered = await open(crashed, { journaledSave: true });
  assert.deepEqual(recovered.getState(), plain.getState());
  assert.equal(recovered.getState().members[1].runescapeName, 'SynthRenamed');
});

test('replace is a full checkpoint; freeze and close compact the journal', async t => {
  const root = await directory(t), open = opener(t), dataDir = path.join(root, 'store');
  let store = await open(dataDir, { journaledSave: true, retention: false });
  await play([store], script.slice(0, 2));
  assert(await exists(path.join(dataDir, JOURNAL_FILE)));
  const document = await store.backup();
  await store.replace(document, 2);
  assert.equal(await exists(path.join(dataDir, JOURNAL_FILE)), false, 'replace is a full checkpoint');
  assert.equal(await diskRevision(dataDir), store.getState().revision);
  await store.command(script[4], store.getState().revision);
  assert(await exists(path.join(dataDir, JOURNAL_FILE)));
  const checkpoint = await store.freeze();
  assert.equal(await exists(path.join(dataDir, JOURNAL_FILE)), false, 'freeze compacts');
  assert.equal(checkpoint.revision, store.getState().revision);
  assert.equal(await diskRevision(dataDir), checkpoint.revision);
  await store.close();
  store = await open(dataDir, { expectedCheckpoint: checkpoint, liveSwapStrict: true, journaledSave: true, retention: false });
  await store.command(script[6], checkpoint.revision);
  assert(await exists(path.join(dataDir, JOURNAL_FILE)), 'a strict live-swap writer journals too');
  await store.close();
  assert.equal(await exists(path.join(dataDir, JOURNAL_FILE)), false, 'close compacts');
  assert.equal(await diskRevision(dataDir), checkpoint.revision + 1);
});

test('compaction runs by record count and idle time without blocking commands', async t => {
  const root = await directory(t), open = opener(t);
  const counted = path.join(root, 'counted'), idle = path.join(root, 'idle');
  const byCount = await open(counted, { journaledSave: { maxRecords: 3 } });
  await play([byCount], script.slice(0, 3));
  await byCount.command(script[3], 3);
  // The queued compaction ran before the fourth command, which then started a new journal.
  assert.equal(await diskRevision(counted), 3);
  assert.equal((await journalRecords(counted)).length, 2);
  const byIdle = await open(idle, { journaledSave: { idleMs: 20 } });
  await play([byIdle], script.slice(0, 2));
  const deadline = Date.now() + 5000;
  while (await exists(path.join(idle, JOURNAL_FILE)) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
  assert.equal(await exists(path.join(idle, JOURNAL_FILE)), false);
  assert.equal(await diskRevision(idle), 2);
  await byIdle.command(script[2], 2);
  assert.equal(byIdle.getState().revision, 3);
});

test('storage budget is enforced on appends and on compaction', async t => {
  const root = await directory(t), open = opener(t), source = path.join(root, 'source'), dataDir = path.join(root, 'budget');
  const previous = process.env.RS3_STORE_MAX_BYTES;
  t.after(() => { if (previous === undefined) delete process.env.RS3_STORE_MAX_BYTES; else process.env.RS3_STORE_MAX_BYTES = previous; });
  const store = await open(source, { journaledSave: true });
  await play([store], script.slice(0, 2));
  await store.listBackups();
  await crashImage(source, dataDir);
  const journal = await readFile(path.join(dataDir, JOURNAL_FILE)), checkpoint = await readFile(path.join(dataDir, 'state.json'));
  const usage = await store.storageUsage();
  process.env.RS3_STORE_MAX_BYTES = String(usage.bytes + 1);
  // The startup compaction would grow state.json past the budget: the journal
  // stays authoritative, and an append is refused before it is written.
  const limited = await open(dataDir, { journaledSave: true });
  assert.equal(limited.getState().revision, 2);
  assert.deepEqual(await readFile(path.join(dataDir, JOURNAL_FILE)), journal);
  assert.deepEqual(await readFile(path.join(dataDir, 'state.json')), checkpoint);
  // A save the budget refused was never admitted: unlike a hook refusal, it
  // publishes no preimage backup, however often it is retried.
  await limited.listBackups();
  const backupFiles = await readdir(path.join(dataDir, 'backups'));
  for (let attempt = 0; attempt < 3; attempt++) {
    await assert.rejects(limited.command(script[2], 2), error => error.status === 507 && error.code === 'STORAGE_BUDGET_EXCEEDED');
  }
  await limited.listBackups();
  assert.deepEqual(await readdir(path.join(dataDir, 'backups')), backupFiles, 'refused saves published no backup');
  assert.equal(limited.getState().revision, 2);
  assert.deepEqual(await readFile(path.join(dataDir, JOURNAL_FILE)), journal);
  // close() must not look like a clean checkpoint while committed records
  // remain only in the journal: a rollback relies on that.
  await assert.rejects(limited.close(), error => error.code === 'STORE_JOURNAL_NOT_COMPACTED' && error.cause?.code === 'STORAGE_BUDGET_EXCEEDED');
  assert.deepEqual(await readFile(path.join(dataDir, JOURNAL_FILE)), journal, 'a refused closing compaction keeps the journal');
  delete process.env.RS3_STORE_MAX_BYTES;
  const reopened = await open(dataDir, { journaledSave: true });
  assert.equal(reopened.getState().revision, 2);
  assert.equal(await exists(path.join(dataDir, JOURNAL_FILE)), false);
  await reopened.command(script[2], 2);
  assert.equal(reopened.getState().revision, 3);
});

test('owned format-2 stores journal ordinary commands and recover them exactly', async t => {
  const root = await directory(t, 'rs3-store-journal-owned-'), catalogueRoot = path.join(root, 'catalogue');
  const settings = { now: ownedNow, world: ownedWorld, taskCatalogue: ownedCatalogue, random: () => 0, completionCodec: false, retention: false };
  const open = async (dataDir, extra = {}) => {
    const store = await openStore({ ...settings, dataDir, initialState: ownedFixture().state, ...extra }); cleanup(t).stores.push(store); return store;
  };
  const events = [];
  const journaledDir = path.join(root, 'journaled'), plainDir = path.join(root, 'plain');
  const journaled = await open(journaledDir, { journaledSave: true, ownedFormat2: { ...ownedOptions(catalogueRoot), crash: point => events.push(point) } });
  const plain = await open(plainDir, { ownedFormat2: ownedOptions(catalogueRoot) });
  for (const command of ownedCommands) {
    const revision = plain.getState().revision;
    await journaled.command(command, revision); await plain.command(command, revision);
  }
  assert(events.includes('journal-record-durable'), 'owned commands reached the journal path');
  assert(events.indexOf('dependencies-durable') < events.indexOf('journal-record-durable'));
  assert(await exists(path.join(journaledDir, JOURNAL_FILE)));
  assert.deepEqual((await journaled.backup()).state, (await plain.backup()).state);
  const crashed = path.join(root, 'crashed'); await crashImage(journaledDir, crashed);
  const reader = await open(crashed, { readOnly: true, ownedFormat2: ownedOptions(catalogueRoot) });
  assert.equal(reader.getState().revision, plain.getState().revision);
  await reader.close();
  const recovered = await open(crashed, { journaledSave: true, ownedFormat2: ownedOptions(catalogueRoot) });
  assert.deepEqual((await recovered.backup()).state, (await plain.backup()).state);
  assert.equal(JSON.parse(await readFile(path.join(crashed, 'state.json'))).storage.schemaVersion, 2);
  await recovered.close(); await journaled.close(); await plain.close();
  assert.deepEqual(await readFile(path.join(crashed, 'state.json')), await readFile(path.join(journaledDir, 'state.json')));
});

test('a journal whose directory entry cannot be synced is never used; the command takes a full checkpoint', async t => {
  const warn = quiet(t);
  const root = await directory(t), open = opener(t), dataDir = path.join(root, 'store');
  const store = await open(dataDir, { journaledSave: true });
  await store.listBackups();
  // EIO is not one of the platform cases syncDirectory tolerates.
  let failures = 0;
  patchFs(t, 'open', original => async function (file, ...rest) {
    if (failures < 1 && same(file, dataDir)) { failures++; throw failure('EIO'); }
    return original.call(this, file, ...rest);
  });
  await store.command(script[0], 0);
  assert.equal(failures, 1, 'the journal creation synced the directory');
  assert(warned(warn, /journal creation failed \(EIO\)/));
  assert.equal(store.getState().revision, 1);
  assert.equal(await diskRevision(dataDir), 1, 'the command fell back to a full checkpoint');
  assert.equal(await exists(path.join(dataDir, JOURNAL_FILE)), false, 'the unsynced journal was removed');
  await store.command(script[1], 1);
  assert.equal(await diskRevision(dataDir), 1);
  assert.equal((await journalRecords(dataDir)).length, 2, 'the next command journals normally');
});

test('a commit frame is invisible to other readers until its sync succeeds, and a failed sync rolls it back', async t => {
  const root = await directory(t), open = opener(t), dataDir = path.join(root, 'live'), journalPath = path.join(dataDir, JOURNAL_FILE);
  let armed = false, reached, release;
  const blocked = new Promise(resolve => { reached = resolve; });
  patchFs(t, 'open', original => async function (file, ...rest) {
    const handle = await original.call(this, file, ...rest);
    if (same(file, journalPath)) {
      const datasync = handle.datasync.bind(handle);
      handle.datasync = async () => {
        if (!armed) return datasync();
        armed = false; reached();
        await new Promise(resolve => { release = resolve; });
        throw failure('EIO');
      };
    }
    return handle;
  });
  const writer = await open(dataDir, { journaledSave: true });
  await play([writer], script.slice(0, 2));
  const before = await readFile(journalPath);
  armed = true;
  const command = writer.command(script[2], 2);
  await blocked;
  // The frame is fully written, but its sync has not returned and may fail.
  const inFlight = await readFile(journalPath);
  assert.equal(inFlight.length > before.length, true);
  assert.equal(inFlight.at(-1), 0, 'the frame still carries its pending terminator');
  assert.equal(parseJournal(inFlight).records.length, 3, 'readers ignore the pending frame');
  assert.equal(parseJournal(inFlight, { pending: true }).records.length, 4, 'exclusive recovery would adopt it');
  assert.equal(await otherProcessRevision(dataDir), 2, 'a reader in another process does not see the unsynced commit');
  release();
  await assert.rejects(command, { code: 'EIO' });
  assert.deepEqual(await readFile(journalPath), before, 'the failed append was truncated away');
  assert.equal(writer.getState().revision, 2);
  assert.equal(await otherProcessRevision(dataDir), 2);
  await writer.command(script[2], 2);
  assert.equal(writer.getState().revision, 3);
  assert.equal(await otherProcessRevision(dataDir), 3, 'a terminated frame is visible');

  // A crash after the sync but before the newline: the record was durable, so
  // the exclusive writer adopts (and terminates) it; read-only openers do not.
  // A pending terminator before later records only lost its newline.
  const crashed = path.join(root, 'crashed');
  await crashImage(dataDir, crashed);
  const bytes = await readFile(path.join(crashed, JOURNAL_FILE)), frames = parseJournal(bytes).records;
  bytes[frames[1].end - 1] = 0; bytes[bytes.length - 1] = 0;
  await writeFile(path.join(crashed, JOURNAL_FILE), bytes);
  const reader = await open(crashed, { readOnly: true });
  assert.equal(reader.getState().revision, 2); await reader.close();
  assert.deepEqual(await readFile(path.join(crashed, JOURNAL_FILE)), bytes, 'a reader leaves the pending frame alone');
  const recovered = await open(crashed, { journaledSave: { idleMs: 3_600_000 } });
  assert.equal(recovered.getState().revision, 3);
  assert.deepEqual(recovered.getState(), writer.getState());
  assert.equal(await diskRevision(crashed), 3);
});

test('a save journal without state.json is prior gameplay evidence', async t => {
  const root = await directory(t), open = opener(t), source = path.join(root, 'source'), orphan = path.join(root, 'orphan');
  const store = await open(source, { journaledSave: true });
  await play([store], script.slice(0, 2));
  await mkdir(orphan);
  await cp(path.join(source, JOURNAL_FILE), path.join(orphan, JOURNAL_FILE));
  await cp(path.join(source, 'access-token'), path.join(orphan, 'access-token'));
  await assert.rejects(checkStoreInitialization(orphan), { code: 'SAVED_STATE_MISSING' });
  await assert.rejects(open(orphan, { journaledSave: true }), { code: 'SAVED_STATE_MISSING' });
  assert.equal(await exists(path.join(orphan, 'state.json')), false, 'no fresh save replaced the lost one');
  assert(await exists(path.join(orphan, JOURNAL_FILE)));
});

test('a restore publishes a backup the journal still owes instead of deadlocking on its background publication', async t => {
  const root = await directory(t), dataDir = path.join(root, 'store'), backupsDir = path.join(dataDir, 'backups');
  // A fresh store module whose gzip the test can hold.
  let hold, held;
  const gzip = zlib.gzip;
  zlib.gzip = function (...args) {
    if (!hold) return gzip.apply(this, args);
    const gate = hold; hold = undefined; held();
    const callback = args.at(-1);
    return gzip.apply(this, [...args.slice(0, -1), (...result) => { void gate.then(() => callback(...result)); }]);
  };
  syncBuiltinESMExports();
  let fresh;
  try { fresh = await import('../app/storage/store.mjs?journal-restore-deadlock'); }
  finally { zlib.gzip = gzip; syncBuiltinESMExports(); }
  const store = await fresh.openStore({ dataDir, initialState: seed(), world, now, random: () => 0, journaledSave: { idleMs: 3_600_000 } });
  cleanup(t).stores.push(store);
  await store.command(script[0], 0);
  await store.listBackups();
  const document = await store.backup();

  // The next commit's backup is owed; its background job is compressing,
  // holding no lock, when the restore takes the store lock and budget gate.
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  const compressing = new Promise(resolve => { held = resolve; });
  hold = gate;
  await store.command(script[1], 1);
  await compressing;
  const owed = (await journalRecords(dataDir)).at(-1).backup.id;
  assert.equal(await exists(path.join(backupsDir, owed)), false);
  let insideGate = false;
  patchFs(t, 'open', original => async function (file, flags, ...rest) {
    // The restore's own preimage publishes under the budget gate, before its
    // checkpoint needs the owed backup.
    if (!insideGate && flags === 'wx' && same(path.dirname(String(file)), backupsDir)) { insideGate = true; release(); }
    return original.call(this, file, flags, ...rest);
  });
  const fallback = setTimeout(release, 10_000);
  let timer;
  const outcome = await Promise.race([store.replace(document, 2).then(() => 'restored'),
    new Promise(resolve => { timer = setTimeout(resolve, 30_000, 'deadlocked'); })]);
  clearTimeout(fallback); clearTimeout(timer);
  assert(insideGate, 'the background job resumed while the restore held its locks');
  assert.equal(outcome, 'restored');
  assert.equal(store.getState().revision, 3);
  assert(await exists(path.join(backupsDir, owed)), 'the owed backup was published once');
  assert.equal(await exists(path.join(dataDir, JOURNAL_FILE)), false);
  await store.listBackups();
});

test('one failing deferred backup does not block backup listing, reads or exports', async t => {
  const warn = quiet(t);
  const root = await directory(t), open = opener(t), dataDir = path.join(root, 'store'), backupsDir = path.join(dataDir, 'backups');
  const store = await open(dataDir, { journaledSave: { idleMs: 3_600_000 } });
  await store.command(script[0], 0);
  const published = (await store.listBackups()).find(row => row.revision === 0);
  assert(published);
  let failing = true;
  patchFs(t, 'open', original => async function (file, flags, ...rest) {
    if (failing && flags === 'wx' && same(path.dirname(String(file)), backupsDir)) throw failure('EIO');
    return original.call(this, file, flags, ...rest);
  });
  await store.command(script[1], 1);
  const owed = (await journalRecords(dataDir)).at(-1).backup.id;
  const rows = await store.listBackups();
  assert(rows.some(row => row.id === published.id));
  assert(!rows.some(row => row.id === owed));
  assert.equal((await store.readBackup(published.id)).state.revision, 0);
  assert((await store.exportBackup()).bytes.length > 0);
  assert.equal((await store.backup()).state.revision, 2);
  assert(warned(warn, /deferred backup failed \(EIO\)/));
  failing = false;
  assert((await store.listBackups()).some(row => row.id === owed), 'the owed backup is retried and published');
});

test('the managed Linux runtime passes RS3_JOURNALED_SAVE through to serving and probes', t => {
  const previous = process.env.RS3_JOURNALED_SAVE;
  t.after(() => { if (previous === undefined) delete process.env.RS3_JOURNALED_SAVE; else process.env.RS3_JOURNALED_SAVE = previous; });
  for (const value of ['1', '0']) {
    process.env.RS3_JOURNALED_SAVE = value;
    assert.equal(runtimeEnvironment({ datasetId: 'open-f2p' }).RS3_JOURNALED_SAVE, value);
    assert.equal(runtimeEnvironment({ datasetId: 'open-f2p' }, { probe: true }).RS3_JOURNALED_SAVE, value);
  }
});

test('server app enables journaled saves by default and disables them when RS3_JOURNALED_SAVE=0', async t => {
  const { createServer } = await import('../app/server.mjs');
  const { emptyMetadataDataset } = await import('./helpers/server-dataset.mjs');
  const previous = process.env.RS3_JOURNALED_SAVE;
  t.after(() => { if (previous === undefined) delete process.env.RS3_JOURNALED_SAVE; else process.env.RS3_JOURNALED_SAVE = previous; });
  const root = await directory(t), dataset = await emptyMetadataDataset();
  const definitions = { chunks: { '12341': {}, '12342': {} }, walkableChunks: ['12341', '12342'], walkableChunksF2P: ['12341', '12342'] };
  for (const [label, envValue, expectJournal] of [['default', undefined, true], ['disabled', '0', false]]) {
    if (envValue === undefined) delete process.env.RS3_JOURNALED_SAVE;
    else process.env.RS3_JOURNALED_SAVE = envValue;
    const dataDir = path.join(root, label);
    const app = await createServer({
      dataset, dataDir, definitions, taskMap: {},
      initialState: createGroupState([{ id: 'one', name: 'One', unlocked: ['12341'] }, { id: 'two', name: 'Two', unlocked: ['12342'] }]),
      port: 0, loopbackPort: undefined, predictionPrewarm: false, retention: false,
      mapAssetsDir: path.join(dataDir, 'absent-map'), gameDataDir: path.join(dataDir, 'absent-game'),
    });
    try {
      await app.store.command({ type: 'set-note', memberId: 'one', chunkId: '12341', note: `Mode ${label}` }, 0);
      assert.equal(await exists(path.join(dataDir, JOURNAL_FILE)), expectJournal, `journal presence for ${label}`);
    } finally {
      await app.close();
    }
    assert.equal(await exists(path.join(dataDir, JOURNAL_FILE)), false, `clean close compacts ${label}`);
    assert.equal(JSON.parse(await readFile(path.join(dataDir, 'state.json'), 'utf8')).state.revision, 1);
  }
});

test('release-pack-check and quick-build snapshots include state.journal and detect journal-only writes', async t => {
  const { snapshot, saveIdentity } = await import('../scripts/private-companion/release-pack-check.mjs');
  const { digestValue } = await import('../scripts/private-companion/release-identity.mjs');
  const { probeChain } = await import('../scripts/release/pc/quick-build.mjs');
  const root = await directory(t), open = opener(t), dataDir = path.join(root, 'live');
  const writer = await open(dataDir, { journaledSave: { idleMs: 3_600_000 } });
  const before = digestValue(await saveIdentity(dataDir));
  await writer.command(script[0], 0);
  assert.equal(await exists(path.join(dataDir, JOURNAL_FILE)), true);
  const after = digestValue(await saveIdentity(dataDir));
  assert.notEqual(after, before, 'saveIdentity changes when a command writes only to state.journal');

  // Direct release-pack-check snapshot preserves the journaled revision.
  const copy = path.join(root, 'pack-copy');
  await snapshot(dataDir, copy);
  assert.equal(await exists(path.join(copy, JOURNAL_FILE)), true);
  const reader = await open(copy);
  assert.equal(reader.getState().revision, 1, 'release-pack-check snapshot replays revision 1');
  await reader.close();

  // quick-build probeChain copies state.journal so probes inspect revision 1, not stale revision 0.
  let probedRevision = -1;
  const fakeReport = {
    authored: { ids: ['t1'], aliases: {} }, saved: {}, datasetAuthored: {}, datasetAuthoredKeys: {},
    historyEvents: ['h0'], historyTypes: ['set-note'], historyFieldDigests: [{}],
    migrationArchives: [], migrationConversions: [], migrationConflicts: [],
    migrationSummary: { lostRecords: 0, conflicts: 0, conflictReasons: {}, archiveHistoryCounts: [] },
    progressFields: { members: 'm' }, progressDigest: 'p', taskIds: ['t1'], registryDigest: 'r', tasksServed: true,
  };
  await probeChain(path.resolve(import.meta.dirname, '..'), dataDir, [{ name: 'step0', config: {}, binding: Buffer.from('{}') }], () => {}, {
    probe: async (_script, _config, copyDir) => {
      assert.equal(await exists(path.join(copyDir, JOURNAL_FILE)), true, 'quick-build snapshot copies state.journal');
      const r = await open(copyDir);
      try { probedRevision = r.getState().revision; } finally { await r.close(); }
      return fakeReport;
    },
  });
  assert.equal(probedRevision, 1, 'quick-build probeChain saw journaled revision 1');
});

test('server close drains listeners and teardown even when journal compaction fails on close', async t => {
  const { createServer } = await import('../app/server.mjs');
  const { emptyMetadataDataset } = await import('./helpers/server-dataset.mjs');
  const root = await directory(t), dataDir = path.join(root, 'compaction-fail');
  const definitions = { chunks: { '12341': {}, '12342': {} }, walkableChunks: ['12341', '12342'], walkableChunksF2P: ['12341', '12342'] };
  const app = await createServer({
    dataset: await emptyMetadataDataset(), dataDir, definitions, taskMap: {},
    initialState: createGroupState([{ id: 'one', name: 'One', unlocked: ['12341'] }, { id: 'two', name: 'Two', unlocked: ['12342'] }]),
    port: 0, loopbackPort: undefined, predictionPrewarm: false, retention: false, shutdownDeadlineMs: 250,
    mapAssetsDir: path.join(dataDir, 'absent-map'), gameDataDir: path.join(dataDir, 'absent-game'),
  });
  await app.listen();
  const origin = `http://127.0.0.1:${app.address().port}`;
  await app.store.command({ type: 'set-note', memberId: 'one', chunkId: '12341', note: 'Compaction failure test' }, 0);
  assert.equal(await exists(path.join(dataDir, JOURNAL_FILE)), true);
  // Inject EIO on the state.json checkpoint write during close() so store.close() rejects with STORE_JOURNAL_NOT_COMPACTED.
  const restore = patchFs(t, 'open', original => async function (file, ...rest) {
    if (String(file).includes('state.json.') && String(file).endsWith('.tmp')) throw failure('EIO');
    return original.call(this, file, ...rest);
  });
  try {
    await assert.rejects(app.close(), { code: 'STORE_JOURNAL_NOT_COMPACTED' });
  } finally { restore(); }
  // The HTTP listener must be closed (no hanging server socket left open).
  assert.equal(app.address(), null, 'HTTP listener closed despite compaction refusal');
  await assert.rejects(fetch(`${origin}/api/health`), /fetch failed|ECONNREFUSED/);
});

test('commit syncs the newline boundary before acknowledgement; freeze compaction errors normalize and recover', async t => {
  const root = await directory(t), open = opener(t), dataDir = path.join(root, 'sync-order'), journalPath = path.join(dataDir, JOURNAL_FILE);
  const syncTails = [];
  let failNextSync = false;
  patchFs(t, 'open', original => async function (file, ...rest) {
    const handle = await original.call(this, file, ...rest);
    if (same(file, journalPath)) {
      const datasync = handle.datasync.bind(handle);
      handle.datasync = async () => {
        if (failNextSync) { failNextSync = false; throw failure('EIO'); }
        const bytes = await readFile(journalPath);
        syncTails.push(bytes.at(-1));
        return datasync();
      };
    }
    return handle;
  });
  const writer = await open(dataDir, { journaledSave: { idleMs: 3_600_000 } });
  await writer.command(script[0], 0);
  // Header sync (0x0a), pending payload sync (0x00), then durable newline sync (0x0a).
  assert.deepEqual(syncTails.slice(-3), [0x0a, 0x00, 0x0a], 'payload and newline commit marker are both synced before acknowledgement');

  // Inject EIO on the superseding marker sync inside freeze(): freeze must
  // normalize to STORE_JOURNAL_NOT_COMPACTED (503) and leave the writer usable.
  failNextSync = true;
  await assert.rejects(writer.freeze(), { code: 'STORE_JOURNAL_NOT_COMPACTED', status: 503 });
  assert.equal(writer.getState().revision, 1);
  await writer.command(script[1], 1);
  assert.equal(writer.getState().revision, 2, 'writer stays writable after a recoverable freeze refusal');
  const checkpoint = await writer.freeze();
  assert.equal(checkpoint.revision, 2);
  assert.equal(await exists(journalPath), false);
});

test('owned format-1 inflater refuses a store with an uncompacted state.journal', async t => {
  const { inflateOwnedFormat1 } = await import('../scripts/linux/inflate-owned-format-1.mjs');
  const root = await directory(t), pickerId = 'p_0123456789abcdef0123456789abcdef';
  const pickerDir = path.join(root, 'pickers', pickerId), controlDir = path.join(root, 'control');
  const dataDir = path.join(root, 'legacy'), catalogueRoot = path.join(root, 'catalogue');
  await mkdir(pickerDir, { recursive: true });
  await mkdir(controlDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await mkdir(catalogueRoot, { recursive: true });
  const store = await openStore({ dataDir: pickerDir, initialState: seed(), world, now, random: () => 0, journaledSave: { idleMs: 3_600_000 } });
  await store.command(script[0], 0);
  // Snapshot state.json + state.journal before clean close removes it.
  const copyDir = path.join(root, 'pickers-copy', pickerId);
  await crashImage(pickerDir, copyDir);
  await store.close();
  await rm(pickerDir, { recursive: true, force: true });
  await cp(copyDir, pickerDir, { recursive: true });
  assert(await exists(path.join(pickerDir, JOURNAL_FILE)));

  const settings = {
    dataDir, controlDir,
    multiPicker: {
      pickerRoot: path.join(root, 'pickers'),
      registryDir: path.join(root, 'registry'),
      tombstoneDir: path.join(root, 'tombstones'),
    },
  };
  await mkdir(settings.multiPicker.registryDir, { recursive: true });
  await mkdir(settings.multiPicker.tombstoneDir, { recursive: true });
  await assert.rejects(
    inflateOwnedFormat1({
      settings,
      controller: { async state() { return { stopped: true }; } },
      ownedFormat2: { catalogueRoot, pickerId: 'owned' },
      frozen: { core: {} },
    }),
    /compact and remove state\.journal/
  );
  assert.equal(await exists(path.join(controlDir, 'maintenance.json')), false, 'refusal occurs before creating maintenance pause');
});

test('idle eviction in picker-router does not fence a picker after a failed close compaction', async t => {
  const { createPickerRouter } = await import('../app/picker-router.mjs');
  const { Readable, Writable } = await import('node:stream');
  const root = await directory(t), pickerId = 'p_fedcba9876543210fedcba9876543210';
  const pickerDir = path.join(root, pickerId);
  let opens = 0, failFirstClose = true;
  const router = createPickerRouter({
    registry: {
      getPicker: id => id === pickerId ? { id, lifecycle: 'active', provisioning: 'ready' } : null,
      listPickers: () => [{ id: pickerId, lifecycle: 'active' }],
      pickerDirectory: () => pickerDir,
      groupInvitePoint: () => null,
    },
    legacy: { authenticate: () => ({ kind: 'account', accountId: pickerId, pickerId }) },
    maxOpenContexts: 4,
    idleCloseMs: 25,
    async openContext() {
      opens++;
      const store = await openStore({ dataDir: pickerDir, initialState: seed(), world, now, random: () => 0, retention: false, journaledSave: { idleMs: 3_600_000 } });
      if (opens === 1) await store.command(script[0], 0);
      return {
        store,
        async handle(_req, res) { res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ revision: store.getState().revision, opens })); },
        async close() {
          if (failFirstClose) {
            failFirstClose = false;
            const restore = patchFs(t, 'open', original => async function (file, ...rest) {
              if (String(file).includes('state.json.') && String(file).endsWith('.tmp')) throw failure('EIO');
              return original.call(this, file, ...rest);
            });
            try { await store.close(); } finally { restore(); }
            return;
          }
          await store.close();
        },
        async freeze() { return store.freeze(); },
        revokeDeletion: async () => {},
        fenceDeletion() {},
      };
    },
  });
  t.after(() => router.close().catch(() => {}));
  async function call() {
    const request = Readable.from([]);
    Object.assign(request, { headers: { host: 'localhost' }, method: 'GET', url: '/api/state', complete: true, socket: { remoteAddress: '127.0.0.1' } });
    const headers = new Map();
    let body = '';
    const response = new Writable({ write(chunk, _encoding, callback) { body += chunk.toString('utf8'); callback(); } });
    response.setHeader = (name, value) => headers.set(name.toLowerCase(), value);
    response.getHeader = name => headers.get(name.toLowerCase());
    response.writeHead = status => { response.statusCode = status; response.headersSent = true; };
    await router.handle(request, response, { host: '127.0.0.1' });
    return { status: response.statusCode, json: body ? JSON.parse(body) : null };
  }
  const first = await call();
  assert.equal(first.status, 200);
  assert.equal(first.json.revision, 1);
  // Wait for idle eviction (whose compaction fails with EIO, releasing the lock).
  await new Promise(resolve => setTimeout(resolve, 150));
  assert.equal(await exists(path.join(pickerDir, JOURNAL_FILE)), true, 'journal stayed on disk after failed idle compaction');
  // Before the picker is reopened and compacted, freeze() must refuse rather
  // than report a clean handover — and must restore router admission on refusal.
  await assert.rejects(router.freeze(), { code: 'STORE_JOURNAL_NOT_COMPACTED', status: 503 });
  // Next request must cleanly reopen at revision 1 (NOT stay fenced or frozen at 503).
  const second = await call();
  assert.equal(second.status, 200);
  assert.equal(second.json.revision, 1);
  assert.equal(second.json.opens, 2);
  // Startup recovery compacted the journal, so freeze and close now succeed cleanly.
  assert.equal(await exists(path.join(pickerDir, JOURNAL_FILE)), false);
  await router.freeze();
  await router.close();
});

test('router close refuses unresolved idle compaction and freeze restores admission when an in-flight idle close fails', async t => {
  const { createPickerRouter } = await import('../app/picker-router.mjs');
  const { Readable, Writable } = await import('node:stream');
  const root = await directory(t);
  const pickerA = 'p_' + 'a'.repeat(32), pickerB = 'p_' + 'b'.repeat(32);
  const dirOf = id => path.join(root, id);

  // Part 1: failed idle eviction followed by a failed reopen (EIO before
  // entry.context is assigned) must NOT clear journal tracking; both freeze()
  // and close() still reject with STORE_JOURNAL_NOT_COMPACTED.
  {
    const dirA = dirOf(pickerA);
    let failClose = true, failReopen = false;
    const router = createPickerRouter({
      registry: {
        getPicker: id => id === pickerA ? { id, lifecycle: 'active', provisioning: 'ready' } : null,
        listPickers: () => [{ id: pickerA, lifecycle: 'active' }],
        pickerDirectory: () => dirA,
        groupInvitePoint: () => null,
      },
      legacy: { authenticate: () => ({ kind: 'account', accountId: pickerA, pickerId: pickerA }) },
      maxOpenContexts: 4,
      idleCloseMs: 25,
      async openContext() {
        if (failReopen) { failReopen = false; throw failure('EIO'); }
        const store = await openStore({ dataDir: dirA, initialState: seed(), world, now, random: () => 0, journaledSave: { idleMs: 3_600_000 } });
        await store.command(script[0], 0);
        return {
          store,
          async handle(_req, res) { res.writeHead(200); res.end('{}'); },
          async close() {
            if (!failClose) return store.close();
            failClose = false;
            const restore = patchFs(t, 'open', original => async function (file, ...rest) {
              if (String(file).includes('state.json.') && String(file).endsWith('.tmp')) throw failure('EIO');
              return original.call(this, file, ...rest);
            });
            try { await store.close(); } finally { restore(); }
          },
          async freeze() { return store.freeze(); },
          revokeDeletion: async () => {},
          fenceDeletion() {},
        };
      },
    });
    const send = async id => {
      const request = Readable.from([]);
      Object.assign(request, { headers: { host: 'localhost', picker: id }, method: 'GET', url: '/api/state', complete: true, socket: { remoteAddress: '127.0.0.1' } });
      const headers = new Map(), response = new Writable({ write(_c, _e, cb) { cb(); } });
      response.setHeader = (n, v) => headers.set(n.toLowerCase(), v); response.getHeader = n => headers.get(n.toLowerCase());
      response.writeHead = status => { response.statusCode = status; response.headersSent = true; };
      await router.handle(request, response, { host: '127.0.0.1' }); return response.statusCode;
    };
    assert.equal(await send(pickerA), 200);
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(await exists(path.join(dirA, JOURNAL_FILE)), true);
    failReopen = true;
    assert.equal(await send(pickerA), 503, 'failed reopen returns 503');
    assert.equal(await exists(path.join(dirA, JOURNAL_FILE)), true);
    await assert.rejects(router.freeze(), { code: 'STORE_JOURNAL_NOT_COMPACTED', status: 503 });
    await assert.rejects(router.close(), { code: 'STORE_JOURNAL_NOT_COMPACTED', status: 503 });
  }

  // Part 2: paused idle close rejects during router.freeze()'s final drain ->
  // freeze refuses with STORE_JOURNAL_NOT_COMPACTED and restores admission so
  // unrelated picker B keeps serving 200.
  {
    const dirA = path.join(root, 'p2-a'), dirB = path.join(root, 'p2-b');
    const closeStarted = Promise.withResolvers(), releaseClose = Promise.withResolvers();
    const router = createPickerRouter({
      registry: {
        getPicker: id => [pickerA, pickerB].includes(id) ? { id, lifecycle: 'active', provisioning: 'ready' } : null,
        listPickers: () => [{ id: pickerA, lifecycle: 'active' }, { id: pickerB, lifecycle: 'active' }],
        pickerDirectory: id => id === pickerA ? dirA : dirB,
        groupInvitePoint: () => null,
      },
      legacy: { authenticate: req => ({ kind: 'account', accountId: req.headers.picker, pickerId: req.headers.picker }) },
      maxOpenContexts: 4,
      idleCloseMs: 25,
      async openContext(id) {
        const dir = id === pickerA ? dirA : dirB;
        const store = await openStore({ dataDir: dir, initialState: seed(), world, now, random: () => 0, journaledSave: { idleMs: 3_600_000 } });
        if (id === pickerA) await store.command(script[0], 0);
        return {
          store,
          async handle(_req, res) { res.writeHead(200); res.end('{}'); },
          async close() {
            if (id === pickerA) {
              closeStarted.resolve();
              await releaseClose.promise;
              const restore = patchFs(t, 'open', original => async function (file, ...rest) {
                if (String(file).includes('state.json.') && String(file).endsWith('.tmp')) throw failure('EIO');
                return original.call(this, file, ...rest);
              });
              try { await store.close(); } finally { restore(); }
              return;
            }
            await store.close();
          },
          async freeze() { return store.freeze(); },
          revokeDeletion: async () => {},
          fenceDeletion() {},
        };
      },
    });
    t.after(() => router.close().catch(() => {}));
    const send = async id => {
      const request = Readable.from([]);
      Object.assign(request, { headers: { host: 'localhost', picker: id }, method: 'GET', url: '/api/state', complete: true, socket: { remoteAddress: '127.0.0.1' } });
      const headers = new Map(), response = new Writable({ write(_c, _e, cb) { cb(); } });
      response.setHeader = (n, v) => headers.set(n.toLowerCase(), v); response.getHeader = n => headers.get(n.toLowerCase());
      response.writeHead = status => { response.statusCode = status; response.headersSent = true; };
      await router.handle(request, response, { host: '127.0.0.1' }); return response.statusCode;
    };
    assert.equal(await send(pickerA), 200);
    await closeStarted.promise;
    const freezing = router.freeze();
    // Give freeze a tick to reach its eviction drain awaiting pickerA's paused close.
    await new Promise(resolve => setTimeout(resolve, 20));
    releaseClose.resolve();
    await assert.rejects(freezing, { code: 'STORE_JOURNAL_NOT_COMPACTED', status: 503 });
    assert.equal(await send(pickerB), 200, 'unrelated picker B keeps serving after recoverable freeze refusal');
  }
});

// Before/after latency on a multi-megabyte save. Deterministic pseudo-random
// text keeps backup compression realistic.
function syntheticBulk(bytes) {
  const blocks = [];
  let seed = createHash('sha256').update('synthetic journal benchmark').digest();
  for (let length = 0; length < bytes; length += 64) {
    seed = createHash('sha256').update(seed).digest();
    blocks.push(seed.toString('hex'));
  }
  return blocks.join('').slice(0, bytes);
}
const percentile = (values, fraction) => [...values].sort((a, b) => a - b)[Math.min(values.length - 1, Math.floor(fraction * values.length))];
test('benchmark: ordinary command latency on a multi-MB save, full checkpoint versus journal', async t => {
  const root = await directory(t), open = opener(t);
  const bulk = syntheticBulk(Number(process.env.RS3_JOURNAL_BENCH_BYTES ?? 4 * 1024 * 1024)), iterations = Number(process.env.RS3_JOURNAL_BENCH_COMMANDS ?? 20);
  // Commands arrive at a brisk human pace, so background backups keep up;
  // the pause between commands is not measured.
  const pace = Number(process.env.RS3_JOURNAL_BENCH_PACE_MS ?? 150);
  // Long synthetic chunk notes stand in for a large long-running save.
  const initialState = () => {
    const state = seed();
    for (let index = 0; index * 1024 < bulk.length; index++) {
      (state.members[index % 2].notes ??= {})[String(20000 + index)] = bulk.slice(index * 1024, (index + 1) * 1024);
    }
    return state;
  };
  const results = {};
  for (const mode of ['full', 'journal']) {
    const dataDir = path.join(root, mode);
    const store = await open(dataDir, { initialState: initialState(), ...(mode === 'journal' ? { journaledSave: true } : {}) });
    const samples = [];
    for (let index = 0; index < iterations + 3; index++) {
      const revision = store.getState().revision, started = performance.now();
      await store.command({ type: 'set-note', memberId: 'two', chunkId: '100', note: `Synthetic note ${index}` }, revision);
      if (index >= 3) samples.push(performance.now() - started);
      await new Promise(resolve => setTimeout(resolve, pace));
    }
    await store.listBackups();
    const size = (await stat(path.join(dataDir, 'state.json'))).size;
    results[mode] = { median: percentile(samples, 0.5), p95: percentile(samples, 0.95), max: Math.max(...samples), size };
    await store.close();
    assert.equal(await exists(path.join(dataDir, JOURNAL_FILE)), false);
  }
  const line = mode => `${mode}: median ${results[mode].median.toFixed(1)} ms, p95 ${results[mode].p95.toFixed(1)} ms, max ${results[mode].max.toFixed(1)} ms (state.json ${(results[mode].size / 1048576).toFixed(2)} MiB)`;
  t.diagnostic(line('full')); t.diagnostic(line('journal'));
  console.log(`[store-journal benchmark] ${line('full')}; ${line('journal')}`);
  assert(results.journal.median < results.full.median, 'the journal is faster than a full checkpoint');
  const full = await readFile(path.join(root, 'full', 'state.json')), journal = await readFile(path.join(root, 'journal', 'state.json'));
  assert.deepEqual(JSON.parse(journal).state, JSON.parse(full).state);
  assert.equal((await readdir(path.join(root, 'journal', 'backups'))).length, (await readdir(path.join(root, 'full', 'backups'))).length);
});
