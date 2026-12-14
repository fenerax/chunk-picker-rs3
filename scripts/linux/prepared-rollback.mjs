// Only an exact match can reuse an online rehearsal. No portable saves or
// individual picker identifiers belong in the operator's control directory.
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { bindingPath } from '../../app/dataset-binding.mjs';
import { registryRecoveryDocument } from '../../app/storage/registry.mjs';
import { JOURNAL_FILE } from '../../app/storage/store-journal.mjs';
import { SNAPSHOT_EXCLUSIONS } from '../../app/storage/store-identity-policy.mjs';
import { atomic, encode, exists, inventory, json, noLinks, sha } from './files.mjs';
import { gameplayRoots, pickerPath } from './service-checkpoint.mjs';

export const preparationPath = settings => path.join(settings.controlDir, 'prepared-rollback.json');
const validityMs = 30 * 60 * 1000;
const fingerprint = identities => sha(encode([...identities].sort(([a], [b]) => a.localeCompare(b))));

// This is also checked after the supervisor releases the old writer, before
// the standby can open the stores. Never use the unlocked read on its own.
export async function currentGameplay(settings) {
  const document = registryRecoveryDocument(await json(path.join(settings.multiPicker.registryDir, 'registry.json')));
  const identities = new Map();
  let hasJournal = false;
  for (const picker of document.pickers.filter(p => p.lifecycle === 'active')) {
    const dir = pickerPath(settings, picker);
    if (await exists(path.join(dir, 'operator-quarantine.json'))) throw new Error('Quarantined picker.');
    if (!await exists(path.join(dir, 'state.json'))) continue;
    await noLinks(bindingPath(dir));
    const files = (await inventory(dir, { ignoreRoot: SNAPSHOT_EXCLUSIONS })).filter(row => gameplayRoots.has(row.path.split('/')[0]));
    if (files.some(row => row.path === JOURNAL_FILE)) hasJournal = true;
    const binding = sha(await readFile(bindingPath(dir)));
    identities.set(picker.id, encode({ files, binding }).toString('utf8'));
  }
  return { identities, digest: fingerprint(identities), hasJournal };
}

export async function recordPreparation(settings, current, candidate, toolsIdentity, checked) {
  const digest = fingerprint(checked);
  if ((await currentGameplay(settings)).digest !== digest) throw new Error('Gameplay changed during rollback preparation.');
  await atomic(preparationPath(settings), encode({ version: 1, at: Date.now(), current: current.identity,
    candidate: candidate.identity, toolsIdentity, digest }));
}

export async function matchingPreparation(settings, current, candidate, toolsIdentity) {
  try {
    const file = preparationPath(settings);
    await noLinks(file);
    const saved = await json(file), age = Date.now() - saved.at;
    if (saved.version !== 1 || saved.current !== current.identity || saved.candidate !== candidate.identity
      || saved.toolsIdentity !== toolsIdentity || !Number.isSafeInteger(saved.at) || age < 0 || age >= validityMs) return null;
    const live = await currentGameplay(settings);
    // Freeze folds the journal into state.json and can publish deferred backups.
    // Fall back while the writer is still serving, before relying on a digest
    // that cannot survive shutdown. Never omit journal bytes from the proof.
    if (live.hasJournal) return null;
    return saved.digest === live.digest ? live : null;
  } catch {
    // A missing, stale or unreadable shortcut always takes the normal path.
    return null;
  }
}
