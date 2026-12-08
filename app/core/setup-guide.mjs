import { createSurfaceEligibility } from './cache-surface.mjs';

// First-time setup guide: when it is offered, and the saved per-player
// preference that keeps it dismissed once finished or skipped.
export const SETUP_GUIDE_PREFERENCE = 'setupGuide';
export const SETUP_START = 'setup-start';
/** Unlock one chosen chunk as an empty map's start and record it as the starting chunk. */
export const CHOOSE_START = 'choose-start';
// Start-only certificates, reviewed against exact boundary signatures and an
// independently mapped reciprocal endpoint. These do not map saved selectors,
// project resources, or make ordinary ownership an entry. See docs/qa/random-start-entry.md.
export const MISSING_POLICY_START_ENTRIES = new Map([
  ['9515', '9515-1000001'],
  ['9771', '9771-1000001'],
]);
export const setupGuideSettingDefinitions = Object.freeze([Object.freeze({
  id: SETUP_GUIDE_PREFERENCE, type: 'enum', options: Object.freeze(['open', 'finished', 'skipped']), default: 'open',
  label: 'First-time setup guide', description: 'Whether this player finished or skipped the setup guide.',
})]);

/** A save is new while nobody has an unlocked chunk or a roll waiting. */
export function isNewSave(state) {
  const members = state?.members ?? [];
  return members.length > 0 && members.every(member => !member.unlocked?.length && !member.pendingRoll?.length);
}

export function setupGuideDismissed(preferences) {
  return ['finished', 'skipped'].includes(preferences?.[SETUP_GUIDE_PREFERENCE]);
}

/** Only members of a new save see the guide by themselves; viewers never do. */
export function shouldOfferSetupGuide({ state, canWrite, sandbox = false, preferences }) {
  return canWrite === true && !sandbox && isNewSave(state) && !setupGuideDismissed(preferences);
}

/** Players who still need a start: an empty map and no roll waiting. */
export function membersNeedingStart(state) {
  return (state?.members ?? []).filter(member => !member.unlocked?.length && !member.pendingRoll?.length);
}

/** Each waiting player draws from the reviewed F2P starting-bank list. */
export function setupStartPools(data, state) {
  const banks = Array.isArray(data?.optionAF2PExtension) ? data.optionAF2PExtension : [];
  return membersNeedingStart(state).map(member => ({ memberId: member.id, banks }));
}

export function missingRandomStartCorrespondence(world, id) {
  const cache = world?.cacheWalking;
  return !!cache?.fallback && !!cache?.legacyToComponents && world.sectionTopology?.get(id)?.has('0') && !cache.fallback.has(id)
    && !cache.legacyToComponents.has(`${id}-0`);
}

export function projectStartEligibility(world) {
  const cache = world?.cacheWalking;
  if (!cache?.components) return null;
  const blocked = [...(cache.blockedRegions ?? [])];
  const noEntry = [], entries = [];
  for (const id of world.surface ?? []) {
    if (!missingRandomStartCorrespondence(world, id)) continue;
    const entry = MISSING_POLICY_START_ENTRIES.get(id);
    const component = entry ? cache.components.get(entry) : undefined;
    if (!component) { noEntry.push(id); continue; }
    const blockKeys = new Set([entry]);
    if (world.sectionTopology?.get(id)?.has('0')) blockKeys.add(`${id}-0`);
    for (const alias of (cache.blockAliases ?? cache.componentToLegacy)?.get(entry) ?? []) blockKeys.add(alias);
    if (!cache.blockAliases) {
      for (const record of cache.mapping ?? []) {
        if (record.legacy.startsWith(`${id}-`) && !record.components.length && record.candidates.includes(component.label)) blockKeys.add(record.legacy);
      }
    }
    entries.push([id, { free: component.free === true, blockKeys: [...blockKeys] }]);
  }
  return { blocked, noEntry, entries };
}

export function hydrateStartEligibility(payload) {
  if (!payload) return undefined;
  return {
    blocked: new Set(payload.blocked ?? []),
    noEntry: new Set(payload.noEntry ?? []),
    entries: new Map(payload.entries ?? []),
  };
}

export function randomStartHasEntry(world, id, member, settings = {}) {
  if (world?.cacheWalking?.components) {
    if (!missingRandomStartCorrespondence(world, id)) return true;
    const entry = MISSING_POLICY_START_ENTRIES.get(id);
    return !!entry && world.cacheWalking.components.has(entry)
      && createSurfaceEligibility(world, new Set([id]), member?.sectionOverrides, { f2p: settings?.['content.f2p'] })(entry);
  }
  if (world?.startEligibility) {
    if (world.startEligibility.noEntry.has(id)) return false;
    const entry = world.startEligibility.entries.get(id);
    if (!entry) return true;
    if (settings?.['content.f2p'] && !entry.free) return false;
    const overrides = member?.sectionOverrides ?? {};
    return !entry.blockKeys.some(key => overrides[key] === false);
  }
  return true;
}

/** Chunks a player may pick as an exact start: the same walkable surface,
 * F2P, blacklist, blocked-region and certified-entry rules as a random start. */
export function startChunkCandidates(world, member, settings = {}) {
  const unlocked = new Set(member?.unlocked ?? []), blocked = new Set(member?.blacklisted ?? []);
  return [...(world?.surface ?? [])].filter(id => /^\d+$/.test(id) && world.chunks?.has(id) && world.walkable?.has(id)
    && !world.cacheWalking?.blockedRegions?.has(id) && !world.startEligibility?.blocked?.has(id)
    && (!settings['content.f2p'] || world.f2p?.has(id)) && !unlocked.has(id) && !blocked.has(id)
    && randomStartHasEntry(world, id, member, settings));
}
