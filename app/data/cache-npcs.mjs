import { datasetJSON, selectedDataset } from "../dataset-runtime.mjs";
const catalogue = await datasetJSON("app/data/cache-npcs.2026-10-08.v1.json");
const review = await datasetJSON("app/data/npc-metadata-corrections.2026-10-08.v1.json");

// December cache IDs, never a species-wide replacement. Combat variants
// often share their names with quest actors and non-combat NPCs.
const levels = new Map();
for (const [before, after, ...ids] of [
  [39, 56, 753], [2, 21, 6088, 6089, 6090], [12, 42, 6091, 6092, 6093],
  [12, 35, 6094, 6095, 6096, 6097, 6098], [14, 49, 6099, 6100],
  [26, 27, 9622, 9641], [1, 7, 9624, 9626], [1, 5, 9628],
  [103, 87, 14688, 14689], [112, 95, 14696, 14697, 14698, 14699], [107, 82, 14700, 14701],
  [0, 40, 15115, 15116, 15117, 15118, 15119, 15120], [1, 9, 16721, 19506, 19507, 19508, 19509],
]) for (const id of ids) levels.set(id, { before, after });

function updateCombatLevels(records) {
  for (const [label, row] of Object.entries(records)) {
    if (!row.candidates.some(c => levels.has(c.id))) continue;
    const candidates = row.candidates.map(candidate => {
      const edit = levels.get(candidate.id);
      if (!edit) return candidate;
      if (candidate.combatLevel !== edit.before) throw new TypeError('December NPC level drift: ' + candidate.id);
      return { ...candidate, combatLevel: edit.after };
    });
    const consensusCombatLevel = candidates.every(c => c.combatLevel === candidates[0].combatLevel)
      ? candidates[0].combatLevel : null;
    records[label] = { ...row, candidates, consensusCombatLevel, levelSnapshot: '2026-12-03' };
  }
  // ID 645 lost its name and combat level. The retained actor now supplies
  // the intel report by pickpocket, not by combat.
  if (records['Jonny the beard']?.candidates[0]?.id === 645) delete records['Jonny the beard'];
}

/** Metadata only: no placement, access, drop or task rules are changed. */
export function npcMetadataPayload({ data = catalogue, corrections = review.corrections } = {}) {
  const records = { ...data.records };
  if (data === catalogue && selectedDataset.id === 'duo-legacy') updateCombatLevels(records);
  for (const correction of corrections ?? []) {
    const record = records[correction.label];
    if (!record || record.consensusCombatLevel !== correction.combatLevel
      || !Number.isSafeInteger(correction.combatLevel) || correction.combatLevel <= 0) continue;
    const actual = record.candidates.map(row => row.id).sort((a, b) => a - b);
    const expected = [...correction.cacheIds].sort((a, b) => a - b);
    if (JSON.stringify(actual) !== JSON.stringify(expected)) continue;
    records[correction.label] = { ...record, reviewedMetadata: { combatLevel: correction.combatLevel,
      members: null, cache: correction.cache, wiki: correction.wiki } };
  }
  return { ...data, records, metadataOnly: true, spawnPositions: null };
}

const payload = npcMetadataPayload();
/** Exact authored label lookup keeps every variant available to the chunk panel.
 * Member-only actions are separate; overall membership remains unknown.
 */
export function lookupNpcMetadata(label) {
  return Object.hasOwn(payload.records, label) ? payload.records[label] : null;
}
