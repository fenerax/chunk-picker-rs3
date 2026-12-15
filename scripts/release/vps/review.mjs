import { isMain } from './entrypoint.mjs';
// Run on the VPS with the installed operator tools, never against the live store.
import path from 'node:path';
import { copyFile, mkdtemp, readFile, readdir, rm } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { assertReleased, atomic, copyTree, directory, encode, exclusive, exists, headroom, json, noLinks, outside, sha } from '../../linux/files.mjs';
import { assertOperatorService, readRelease } from '../../linux/runtime.mjs';
import { checkStoppedCompatibility, verifyBackup } from '../../linux/recovery.mjs';
import { bindingBytes, configDescriptor } from '../../private-companion/release-pack-check.mjs';
import { digestValue } from '../../private-companion/release-identity.mjs';
import { phaseReceipt, inPhase } from '../../linux/phases.mjs';
import { releaseEvidenceDataset } from '../../linux/dataset-evidence.mjs';
import { verifyDatasetBinding } from '../../../app/dataset-binding.mjs';

export async function checkBackupBinding(dataDir, picker, descriptor, current, candidate) {
  const binding = await json(dataDir + '.dataset.json');
  if (['datasetId', 'datasetContractVersion', 'digest'].every(key => binding[key] === descriptor[key])) return;
  // An owned picker can retain its original stamp through evidence-only releases.
  // Verify the untouched copy against both pinned packs before any probe runs.
  if (picker?.kind === 'default' && binding.requiresPack === true && binding.datasetEvidence
    && binding.datasetId === descriptor.datasetId && binding.datasetContractVersion === descriptor.datasetContractVersion) {
    for (const release of [current, candidate]) {
      const dataset = await releaseEvidenceDataset(release);
      if (!dataset) throw new Error('Missing release evidence for backup binding.');
      const checked = await verifyDatasetBinding(dataDir, { ...dataset, packed: true }, { evidenceOnly: true });
      if (!checked.bound || checked.digest !== binding.digest) throw new Error('Backup binding changed during review.');
    }
    return;
  }
  throw new Error('Backup binding differs from selected release.');
}

export async function newestVerifiedBackup(backupDir, { multiPicker = false } = {}) {
  await noLinks(backupDir);
  if (!multiPicker) {
    // Match the publisher's names and ordering, ignoring pending/unrelated files.
    const names = (await readdir(backupDir)).filter(name => /^recovery-\d{8}T\d{9}Z-[a-f0-9-]{36}$/.test(name)).sort().reverse();
    for (const name of names) {
      const backup = path.join(backupDir, name);
      try { return { backup, manifest: await verifyBackup(backup) }; } catch {}
    }
    throw new Error('No verified recovery backup is available.');
  }
  const candidates = [];
  for (const name of await readdir(backupDir)) {
    if (!/^service-[a-f0-9-]{36}$/.test(name)) continue;
    const backup = path.join(backupDir, name);
    try {
      const manifest = await verifyBackup(backup), time = Date.parse(manifest.snapshotAt);
      if (manifest.format === 'picker-service-recovery-v2' && Number.isFinite(time)) candidates.push({ backup, manifest, time });
    } catch {}
  }
  candidates.sort((a, b) => b.time - a.time);
  if (!candidates.length) throw new Error('No verified recovery backup is available.');
  return { backup: candidates[0].backup, manifest: candidates[0].manifest };
}
export async function deriveVpsAdditions({ settings, pointer, receiptFile, acceptDigest, check = checkStoppedCompatibility }) {
  let category = 'lock', timings;
  try {
  await directory(settings.controlDir);
  return await exclusive(path.join(settings.controlDir, 'operation.lock'), async () => {
    category = 'maintenance';
    if (await exists(path.join(settings.controlDir, 'maintenance.json'))) throw new Error('Maintenance evidence remains.');
    if (await exists(path.join(settings.controlDir, 'tools-transaction.json'))) throw new Error('Tools transaction remains.');
    category = 'receipt';
    timings = await phaseReceipt(settings.controlDir, 'derive');
    const current = await readRelease(settings.current, settings.dataDir);
    const candidate = await readRelease(pointer, settings.dataDir);
    assertOperatorService(settings, current);
    assertOperatorService(settings, candidate);
    await noLinks(receiptFile);
    const receiptBytes = await readFile(receiptFile), receipt = JSON.parse(receiptBytes);
    if (receipt.additionsReviewRequired !== true || receipt.previousPointerSha256 !== sha(current.pointerBytes)
      || receipt.candidateIdentity !== candidate.identity || path.resolve(receipt.pointer) !== path.resolve(pointer)) throw new Error('Staged deployment receipt changed.');
    category = 'newest backup';
    const multiPicker = Boolean(settings.multiPicker);
    const { backup, manifest } = await inPhase(timings, 'newest-backup:hash', () => newestVerifiedBackup(settings.backupDir, { multiPicker }));
    outside(backup, settings.scratchRoot); outside(settings.dataDir, settings.scratchRoot);
    await directory(settings.scratchRoot);
    await headroom(settings.scratchRoot, manifest.files.reduce((sum, row) => sum + (row.bytes ?? 0), 0) * 8, settings.minFreeBytes);
    const scratch = await mkdtemp(path.join(settings.scratchRoot, 'vps-additions-'));
    try {
      const stores = multiPicker ? manifest.pickers.filter(p => !p.absent && p.initialized)
        .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0) : [null];
      if (multiPicker && !stores.some(p => p.kind === 'legacy-shared')) throw new Error('No initialized legacy store in service backup.');
      const old = candidate.config.packs?.data && await configDescriptor(current.pointer.config.path);
      const next = old && await configDescriptor(candidate.pointer.config.path);
      const candidateBinding = old && encode(old.descriptor) !== encode(next.descriptor) ? bindingBytes(next.descriptor) : undefined;
      const pickerAdditions = [];
      for (const [index, picker] of stores.entries()) {
        const dataDir = path.join(scratch, 'store-' + index);
        const sourceStore = picker ? path.join(backup, 'pickers', picker.id) : path.join(backup, 'store');
        await inPhase(timings, 'backup:copy', () => copyTree(sourceStore, dataDir));
        await copyFile(sourceStore + '.dataset.json', dataDir + '.dataset.json', 1);
        if (old) await checkBackupBinding(dataDir, picker, old.descriptor, current, candidate);
        const proof = await check({ dataDir, scratchRoot: path.join(scratch, 'probes'), current, candidate, candidateBinding,
          minFreeBytes: settings.minFreeBytes, assertStopped: () => assertReleased(dataDir), timings, phase: 'derive' });
        pickerAdditions.push({ pickerId: picker?.id, additions: proof.savedIdentityAdditions });
      }
      const review = multiPicker ? { pickerAdditions } : { savedIdentityAdditions: pickerAdditions[0].additions };
      const digest = digestValue(multiPicker ? review : review.savedIdentityAdditions);
      // Probes only open scratch; neither the backup nor its manifest may change.
      if (encode(manifest) !== encode(await verifyBackup(backup))) throw new Error('Recovery backup changed.');
      category = 'receipt';
      if (sha(await readFile(settings.current)) !== receipt.previousPointerSha256
        || sha(await readFile(receiptFile)) !== sha(receiptBytes)) throw new Error('Review inputs changed.');
      if (acceptDigest !== undefined) {
        category = 'digest';
        if (!/^[a-f0-9]{64}$/.test(acceptDigest) || acceptDigest !== digest) throw new Error('Reviewed additions digest differs.');
        // Replace any earlier review, including a pre-upgrade single list.
        delete receipt.savedIdentityAdditions;
        delete receipt.pickerAdditions;
        await atomic(receiptFile, encode({ ...receipt, ...review, savedIdentityAdditionsDigest: digest,
          savedIdentityAdditionsReviewed: true, additionsBackupManifestSha256: sha(encode(manifest)) }));
      }
      await timings.finish('success');
      return { ...review, digest, accepted: acceptDigest !== undefined, phaseReceipt: timings.file };
    } finally { await rm(scratch, { recursive: true, force: true }); }
  });
  } catch (error) {
    if (timings) await timings.finish('failed');
    throw Object.assign(error, { reviewCategory: category });
  }
}
export function reviewRefusal(error) {
  const category = ['lock', 'maintenance', 'receipt', 'newest backup', 'digest'].includes(error?.reviewCategory) ? error.reviewCategory : 'receipt';
  return 'VPS additions review refused: ' + category + '; inspect privately.\n';
}
if (isMain(import.meta.url)) {
  try {
    const [pointer, receiptFile, operatorFile, acceptDigest, ...extra] = process.argv.slice(2);
    if (!pointer || !receiptFile || !operatorFile || extra.length) throw new Error();
    // Reuse the operator's validated settings reader without opening the store.
    process.env.RS3_OPERATOR_CONFIG = operatorFile;
    const { operatorSettings } = await import('../../linux/runtime.mjs');
    const result = await deriveVpsAdditions({ settings: await operatorSettings(), pointer, receiptFile, acceptDigest });
    process.stdout.write(encode(result));
  } catch (error) { process.stderr.write(reviewRefusal(error)); process.exitCode = 1; }
}
