import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { chown, readFile, rm } from 'node:fs/promises';
import { snapshotPath } from '../../app/storage/snapshot.mjs';
import { openRegistry, registryRecoveryDocument } from '../../app/storage/registry.mjs';
import { GROUP_INVITE_ADMISSION_FILE } from '../../app/storage/group-invite-admissions.mjs';
import { lockRegistry } from '../../app/storage/registry-lock.mjs';
import { assertReleased, atomic, directory, encode, exists, headroom, inventory, json, noLinks, sha } from './files.mjs';
import { assertSameRelease, assertOperatorService, readRelease } from './runtime.mjs';
import { runBetaLinkCommand } from './beta-link-operator.mjs';
import { LOGIN_COMMANDS, runLoginCommand } from './login-operator.mjs';
import { captureServiceCheckpoint, gameplayRoots, pickerPath, publishServiceBackup, validateServicePaths } from './service-checkpoint.mjs';
import { listServicePickers, releaseServiceQuarantine, restoreServiceStopped, reconcileServiceRecoveryTombstones } from './service-recovery.mjs';
import { recordStatus } from './ops-status.mjs';
import { captureOnline } from './online.mjs';
import { serviceOperation } from './service-lock.mjs';
import { checkStoppedCompatibility, storeIdentity, writeBackupStatus } from './recovery.mjs';
import { additionsForPicker, hasAdditions, reviewedDeploymentAdditions } from './deployment-receipt.mjs';
import { retainReleaseDatasetEvidence, serviceEvidenceBinding } from './dataset-evidence.mjs';
import { phaseReceipt, inPhase } from './phases.mjs';
import { callSupervisor, defaultSupervisorSocket, supportsLiveSwapCore } from './live-swap-supervisor.mjs';
import { matchingPreparation, preparationPath, recordPreparation } from './prepared-rollback.mjs';

const PREVIOUS_RELEASE_FILE = 'previous-release.json';
const PLANNED_STOP_WINDOW_MS = 15 * 60000;
const actionRequired = message => Object.assign(new Error(message), { code: 'OPERATOR_ACTION_REQUIRED' });

async function withReleaseWindow(controlDir, work) {
  const file = path.join(controlDir, 'release-window.json');
  const created = !await exists(file);
  if (created) {
    const now = Date.now();
    await atomic(file, encode({
      startedAt: new Date(now).toISOString(),
      endsAt: new Date(now + PLANNED_STOP_WINDOW_MS).toISOString(),
    }));
  }
  try { return await work(); }
  finally { if (created) await rm(file, { force: true }); }
}

async function validPointerMatch(pointerPath, expectedSha256, currentPath) {
  if (typeof pointerPath !== 'string' || !path.isAbsolute(pointerPath)) return null;
  const resolved = path.resolve(pointerPath);
  if (resolved === path.resolve(currentPath)) return null;
  if (!await exists(resolved)) return null;
  await noLinks(resolved);
  return sha(await readFile(resolved)) === expectedSha256 ? resolved : null;
}

export async function recordPreviousRelease({ settings, previous, deployed, deployedPointer }) {
  const recordPath = path.join(settings.controlDir, PREVIOUS_RELEASE_FILE);
  const previousSha = sha(previous.pointerBytes);
  let previousPointer = await validPointerMatch(
    path.join(path.dirname(previous.pointer.config.path), 'pointer.json'),
    previousSha,
    settings.current,
  );
  if (!previousPointer && await exists(recordPath)) {
    try {
      await noLinks(recordPath);
      const existing = await json(recordPath);
      if (existing?.schemaVersion === 1) {
        previousPointer = await validPointerMatch(existing.deployedPointer, previousSha, settings.current);
      }
    } catch {}
  }
  if (!previousPointer) {
    await rm(recordPath, { force: true });
    return null;
  }
  const record = {
    schemaVersion: 1,
    previousPointer,
    previousReleaseId: previous.pointer.releaseId ?? null,
    previousPointerSha256: previousSha,
    previousIdentity: previous.identity,
    deployedPointer: path.resolve(deployedPointer),
    deployedReleaseId: deployed.pointer.releaseId ?? null,
    deployedPointerSha256: sha(deployed.pointerBytes),
    deployedIdentity: deployed.identity,
    recordedAt: new Date().toISOString(),
  };
  await atomic(recordPath, encode(record));
  return record;
}

export async function resolveRollbackTarget({ settings, current, explicitPointer }) {
  if (sha(await readFile(settings.current)) !== sha(current.pointerBytes)) {
    throw actionRequired('Current pointer changed; rerun rollback.');
  }
  if (explicitPointer !== undefined) {
    if (typeof explicitPointer !== 'string' || !path.isAbsolute(explicitPointer)) {
      throw actionRequired('Rollback target must be an absolute pointer path.');
    }
    const resolved = path.resolve(explicitPointer);
    if (resolved === path.resolve(settings.current)) {
      throw actionRequired('Rollback target must not be the live current pointer.');
    }
    const candidate = await readRelease(resolved, settings.dataDir);
    if (candidate.identity === current.identity) {
      throw actionRequired('Rollback target is already the active release.');
    }
    sameService(settings, candidate);
    return { candidate, pointerPath: resolved };
  }
  const recordPath = path.join(settings.controlDir, PREVIOUS_RELEASE_FILE);
  if (!await exists(recordPath)) {
    throw actionRequired('No previous release recorded; pass an explicit release pointer path.');
  }
  await noLinks(recordPath);
  let record;
  try { record = await json(recordPath); }
  catch { throw actionRequired('Recorded previous release metadata is invalid; pass an explicit release pointer path.'); }
  if (record?.schemaVersion !== 1
    || typeof record.previousPointer !== 'string' || !path.isAbsolute(record.previousPointer)
    || path.resolve(record.previousPointer) === path.resolve(settings.current)
    || !/^[a-f0-9]{64}$/.test(record.previousPointerSha256 ?? '')
    || !/^[a-f0-9]{64}$/.test(record.deployedPointerSha256 ?? '')
    || typeof record.previousIdentity !== 'string' || !record.previousIdentity) {
    throw actionRequired('Recorded previous release metadata is invalid; pass an explicit release pointer path.');
  }
  if (sha(current.pointerBytes) !== record.deployedPointerSha256) {
    throw actionRequired('Current pointer changed since the previous release was recorded; pass an explicit release pointer path.');
  }
  const matchedPointer = await validPointerMatch(record.previousPointer, record.previousPointerSha256, settings.current);
  if (!matchedPointer) {
    throw actionRequired('Recorded previous release pointer is missing or changed; pass an explicit release pointer path.');
  }
  const candidate = await readRelease(matchedPointer, settings.dataDir);
  if (candidate.identity !== record.previousIdentity) {
    throw actionRequired('Recorded previous release identity changed; pass an explicit release pointer path.');
  }
  if (candidate.identity === current.identity) {
    throw actionRequired('Rollback target is already the active release.');
  }
  sameService(settings, candidate);
  return { candidate, pointerPath: matchedPointer };
}

// Hands restored service files back to the service user. The tombstone
// ledger is repaired explicitly: an operator that died after MP5 replaced it
// leaves it root-owned. Clean-host recovery also creates the ledger root as the
// operator, so its service-writable leaf must be handed back too. Other files
// in tombstoneDir keep their owners.
export async function repairServiceOwnership({ settings, uid, gid, change = chown, step = async label => {} }) {
  const repair = async file => { await step('ownership.change'); await change(file, uid, gid); };
  for (const root of [settings.dataDir, settings.multiPicker.registryDir, settings.multiPicker.pickerRoot]) {
    if (!await exists(root)) continue;
    for (const row of await inventory(root)) await repair(path.join(root, row.path));
    await repair(root);
  }
  if (await exists(settings.dataDir + '.dataset.json')) await repair(settings.dataDir + '.dataset.json');
  const ledger = path.join(settings.multiPicker.tombstoneDir, 'ledger.json');
  if (await exists(settings.multiPicker.tombstoneDir)) { await noLinks(settings.multiPicker.tombstoneDir); await repair(settings.multiPicker.tombstoneDir); }
  if (await exists(ledger)) { await noLinks(ledger); await repair(ledger); }
}

export async function assertServiceStopped(settings, controller) {
  if (!(await controller.state()).stopped) throw new Error('Service ownership is uncertain.');
  const releases = [];
  try {
    for (const root of [settings.multiPicker.registryDir, settings.multiPicker.tombstoneDir]) {
      await noLinks(await exists(root) ? root : path.dirname(root));
      if (!await exists(root)) continue;
      const file = path.join(root, 'registry.lock');
      if (await exists(file)) await noLinks(file);
      // The kernel guard plus MP1's PID/host proof can reclaim a dead local
      // operator. Existence alone must not strand an interrupted reconciliation.
      try { releases.push(await lockRegistry(root)); }
      catch (cause) { throw Object.assign(new Error('Registry ownership has not been released.', { cause }), { code: cause.code }); }
    }
    await assertReleased(settings.dataDir);
    const file = path.join(settings.multiPicker.registryDir, 'registry.json');
    if (await exists(file)) {
      await noLinks(file);
      for (const picker of registryRecoveryDocument(await json(file)).pickers) await assertReleased(pickerPath(settings, picker));
    }
  } finally {
    const results = await Promise.allSettled(releases.reverse().map(release => release()));
    const failed = results.find(result => result.status === 'rejected');
    if (failed) throw failed.reason;
  }
}

export async function serviceBackupWarnings(settings, { now = Date.now(), write } = {}) {
  const faults = [];
  try { await headroom(settings.backupDir, 0, settings.minFreeBytes); } catch { faults.push('disk-reserve'); write?.('Recovery disk free-space reserve is unavailable.\n'); }
  let status;
  try { status = await json(path.join(path.dirname(settings.dataDir), 'backup-status.json')); } catch {}
  if (!status?.lastSuccessAt || !Number.isFinite(Date.parse(status.lastSuccessAt)) || now - Date.parse(status.lastSuccessAt) > 172800000) { faults.push('backup-stale'); write?.('Recovery backup is missing or older than two days.\n'); }
  if (settings.controlDir) await recordStatus(settings.controlDir, 'health', { result: 'running', faults });
}
function sameService(settings, release) {
  assertOperatorService(settings, release);
  for (const key of ['registryDir', 'pickerRoot', 'tombstoneDir']) if (settings.multiPicker[key] !== release.config.multiPicker?.[key]) throw new Error('Service roots differ from the pinned release.');
}
export async function serviceBackup({ settings, release, request, stopped = false, assertStopped }) {
  let snapshot;
  if (!stopped) snapshot = await captureOnline({ settings, release, request });
  else {
    await assertStopped();
    const id = randomUUID(), source = snapshotPath(settings.dataDir, id);
    const file = path.join(settings.multiPicker.registryDir, 'registry.json'); await noLinks(file);
    const awaitedDocument = await json(file);
    // A stopped registry/ledger pair may be damaged after host failure. Let its
    // owner validate/reconcile disposable metadata before certifying a capture.
    const planned = await reconcileServiceRecoveryTombstones({ settings, checkpoint: registryRecoveryDocument(awaitedDocument) });
    await captureServiceCheckpoint({ settings, id, inputs: release.config.multiPicker.recoveryInputs ?? {
      ...release.config.packs, ...(release.config.selection ? { selection: release.config.selection } : {}),
      ...(release.config.profile ? { profile: release.config.profile } : {}), ...(release.config.addons ? { addons: release.config.addons } : {}) },
    registry: { withRecoveryCheckpoint: work => work(registryRecoveryDocument(planned.checkpoint)) } });
    snapshot = { serviceDir: source, cleanup: () => rm(source, { recursive: true, force: true }) };
  }
  try {
    if (stopped) await assertStopped();
    return await publishServiceBackup({ source: snapshot.serviceDir, settings, release, assertRelease: assertSameRelease });
  } finally { await snapshot.cleanup(); }
}
async function gameplayStoreIdentity(dataDir) {
  const full = await storeIdentity(dataDir);
  return { files: full.files.filter(row => gameplayRoots.has(row.path.split('/')[0])), binding: full.binding };
}

async function hasQuarantinedPicker(settings) {
  const registryFile = path.join(settings.multiPicker.registryDir, 'registry.json');
  if (!await exists(registryFile)) return false;
  const document = registryRecoveryDocument(await json(registryFile));
  for (const picker of document.pickers.filter(p => p.lifecycle === 'active')) {
    if (await exists(path.join(pickerPath(settings, picker), 'operator-quarantine.json'))) return true;
  }
  return false;
}

async function precheckServiceOnline({ settings, current, candidate, candidateBinding, savedIdentityAdditions, request, capture = captureOnline, check = checkStoppedCompatibility, timings }) {
  const snapshot = await inPhase(timings, 'online:copy', () => capture({ settings, release: current, request }));
  const onlineIdentities = new Map();
  try {
    const document = registryRecoveryDocument(await json(path.join(snapshot.serviceDir, 'registry.json')));
    for (const picker of document.pickers.filter(p => p.lifecycle === 'active')) {
      const snapDir = path.join(snapshot.serviceDir, 'pickers', picker.id);
      if (!await exists(path.join(snapDir, 'state.json'))) continue;
      const before = await inPhase(timings, 'online:identity-hash', () => gameplayStoreIdentity(snapDir));
      await check({
        dataDir: snapDir, scratchRoot: settings.scratchRoot, minFreeBytes: settings.minFreeBytes,
        current, candidate, candidateBinding, savedIdentityAdditions: additionsForPicker(savedIdentityAdditions, picker.id),
        assertStopped: () => assertReleased(snapDir), timings, phase: 'online',
      });
      if (encode(before) !== encode(await gameplayStoreIdentity(snapDir))) throw new Error('Checked snapshot changed.');
      onlineIdentities.set(picker.id, encode(before).toString('utf8'));
    }
    return onlineIdentities;
  } finally {
    await snapshot.cleanup();
  }
}

export async function deployServiceLiveSwap({
  settings, current, candidate, argument, candidateBinding, savedIdentityAdditions,
  controller, request, capture = captureOnline, check = checkStoppedCompatibility,
  supervisorCall = callSupervisor, socketPath = defaultSupervisorSocket(settings),
  assertStopped, timings, rollback = false,
}) {
  if (candidate.config.host !== current.config.host || candidate.config.port !== current.config.port || candidate.config.loopbackPort !== current.config.loopbackPort) {
    return { liveSwap: false };
  }
  if (!(await supportsLiveSwapCore(current)) || !(await supportsLiveSwapCore(candidate))) {
    return { liveSwap: false };
  }
  if (await hasQuarantinedPicker(settings)) return { liveSwap: false };
  const ownedTimings = !timings;
  let status;
  try { status = await supervisorCall(socketPath, 'status', {}, { timeoutMs: 5000 }); }
  catch (error) {
    if (['ENOENT', 'ECONNREFUSED', 'ENOTSOCK', 'LIVE_SWAP_CONTROL_ERROR'].includes(error?.code)) return { liveSwap: false };
    throw error;
  }
  if (!status || status.activeIdentity !== current.identity) return { liveSwap: false };

  timings ??= await phaseReceipt(settings.controlDir, 'activate');
  let handoverComplete = false, pointerSwapped = false;
  try {
    await timings.preflight();
    const proof = rollback && status.preparedRollbackVersion === 1 && !candidateBinding && !savedIdentityAdditions?.length
      ? await inPhase(timings, 'rollback:match', () => matchingPreparation(settings, current, candidate, timings.document.toolsIdentity)) : null;
    if (!proof) await precheckServiceOnline({ settings, current, candidate, candidateBinding, savedIdentityAdditions, request, capture, check, timings });
    await inPhase(timings, 'release-hash', async () => { await assertSameRelease(current); await assertSameRelease(candidate); });
    const prepared = await inPhase(timings, 'live-swap:standby', () => supervisorCall(socketPath, 'prepare-standby', {
      candidatePointer: argument, ...(proof ? { checkedCandidate: candidate.identity } : {}),
    }, { timeoutMs: 240000 }));
    await inPhase(timings, 'live-swap:handover', () => supervisorCall(socketPath, 'handover', {
      requireIdle: false, ...(proof ? { checkedGameplay: proof.digest, checkedCandidate: candidate.identity } : {}),
    }, { timeoutMs: 30000 }));
    handoverComplete = true;
    const activationFile = path.join(settings.controlDir, 'activation.json');
    await inPhase(timings, 'pointer', async () => {
      await atomic(activationFile, encode({
        phase: 'prepared',
        previousPointerBase64: current.pointerBytes.toString('base64'),
        candidatePointerSha256: sha(candidate.pointerBytes),
        mode: 'live-swap',
      }));
      if (sha(await readFile(settings.current)) !== sha(current.pointerBytes)) throw new Error('Current pointer changed before activation.');
      await atomic(settings.current, candidate.pointerBytes, 0o644);
      pointerSwapped = true;
    });
    const resumed = await inPhase(timings, 'live-swap:resume', () => supervisorCall(socketPath, 'commit-resume', {}, { timeoutMs: 15000 }));
    await rm(activationFile, { force: true });
    const document = registryRecoveryDocument(await json(path.join(settings.multiPicker.registryDir, 'registry.json')));
    for (const picker of document.pickers.filter(p => p.lifecycle === 'active')) {
      const dataDir = pickerPath(settings, picker);
      if (!await exists(path.join(dataDir, 'operator-quarantine.json')) && await exists(path.join(dataDir, 'state.json'))) {
        await retainReleaseDatasetEvidence(dataDir, current, candidate);
      }
    }
    if (ownedTimings) await timings.finish('success');
    return {
      activated: true,
      liveSwap: true,
      ...(proof ? { preparedRollback: true, reusedStandby: prepared.reusedStandby === true } : {}),
      standbyMs: prepared.standbyMs,
      totalHoldMs: resumed.totalHoldMs,
      phaseReceipt: timings.file,
    };
  } catch (error) {
    if (handoverComplete) error.oldClosed = true;
    if (!handoverComplete && error?.oldClosed !== true) {
      await supervisorCall(socketPath, 'abort-standby', {}, { timeoutMs: 10000 }).catch(() => {});
    } else {
      // Old child closed before commit completed: stop cleanly, re-prove reverse
      // compatibility if the candidate pointer was published (and may have served
      // writes), then restore the old pointer and restart only after proof passes.
      try {
        await controller.stop();
        if (assertStopped) await assertStopped();
        if (pointerSwapped) {
          const document = registryRecoveryDocument(await json(path.join(settings.multiPicker.registryDir, 'registry.json')));
          for (const picker of document.pickers.filter(p => p.lifecycle === 'active')) {
            const dataDir = pickerPath(settings, picker);
            if (await exists(path.join(dataDir, 'operator-quarantine.json'))) continue;
            if (await exists(path.join(dataDir, 'state.json'))) {
              await check({
                dataDir, scratchRoot: settings.scratchRoot, minFreeBytes: settings.minFreeBytes,
                current: candidate, candidate: current,
                assertStopped: assertStopped ?? (async () => assertReleased(dataDir)),
                timings, phase: 'rollback',
              });
            }
          }
          if (sha(await readFile(settings.current)) !== sha(candidate.pointerBytes)) throw new Error('Rollback pointer ownership changed.');
          await atomic(settings.current, current.pointerBytes, 0o644);
        }
        await rm(path.join(settings.controlDir, 'activation.json'), { force: true });
        await controller.start(timings);
      } catch {}
    }
    if (ownedTimings) await timings.finish('failed');
    throw error;
  }
}

// A release without group invitation admissions ignores their file and can admit
// new logins through invitations the file still lists as unused. Once such a
// release is active, drop the rows so a later upgrade lets those invitations
// admit existing logins only.
async function clearAdmissionsForOlderTarget(settings, candidate) {
  if (await exists(path.join(candidate.config.coreRoot, 'app', 'storage', 'group-invite-admissions.mjs'))) return 'kept';
  try {
    await rm(path.join(settings.multiPicker.registryDir, GROUP_INVITE_ADMISSION_FILE), { force: true });
    return 'cleared';
  } catch { return 'failed'; }
}

export async function runServiceOperator({ settings, command, argument, evidence, release, controller, request, healthRecovery, deployStopped, serviceIdentity, supervisorCall = callSupervisor, capture = captureOnline, check = checkStoppedCompatibility }) {
  const initializeLedger = command === 'restore-clean';
  if (initializeLedger) command = 'restore';
  validateServicePaths(settings); sameService(settings, release);
  const rollback = command === 'rollback' || command === 'prepare-rollback';
  if (rollback && evidence !== undefined) {
    throw actionRequired('Rollback does not accept a deployment receipt; pass at most one release pointer path.');
  }
  if (rollback && argument !== undefined && (typeof argument !== 'string' || !path.isAbsolute(argument))) {
    throw actionRequired('Rollback target must be an absolute pointer path.');
  }
  // Refuse every unreviewed/tampered receipt before service queries, operation
  // evidence or maintenance publication, just as the single-picker operator does.
  let candidate = command === 'deploy' ? await readRelease(argument, settings.dataDir) : null;
  let targetPointer = command === 'deploy' ? path.resolve(argument) : null;
  let savedIdentityAdditions;
  let candidateBinding;
  if (candidate) {
    sameService(settings, candidate);
    candidateBinding = await serviceEvidenceBinding(release, candidate);
    savedIdentityAdditions = await reviewedDeploymentAdditions(evidence, argument, release, candidate);
  }
  await directory(settings.controlDir);
  const pause = path.join(settings.controlDir, 'maintenance.json');
  return serviceOperation(settings, command, async () => {
    if (await exists(path.join(settings.controlDir, 'tools-transaction.json'))) throw new Error('Tools transaction requires reconciliation.');
    if (command === 'inspect' && !argument) throw new Error('Inspect requires a picker ID.');
    if (['list', 'inspect'].includes(command)) return listServicePickers(settings, command === 'inspect' ? argument : undefined);
    const stopped = () => assertServiceStopped(settings, controller);
    if (await exists(pause)) {
      const previous = await json(pause);
      if (!(command === 'restore' && previous.command === 'service-restore' && previous.backup === path.resolve(argument) || command === 'quarantine-release' && previous.command === command && previous.id === argument)) throw new Error('Reconcile maintenance evidence before continuing.');
    }
    if (['beta-link-issue', 'beta-link-list', 'beta-link-revoke'].includes(command)) {
      if ((await controller.state()).active) return runBetaLinkCommand({ command, argument, expiryDays: evidence,
        perform: body => request(release, '/api/operator/beta-links', 'POST', body) });
      await stopped();
      const origin = command === 'beta-link-issue' ? (await readFile(release.config.publicOriginFile, 'utf8')).trim() : undefined;
      const identity = await serviceIdentity();
      let registry;
      try {
        registry = await openRegistry({ ...settings.multiPicker, legacyDir: settings.dataDir });
        return await runBetaLinkCommand({ command, argument, expiryDays: evidence, origin, registry });
      } finally {
        try { await registry?.close(); }
        finally { await repairServiceOwnership({ settings, ...identity }); }
      }
    }
    if (Object.hasOwn(LOGIN_COMMANDS, command)) {
      if (!(await controller.state()).active) throw new Error('Login commands need the running service. Start it, then rerun.');
      return runLoginCommand({ command, argument, extra: evidence, perform: body => request(release, '/api/operator/logins', 'POST', body) });
    }
    if (command === 'relink-code') {
      if (!argument) throw new Error('Relink-code requires an account ID.');
      if ((await controller.state()).active) return request(release, '/api/operator/relink-code', 'POST', { accountId: argument });
      await stopped();
      const origin = (await readFile(release.config.publicOriginFile, 'utf8')).trim();
      if (new URL(origin).origin !== origin || new URL(origin).protocol !== 'https:') throw new Error('An HTTPS public origin is required.');
      const identity = await serviceIdentity();
      let registry, result;
      try {
        registry = await openRegistry({ ...settings.multiPicker, legacyDir: settings.dataDir });
        result = await registry.issueRelinkCode(argument);
      } finally {
        // Opening the registry replaces protected files even if issuance refuses.
        try { await registry?.close(); }
        finally { await repairServiceOwnership({ settings, ...identity }); }
      }
      return { claimLink: `${origin}/auth/reclaim?code=${result.code}`, expiresAt: result.expiresAt };
    }
    if (command === 'health') {
      // Same operator warnings as the single-duo path, from the same status file.
      await serviceBackupWarnings(settings);
      return healthRecovery({ settings, release, controller, request, assertStopped: stopped });
    }
    if (!rollback && !['backup', 'restore', 'quarantine-release', 'deploy'].includes(command)) throw new Error('Use health, backup, restore, deploy, prepare-rollback, rollback, list, inspect, relink-code, login-revoke-sessions, login-suspend, login-unsuspend or quarantine-release.');
    if (rollback) {
      const resolved = await resolveRollbackTarget({ settings, current: release, explicitPointer: argument });
      candidate = resolved.candidate;
      targetPointer = resolved.pointerPath;
      candidateBinding = await serviceEvidenceBinding(release, candidate);
      savedIdentityAdditions = [];
    }
    const wasActive = (await controller.state()).active;
    if (command === 'prepare-rollback') {
      await rm(preparationPath(settings), { force: true });
      if (!wasActive || candidateBinding || await hasQuarantinedPicker(settings)) {
        throw actionRequired('Rollback preparation requires an active, unquarantined service with unchanged dataset binding.');
      }
      const timings = await phaseReceipt(settings.controlDir, command);
      try {
        const checked = await precheckServiceOnline({ settings, current: release, candidate, candidateBinding,
          savedIdentityAdditions, request, capture, check, timings });
        await assertSameRelease(release);
        await assertSameRelease(candidate);
        await recordPreparation(settings, release, candidate, timings.document.toolsIdentity, checked);
        let warmed = false;
        if (settings.liveSwap && await supportsLiveSwapCore(release) && await supportsLiveSwapCore(candidate)) {
          try {
            await inPhase(timings, 'rollback:warm', () => supervisorCall(defaultSupervisorSocket(settings), 'warm-rollback', {
              current: release.identity, candidate: candidate.identity, candidatePointer: targetPointer,
            }, { timeoutMs: 240000 }));
            warmed = true;
          } catch { /* Low memory or an older supervisor still permits a normal standby boot. */ }
        }
        await timings.finish('success');
        return { prepared: true, warmed, phaseReceipt: timings.file };
      } catch (error) {
        await timings.finish('failed');
        throw error;
      }
    }
    if (['restore', 'quarantine-release'].includes(command) && wasActive) throw new Error('Recovery requires a deliberately stopped service.');
    if (command === 'backup' && argument && argument !== '--stopped') throw new Error('Use backup or backup --stopped.');
    if (command === 'backup' && argument !== '--stopped' && !wasActive) throw new Error('Online backup requires an active service.');
    await atomic(pause, encode({ command: command === 'restore' ? 'service-restore' : command, ...(command === 'restore' ? { backup: path.resolve(argument) } : command === 'quarantine-release' ? { id: argument } : {}) }));
    let result;
    if (command === 'backup') {
      const runBackup = async () => {
        if (argument === '--stopped') { await controller.stop(); await stopped(); }
        // Same service-readable status the admin UI and single-duo backups use.
        const at = new Date().toISOString();
        await atomic(path.join(path.dirname(settings.dataDir), 'backup-destination'), 'managed\n', 0o644);
        try {
          result = await serviceBackup({ settings, release, request, stopped: argument === '--stopped', assertStopped: stopped });
          await writeBackupStatus(settings.dataDir, { result: 'success', byteSize: result.byteSize, at });
        } catch (error) { await writeBackupStatus(settings.dataDir, { result: 'failed', at }); throw error; }
        finally { if (argument === '--stopped' && wasActive) { await stopped(); await controller.start(); } }
      };
      if (argument === '--stopped') await withReleaseWindow(settings.controlDir, runBackup);
      else await runBackup();
    } else if (command === 'restore') {
      await stopped();
      result = await restoreServiceStopped({ settings, backup: argument, release, assertStopped: stopped, initializeLedger });
    } else if (command === 'quarantine-release') {
      result = await releaseServiceQuarantine({ settings, id: argument, release, assertStopped: stopped });
    } else {
      const liveSwapEligible = wasActive && Boolean(settings.liveSwap) && !candidateBinding && !hasAdditions(savedIdentityAdditions);
      if (liveSwapEligible) {
        try {
          const swapped = await deployServiceLiveSwap({
            settings, current: release, candidate, argument: targetPointer, candidateBinding, savedIdentityAdditions,
            controller, request, capture, check, supervisorCall, assertStopped: stopped, rollback,
          });
          if (swapped.liveSwap) { result = swapped; }
        } catch (error) {
          if (error.code === 'PHASE_RECEIPT_UNWRITABLE' || error.oldClosed !== true) await rm(pause, { force: true });
          throw error;
        }
      }
      if (!result) {
        let onlineIdentities = null;
        let precheckedTimings;
        if (wasActive && !(await hasQuarantinedPicker(settings))) {
          precheckedTimings = await phaseReceipt(settings.controlDir, 'activate');
          try {
            await precheckedTimings.preflight();
            const proof = rollback && !candidateBinding
              ? await inPhase(precheckedTimings, 'rollback:match', () => matchingPreparation(settings, release, candidate, precheckedTimings.document.toolsIdentity)) : null;
            onlineIdentities = proof?.identities ?? await precheckServiceOnline({
              settings, current: release, candidate, candidateBinding, savedIdentityAdditions, request, capture, check, timings: precheckedTimings,
            });
          } catch (error) {
            await precheckedTimings.finish('failed');
            await rm(pause, { force: true });
            throw error;
          }
        }
        // Every store whose identity changed since online pre-check (or all stores
        // when stopped) is probed sequentially while stopped.
        const checkAll = async options => {
          await stopped();
          const document = registryRecoveryDocument(await json(path.join(settings.multiPicker.registryDir, 'registry.json')));
          for (const picker of document.pickers.filter(p => p.lifecycle === 'active')) {
            const dataDir = pickerPath(settings, picker);
            if (await exists(path.join(dataDir, 'operator-quarantine.json'))) continue;
            if (await exists(path.join(dataDir, 'state.json'))) {
              const matched = onlineIdentities?.has(picker.id)
                && onlineIdentities.get(picker.id) === encode(await gameplayStoreIdentity(dataDir)).toString('utf8');
              if (!matched) await check({ ...options, dataDir, assertStopped: stopped,
                savedIdentityAdditions: additionsForPicker(savedIdentityAdditions, picker.id) });
            }
          }
        };
        const retain = async options => {
          await checkAll(options);
          // All stores must pass before any live proof metadata is published.
          const document = registryRecoveryDocument(await json(path.join(settings.multiPicker.registryDir, 'registry.json')));
          for (const picker of document.pickers.filter(p => p.lifecycle === 'active')) {
            const dataDir = pickerPath(settings, picker);
            if (!await exists(path.join(dataDir, 'operator-quarantine.json')) && await exists(path.join(dataDir, 'state.json')))
              await retainReleaseDatasetEvidence(dataDir, options.current, options.candidate);
          }
        };
        try {
          result = await withReleaseWindow(settings.controlDir, () => deployStopped({
            settings, current: release, candidate, candidateBinding, controller, request, check: retain,
            savedIdentityAdditions, restartOnFailure: wasActive,
            ...(precheckedTimings ? { timings: precheckedTimings } : {}),
          }));
          if (precheckedTimings) await precheckedTimings.finish('success');
        } catch (error) {
          if (precheckedTimings) await precheckedTimings.finish('failed');
          // Receipt preflight happens before drain; this invocation owns the pause.
          if (error.code === 'PHASE_RECEIPT_UNWRITABLE') await rm(pause);
          throw error;
        }
      }
      try { await recordPreviousRelease({ settings, previous: release, deployed: candidate, deployedPointer: targetPointer }); } catch {}
      const admissions = await clearAdmissionsForOlderTarget(settings, candidate);
      if (admissions !== 'kept') result = { ...result, groupInviteAdmissions: admissions };
      if (command === 'rollback') {
        result = {
          rolledBack: true,
          fromReleaseId: release.pointer.releaseId ?? null,
          toReleaseId: candidate.pointer.releaseId ?? null,
          ...result,
        };
      }
    }
    if (['restore', 'quarantine-release'].includes(command)) await repairServiceOwnership({ settings, ...await serviceIdentity() });
    await rm(pause); return result;
  });
}
