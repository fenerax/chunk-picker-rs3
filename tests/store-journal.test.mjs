import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFile, cp, mkdtemp, readFile, readdir, rm, stat, truncate, unlink, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import path from 'node:path';
import os from 'node:os';
import { openStore } from '../app/storage/store.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { JOURNAL_FILE, parseJournal } from '../app/storage/store-journal.mjs';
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
  const store = await open(source, { journaledSave: true });
  await play([store], script.slice(0, 4));
  const journalBytes = await readFile(path.join(source, JOURNAL_FILE)), parsed = parseJournal(journalBytes);
  const image = async name => { const target = path.join(root, name); await crashImage(source, target); return target; };

  // A partial final append (header written, payload not) is ignored read-only
  // and truncated by a writer.
  const torn = await image('torn');
  await appendFile(path.join(torn, JOURNAL_FILE), 'RJ1 400 ' + 'a'.repeat(64) + '\n{"kind":"com');
  const tornReader = await open(torn, { readOnly: true });
  assert.equal(tornReader.getState().revision, 4); await tornReader.close();
  assert.equal((await readFile(path.join(torn, JOURNAL_FILE))).length, journalBytes.length + 85, 'read-only leaves the tail');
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

  // A journal whose base is not this state.json, which is not ahead of it.
  const rebased = await image('rebased'), checkpoint = JSON.parse(await readFile(path.join(rebased, 'state.json')));
  await writeFile(path.join(rebased, 'state.json'), JSON.stringify(checkpoint, null, 1));
  await assert.rejects(open(rebased, { journaledSave: true }), { code: 'STORE_JOURNAL_CORRUPT' });
  await assert.rejects(open(rebased), { code: 'STORE_JOURNAL_CORRUPT' }, 'a non-journaling writer refuses it too');

  // Compaction replaced state.json, then the process died before removing
  // the journal: the journal is stale and discarded.
  const stale = await image('stale'), compacted = path.join(root, 'compacted');
  await crashImage(source, compacted);
  const folder = await open(compacted); await folder.close();
  assert.equal(await exists(path.join(compacted, JOURNAL_FILE)), false);
  await cp(path.join(compacted, 'state.json'), path.join(stale, 'state.json'));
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
  await assert.rejects(limited.command(script[2], 2), error => error.status === 507 && error.code === 'STORAGE_BUDGET_EXCEEDED');
  assert.equal(limited.getState().revision, 2);
  assert.deepEqual(await readFile(path.join(dataDir, JOURNAL_FILE)), journal);
  await limited.close();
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
