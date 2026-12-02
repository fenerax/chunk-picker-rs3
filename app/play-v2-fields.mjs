// Field names for compact play-v2 twins of play-v1 projection bytes. Workers
// encode them, the scheduler and caches carry them, and HTTP selects them.
// Every set of compact twins is tagged with the static task catalogue digest
// it was encoded against, under PLAY_V2_DIGEST.
export const PLAY_V2_FIELDS = Object.freeze({ playJSON: 'playV2JSON', duoJSON: 'duoV2JSON', duoSidebarJSON: 'duoSidebarV2JSON' });
export const PLAY_V2_DIGEST = 'playV2Digest';
export const isCatalogueDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
