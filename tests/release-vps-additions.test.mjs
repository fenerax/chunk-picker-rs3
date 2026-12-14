import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { encode, inventory, json, sha } from '../scripts/linux/files.mjs';
import { readRelease } from '../scripts/linux/runtime.mjs';
import { backupStopped, checkStoppedCompatibility } from '../scripts/linux/recovery.mjs';
import { deployPrechecked, runOperator } from '../scripts/linux/operator.mjs';
import { deriveVpsAdditions, newestVerifiedBackup } from '../scripts/release/vps/review.mjs';
import { releaseVps } from '../scripts/release/vps/release.mjs';
import { digestValue } from '../scripts/private-companion/release-identity.mjs';
import { probeChain } from '../scripts/release/pc/quick-build.mjs';
import { runServiceOperator } from '../scripts/linux/service-operator.mjs';
import { additionsForPicker, hasAdditions, reviewedDeploymentAdditions } from '../scripts/linux/deployment-receipt.mjs';
import { captureServiceCheckpoint, publishServiceBackup } from '../scripts/linux/service-checkpoint.mjs';
import { openRegistry } from '../app/storage/registry.mjs';
import { withStatus } from '../scripts/linux/ops-status.mjs';
import { compatibilityReports, syntheticAdditions, syntheticCore } from './helpers/release-compatibility.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
async function fixture(t) {
  const scratch = await mkdtemp(path.join(os.tmpdir(), 'vps-additions-test-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const settings = { dataDir: path.join(scratch, 'live'), scratchRoot: path.join(scratch, 'scratch'), backupDir: path.join(scratch, 'backups'),
    controlDir: path.join(scratch, 'control'), current: path.join(scratch, 'current.json'), minFreeBytes: 0, keep: 5 };
  await mkdir(settings.dataDir); await mkdir(settings.controlDir);
  await writeFile(path.join(settings.dataDir, 'state.json'), encode({ format: 'rs3-chunk-picker', state: { members: [{ id: 'synthetic-member' }] } }));
  await writeFile(settings.dataDir + '.dataset.json', encode({ datasetId: 'open-starter' }));
  const release = async (name, additions) => {
    const core = path.join(scratch, name); await syntheticCore(core, { additions });
    const config = path.join(scratch, name + '-config.json'), bytes = encode({ coreRoot: core, dataDir: settings.dataDir, datasetId: 'open-starter', runtimeOptions: {} });
    await writeFile(config, bytes);
    const pointer = name === 'old' ? settings.current : path.join(scratch, name + '-pointer.json');
    await writeFile(pointer, encode({ config: { path: config, sha256: sha(bytes) } }));
    return readRelease(pointer, settings.dataDir);
  };
  const current = await release('old', false), candidate = await release('new', true);
  const receiptFile = path.join(scratch, 'verified.json');
  await writeFile(receiptFile, encode({ pointer: candidate.pointerFile, candidateIdentity: candidate.identity,
    previousPointerSha256: sha(current.pointerBytes), additionsReviewRequired: true }));
  const backup = async () => backupStopped({ ...settings, release: await readRelease(settings.current, settings.dataDir), probe: async (_release, dataDir, output) => {
    const portable = await readFile(path.join(dataDir, 'state.json')); await writeFile(output, portable);
  } });
  return { scratch, settings, current, candidate, receiptFile, backup, pointer: candidate.pointerFile };
}

test('VPS review derives on a verified backup copy, requires its exact digest, and preserves the backup and live store', async t => {
  const f = await fixture(t), backup = await f.backup();
  const before = await inventory(backup.target), liveBefore = await inventory(f.settings.dataDir);
  // An invalid newer recovery must not mask the newest verified one.
  const invalid = path.join(f.settings.backupDir, 'recovery-20990101T000000000Z-00000000-0000-0000-0000-000000000000');
  await mkdir(invalid); await writeFile(path.join(invalid, 'manifest.json'), '{}');
  assert.equal((await newestVerifiedBackup(f.settings.backupDir)).backup, backup.target);
  const result = await deriveVpsAdditions(f);
  assert.deepEqual(result.savedIdentityAdditions, syntheticAdditions);
  assert.equal(result.digest, digestValue(syntheticAdditions)); assert.equal(result.accepted, false);
  assert.equal((await json(f.receiptFile)).savedIdentityAdditions, undefined);
  await assert.rejects(deriveVpsAdditions({ ...f, acceptDigest: '0'.repeat(64) }), error => error.reviewCategory === 'digest' && /digest differs/.test(error.message));
  assert.equal((await json(f.receiptFile)).savedIdentityAdditionsReviewed, undefined);
  const accepted = await deriveVpsAdditions({ ...f, acceptDigest: result.digest });
  assert.equal(accepted.accepted, true);
  const receipt = await json(f.receiptFile);
  assert.equal(receipt.savedIdentityAdditionsReviewed, true);
  assert.deepEqual(receipt.savedIdentityAdditions, syntheticAdditions);
  assert.equal(receipt.savedIdentityAdditionsDigest, result.digest);
  assert.deepEqual(await inventory(backup.target), before);
  assert.deepEqual(await inventory(f.settings.dataDir), liveBefore);
  assert.deepEqual(await readdir(f.settings.scratchRoot), []);
});

test('VPS review refuses absent verified backups and changed staged inputs', async t => {
  const f = await fixture(t); await mkdir(f.settings.backupDir);
  await assert.rejects(deriveVpsAdditions(f), error => error.reviewCategory === 'newest backup' && /No verified/.test(error.message));
  await f.backup();
  const receipt = await json(f.receiptFile);
  await writeFile(f.receiptFile, encode({ ...receipt, candidateIdentity: 'changed' }));
  await assert.rejects(deriveVpsAdditions(f), error => error.reviewCategory === 'receipt' && /receipt changed/.test(error.message));
});

test('review names the lock and maintenance precondition without exposing evidence', async t => {
  const f = await fixture(t);
  for (const [name, category] of [['operation.lock', 'lock'], ['maintenance.json', 'maintenance']]) {
    const file = path.join(f.settings.controlDir, name); await writeFile(file, '{}');
    await assert.rejects(deriveVpsAdditions(f), error => error.reviewCategory === category);
    await rm(file);
  }
});

test('activation re-derives additions on a fresh snapshot and refuses a difference before stopping', async t => {
  const f = await fixture(t); await f.backup();
  const reviewed = await deriveVpsAdditions(f);
  await deriveVpsAdditions({ ...f, acceptDigest: reviewed.digest });
  // A newer VPS save already has the identities; the previously reviewed list
  // must no longer authorize this activation, even with the same candidate.
  const stateFile = path.join(f.settings.dataDir, 'state.json'), document = await json(stateFile);
  document.state.tasks = [{ id: 'rs3:task:existing' }, ...syntheticAdditions.map(row => ({ id: row.target }))];
  document.state.identityRegistry = Object.fromEntries(syntheticAdditions.map(row => [row.key, row.target]));
  document.state.history = [{ type: 'command', value: 'synthetic' }, { type: 'catalogue-refresh' }];
  await writeFile(stateFile, encode(document));
  let stops = 0, checks = 0;
  const receipt = await json(f.receiptFile), before = await inventory(f.settings.dataDir);
  const capture = async () => ({ dataDir: f.settings.dataDir, cleanup: async () => {} });
  await assert.rejects(deployPrechecked({ ...f, savedIdentityAdditions: receipt.savedIdentityAdditions, capture,
    controller: { stop: async () => { stops++; } },
    check: async options => { checks++; return checkStoppedCompatibility(options); } }), /reviewed list/);
  assert.equal(stops, 0); assert.equal(checks, 1);
  assert.deepEqual(await inventory(f.settings.dataDir), before);
  assert.deepEqual(await readFile(f.settings.current), f.current.pointerBytes);
  // Re-reviewing the newest backup now derives the empty list, independently
  // of any PC quick-build receipt.
  await f.backup();
  assert.deepEqual((await deriveVpsAdditions(f)).savedIdentityAdditions, []);
});

test('remote derive requires explicit acceptance and never invokes deploy', async () => {
  const values = { host: 'synthetic-alias', upload: '/var/tmp/upload', target: '/opt/picker/releases/new',
    'operator-config': '/etc/picker/operator.json', 'tools-root': '/opt/picker/tools', node: '/opt/node/bin/node' };
  const calls = [], execute = (file, args) => calls.push({ file, args });
  await releaseVps('derive', values, execute);
  assert.equal(calls.length, 1); assert.match(calls[0].args.at(-1), /review.mjs/);
  assert(!calls[0].args.at(-1).includes('operator.mjs'));
  await releaseVps('derive', { ...values, 'accept-additions': 'a'.repeat(64) }, execute);
  assert(calls[1].args.at(-1).endsWith("'" + 'a'.repeat(64) + "'"));
  await assert.rejects(releaseVps('derive', { ...values, 'accept-additions': 'unsafe' }, execute), /reviewed additions digest/);
  await assert.rejects(releaseVps('derive', { ...values, 'go-live': true }, execute), /cannot activate/);
});

test('remote rollback requires explicit --go-live, omits upload, and forwards optional target', async () => {
  const values = { host: 'synthetic-alias', 'operator-config': '/etc/picker/operator.json', 'tools-root': '/opt/picker/tools', node: '/opt/node/bin/node' };
  const calls = [], execute = (file, args) => calls.push({ file, args });
  await assert.rejects(releaseVps('rollback', values, execute), /explicit/);
  await releaseVps('rollback', { ...values, 'go-live': true }, execute);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'ssh');
  assert.match(calls[0].args.at(-1), /operator\.mjs' 'rollback'$/);
  await releaseVps('rollback', { ...values, 'go-live': true, target: '/opt/picker/releases/rel-prev' }, execute);
  assert.match(calls[1].args.at(-1), /operator\.mjs' 'rollback' '\/opt\/picker\/releases\/rel-prev\/pointer\.json'$/);
  await releaseVps('rollback', { ...values, 'go-live': true, target: '/opt/picker/releases/rel-prev/pointer.json' }, execute);
  assert.match(calls[2].args.at(-1), /operator\.mjs' 'rollback' '\/opt\/picker\/releases\/rel-prev\/pointer\.json'$/);
  await assert.rejects(releaseVps('rollback', { ...values, 'go-live': true, target: '/opt/picker/../unsafe' }, execute), /safe absolute/);
  await assert.rejects(releaseVps('prepare-rollback', { ...values, 'go-live': true }, execute), /cannot activate/);
  await releaseVps('prepare-rollback', values, execute);
  assert.match(calls[3].args.at(-1), /operator\.mjs' 'prepare-rollback'$/);
});

test('PC Quick-Release still derives and checks its additions through its existing probe chain', async t => {
  const f = await fixture(t), { before, after } = compatibilityReports();
  const steps = ['old', 'new', 'rollback', 'forward'].map(name => ({ name, config: {}, binding: Buffer.from('{}') }));
  let index = 0;
  const options = { probe: async () => structuredClone(index++ ? after : before), declaredAdditions: syntheticAdditions };
  const proof = await probeChain(root, f.settings.dataDir, steps, () => {}, options);
  assert.deepEqual(proof.savedIdentityAdditions, syntheticAdditions);
  index = 0;
  await assert.rejects(probeChain(root, f.settings.dataDir, steps, () => {}, { ...options, declaredAdditions: [] }), /reviewed list/);
});

test('operator refuses unreviewed or tampered VPS receipts before service control', async t => {
  const f = await fixture(t), operatorFile = path.join(f.scratch, 'operator.json');
  await writeFile(operatorFile, encode({ ...f.settings, service: 'chunk-picker.service' }));
  const previous = process.env.RS3_OPERATOR_CONFIG;
  process.env.RS3_OPERATOR_CONFIG = operatorFile;
  t.after(() => { if (previous === undefined) delete process.env.RS3_OPERATOR_CONFIG; else process.env.RS3_OPERATOR_CONFIG = previous; });
  const receipt = await json(f.receiptFile);
  for (const [changed, error] of [
    [receipt, { code: 'OPERATOR_ADDITIONS_REVIEW' }],
    [{ ...receipt, additionsReviewRequired: undefined, savedIdentityAdditions: syntheticAdditions }, { code: 'OPERATOR_ADDITIONS_REVIEW' }],
    [{ ...receipt, savedIdentityAdditionsReviewed: true, savedIdentityAdditions: [],
      savedIdentityAdditionsDigest: digestValue(syntheticAdditions) }, { code: 'OPERATOR_ADDITIONS_REVIEW' }],
    [{ ...receipt, candidateIdentity: 'private-tampered-identity' }, /receipt changed/],
    [{ ...receipt, previousPointerSha256: 'private-tampered-pointer' }, /receipt changed/],
    [{ ...receipt, pointer: path.join(f.scratch, 'private-tampered-path') }, /receipt changed/],
    ['{private-invalid-json', SyntaxError],
  ]) {
    await writeFile(f.receiptFile, typeof changed === 'string' ? changed : encode(changed));
    const allowed = new Set(['control/operator-status.json', 'control/operation.lock.recovery']);
    const snapshot = async () => (await inventory(f.scratch)).filter(row => !allowed.has(row.path));
    const before = await snapshot(), started = Date.now();
    await assert.rejects(runOperator('deploy', f.pointer, f.receiptFile), error);
    const status = await json(path.join(f.settings.controlDir, 'operator-status.json'));
    assert(Date.parse(status.startedAt) >= started && Date.parse(status.at) >= Date.parse(status.startedAt) && Date.parse(status.at) <= Date.now());
    // Refusals are visible to the monitor using a fixed category only. Paths,
    // receipt bytes and exception text never cross the status boundary.
    assert.deepEqual(status, { format: 'picker-ops-status-v1', result: 'failed', at: status.at, startedAt: status.startedAt,
      lastSuccessAt: null, snapshotAt: null, faults: ['operation-failed'] });
    assert.deepEqual(await snapshot(), before, 'refusal must preserve every other file, including the live store and pointer');
    assert.deepEqual((await readdir(f.settings.controlDir)).filter(name => name !== 'operation.lock.recovery'), ['operator-status.json']);
  }
});

test('multi-picker receipt refusals write only sanitized status and never query or control the service', async t => {
  const f = await fixture(t), settings = { ...f.settings, multiPicker: Object.fromEntries(
    ['registryDir', 'pickerRoot', 'tombstoneDir'].map(key => [key, path.join(f.scratch, key)])) };
  for (const selected of [f.current, f.candidate]) {
    const bytes = encode({ ...selected.config, multiPicker: settings.multiPicker });
    await writeFile(selected.pointer.config.path, bytes);
    await writeFile(selected.pointerFile, encode({ config: { path: selected.pointer.config.path, sha256: sha(bytes) } }));
  }
  const release = await readRelease(settings.current, settings.dataDir), candidate = await readRelease(f.pointer, settings.dataDir);
  const receipt = { pointer: f.pointer, candidateIdentity: candidate.identity, previousPointerSha256: sha(release.pointerBytes) };
  let serviceCalls = 0;
  const forbidden = async () => { serviceCalls++; assert.fail('Receipt refusal reached service control'); };
  for (const changed of [receipt, { ...receipt, candidateIdentity: 'private-tampered-identity' },
    { ...receipt, savedIdentityAdditionsReviewed: true, savedIdentityAdditions: [], savedIdentityAdditionsDigest: 'private-tampered-digest' },
    { ...receipt, pointer: 'private-tampered-path' }, '{private-invalid-json']) {
    await writeFile(f.receiptFile, typeof changed === 'string' ? changed : encode(changed));
    const snapshot = async () => (await inventory(f.scratch)).filter(row => row.path !== 'control/operator-status.json');
    const before = await snapshot();
    await assert.rejects(withStatus(settings.controlDir, 'operator', () => runServiceOperator({ settings, release, command: 'deploy',
      argument: f.pointer, evidence: f.receiptFile, controller: { state: forbidden, start: forbidden, stop: forbidden },
      request: forbidden, deployStopped: forbidden, serviceIdentity: forbidden })));
    assert.equal(serviceCalls, 0);
    assert.deepEqual(await snapshot(), before);
    const status = await json(path.join(settings.controlDir, 'operator-status.json'));
    assert.deepEqual(status, { format: 'picker-ops-status-v1', result: 'failed', at: status.at, startedAt: status.startedAt,
      lastSuccessAt: null, snapshotAt: null, faults: ['operation-failed'] });
  }
});

test('VPS derivation uses the candidate pack binding only on disposable forward copies', async t => {
  const f = await fixture(t);
  const descriptor = digest => ({ datasetId: 'open-starter', datasetContractVersion: 1, digest });
  const old = descriptor('a'.repeat(64)), next = descriptor('b'.repeat(64));
  for (const [name, selected, desc] of [['old', f.current, old], ['new', f.candidate, next]]) {
    const pins = {};
    for (const [key, value] of Object.entries({ data: { requires: { datasetId: desc.datasetId, datasetContractVersion: 1 }, datasetDigest: desc.digest, ruleContractHash: 'synthetic' },
      profile: { datasetId: desc.datasetId, datasetDigest: desc.digest, ruleContractHash: 'synthetic' }, selection: {} })) {
      const file = path.join(f.scratch, name + '-' + key + '.json'), bytes = encode(value);
      await writeFile(file, bytes); pins[key] = { path: file, sha256: sha(bytes) };
    }
    const bytes = encode({ ...selected.config, packs: { data: pins.data }, profile: pins.profile, selection: pins.selection });
    await writeFile(selected.pointer.config.path, bytes);
    await writeFile(selected.pointerFile, encode({ config: { path: selected.pointer.config.path, sha256: sha(bytes) } }));
  }
  f.current = await readRelease(f.settings.current, f.settings.dataDir);
  f.candidate = await readRelease(f.pointer, f.settings.dataDir);
  const binding = value => ({ schemaVersion: 1, ...value, requiresPack: true });
  await writeFile(f.settings.dataDir + '.dataset.json', encode(binding(old)));
  await writeFile(f.receiptFile, encode({ pointer: f.pointer, candidateIdentity: f.candidate.identity,
    previousPointerSha256: sha(f.current.pointerBytes), additionsReviewRequired: true }));
  // The portable export is synthetic; the real four-probe driver and child
  // protocol still run, with the candidate's explicitly pinned pack binding.
  await f.backup();
  const result = await deriveVpsAdditions({ ...f, check: async options => {
    assert.notEqual(options.dataDir, f.settings.dataDir);
    assert.deepEqual(await json(options.dataDir + '.dataset.json'), binding(old));
    assert.deepEqual(JSON.parse(options.candidateBinding), binding(next));
    return checkStoppedCompatibility(options);
  } });
  assert.deepEqual(result.savedIdentityAdditions, syntheticAdditions);
  assert.deepEqual(await json(f.settings.dataDir + '.dataset.json'), binding(old));
});

test('multi-picker review binds different additions to each initialized store in the newest verified backup', async t => {
  const f = await fixture(t);
  const settings = {
    ...f.settings,
    multiPicker: {
      admission: 'invite-only',
      ...Object.fromEntries(['registryDir', 'pickerRoot', 'tombstoneDir'].map(key => [key, path.join(f.scratch, key)])),
    },
  };
  await writeFile(path.join(settings.dataDir, 'state.json'), encode({ format: 'rs3-chunk-picker', state: { members: [{ id: 'one' }, { id: 'two' }] } }));
  const registry = await openRegistry({ ...settings.multiPicker, legacyDir: settings.dataDir });
  try {
    const legacy = await registry.registerLegacy({ memberIds: ['one', 'two'], accounts: [], droppedMemberships: 0 });
    const link = await registry.issueBetaLink();
    const { picker } = await registry.firstLogin('discord', 'synthetic-new', { betaSecret: link.secret });
    const dir = registry.pickerDirectory(picker.id);
    // This store has already seen the candidate before a rollback.
    await writeFile(path.join(dir, 'state.json'), encode({ format: 'rs3-chunk-picker', state: {
      members: picker.memberIds.map(id => ({ id })),
      tasks: ['rs3:task:existing', ...syntheticAdditions.map(row => row.target)].map(id => ({ id })),
      identityRegistry: Object.fromEntries(syntheticAdditions.map(row => [row.key, row.target])),
    } }));
    await writeFile(dir + '.dataset.json', encode({ datasetId: 'open-starter' }));
    for (const selected of [f.current, f.candidate]) {
      const bytes = encode({ ...selected.config, multiPicker: settings.multiPicker });
      await writeFile(selected.pointer.config.path, bytes);
      await writeFile(selected.pointerFile, encode({ config: { path: selected.pointer.config.path, sha256: sha(bytes) } }));
    }
    const current = await readRelease(settings.current, settings.dataDir);
    const candidate = await readRelease(f.pointer, settings.dataDir);
    await writeFile(f.receiptFile, encode({ pointer: candidate.pointerFile, candidateIdentity: candidate.identity,
      previousPointerSha256: sha(current.pointerBytes), additionsReviewRequired: true }));

    // A legacy single-store backup and an invalid service entry must not satisfy multi-picker review.
    await mkdir(settings.backupDir, { recursive: true });
    await mkdir(path.join(settings.backupDir, 'service-00000000-0000-4000-8000-000000000000'));
    await writeFile(path.join(settings.backupDir, 'service-00000000-0000-4000-8000-000000000000', 'manifest.json'), '{}');
    await assert.rejects(deriveVpsAdditions({ settings, pointer: candidate.pointerFile, receiptFile: f.receiptFile }),
      error => error.reviewCategory === 'newest backup' && /No verified/.test(error.message));

    const firstId = '00000000-0000-4000-8000-000000000001';
    await captureServiceCheckpoint({ settings, registry, id: firstId, inputs: {}, now: () => Date.parse('2026-11-28T08:00:00Z') });
    const first = await publishServiceBackup({ source: settings.dataDir + '.snapshots/' + firstId, settings, release: current, assertRelease: async () => {} });

    const secondId = '00000000-0000-4000-8000-000000000002';
    await captureServiceCheckpoint({ settings, registry, id: secondId, inputs: {}, now: () => Date.parse('2026-11-29T08:00:00Z') });
    const second = await publishServiceBackup({ source: settings.dataDir + '.snapshots/' + secondId, settings, release: current, assertRelease: async () => {} });
    assert.notEqual(first.target, second.target);
    assert.equal((await newestVerifiedBackup(settings.backupDir, { multiPicker: true })).backup, second.target);

    const derived = await deriveVpsAdditions({ settings, pointer: candidate.pointerFile, receiptFile: f.receiptFile });
    const expected = new Map([[legacy.id, syntheticAdditions], [picker.id, []]]);
    assert.deepEqual(new Map(derived.pickerAdditions.map(row => [row.pickerId, row.additions])), expected);
    const accepted = await deriveVpsAdditions({ settings, pointer: candidate.pointerFile, receiptFile: f.receiptFile, acceptDigest: derived.digest });
    assert.equal(accepted.accepted, true);
    const readReview = () => reviewedDeploymentAdditions(f.receiptFile, candidate.pointerFile, current, candidate);
    const review = await readReview();
    assert.deepEqual(review, expected);
    assert.equal(hasAdditions(review), true);
    assert.equal(hasAdditions(new Map([[picker.id, []]])), false);
    assert.deepEqual(additionsForPicker(review, legacy.id), syntheticAdditions);
    assert.deepEqual(additionsForPicker(review, picker.id), []);
    assert.throws(() => additionsForPicker(review, 'unreviewed'), { code: 'OPERATOR_ADDITIONS_REVIEW' });
    const seen = { online: new Map(), stopped: new Map() };
    let active = true;
    await runServiceOperator({
      settings, command: 'deploy', release: current, argument: candidate.pointerFile, evidence: f.receiptFile,
      controller: { state: async () => ({ active, stopped: !active }) },
      capture: async () => ({ serviceDir: second.target, cleanup: async () => {} }),
      check: async ({ phase, dataDir, savedIdentityAdditions }) => {
        const id = dataDir === settings.dataDir ? legacy.id : path.basename(dataDir);
        seen[phase === 'online' ? 'online' : 'stopped'].set(id, savedIdentityAdditions);
      },
      deployStopped: async options => {
        assert.deepEqual(seen.online, expected);
        await registry.close();
        active = false;
        // Both files changed after the online check. Each must be checked again.
        for (const root of [settings.dataDir, dir]) {
          const file = path.join(root, 'state.json');
          await writeFile(file, (await readFile(file, 'utf8')) + '\n');
        }
        await options.check(options);
        return { activated: true };
      },
    });
    assert.deepEqual(seen.stopped, expected);
    const receipt = await json(f.receiptFile);
    const [firstRow, secondRow] = receipt.pickerAdditions;
    [firstRow.additions, secondRow.additions] = [secondRow.additions, firstRow.additions];
    await writeFile(f.receiptFile, encode(receipt));
    await assert.rejects(readReview(), { code: 'OPERATOR_ADDITIONS_REVIEW' });
    secondRow.pickerId = firstRow.pickerId;
    receipt.savedIdentityAdditionsDigest = digestValue({ pickerAdditions: receipt.pickerAdditions });
    await writeFile(f.receiptFile, encode(receipt));
    await assert.rejects(readReview(), { code: 'OPERATOR_ADDITIONS_REVIEW' });

    // Mismatched multiPicker admission between operator and release must refuse before reading backups.
    const mismatched = { ...settings, multiPicker: { ...settings.multiPicker, admission: 'open' } };
    await assert.rejects(deriveVpsAdditions({ settings: mismatched, pointer: candidate.pointerFile, receiptFile: f.receiptFile }),
      error => error.reviewCategory === 'receipt' && /admission/.test(error.message));
  } finally { await registry.close(); }
});
