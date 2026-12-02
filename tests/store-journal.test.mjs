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
// process died before its background backup publication.
async function crashImage(source, target, { dropDeferred = false } = {}) {
  await cp(source, target, { recursive: true, filter: file => !path.basename(file).startsWith('store.lock') });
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
  process.env.RS3_JOURNALED_SAVE = '1';
  assert.equal(runtimeEnvironment({ datasetId: 'open-f2p' }).RS3_JOURNALED_SAVE, '1');
  assert.equal(runtimeEnvironment({ datasetId: 'open-f2p' }, { probe: true }).RS3_JOURNALED_SAVE, '1');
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
