// One player's "Unlock chunks from a list": a single revision-checked command,
// so one History entry, one Undo step and one recalculation cover the list.
export const UNLOCK_CHUNKS = 'unlock-chunks';
export const MAX_UNLOCK_CHUNKS = 1000;
// Generous for 1,000 six-digit numbers with separators; longer pastes are cut by the box.
export const MAX_UNLOCK_CHUNKS_TEXT = 20000;
export const unlockChunksKeys = new Set(['type', 'memberId', 'chunkIds']);

const CHUNK_NUMBER = /^[1-9]\d*$/;
function fail(message) { throw new TypeError(message); }

/** Unlocks the listed chunks for one member, with the checks a single
 * set-chunk unlock applies to each one: a base chunk ID (`checkChunk`), on the
 * known surface (`checkDestination`) and not a pending roll choice. Any
 * failure refuses the whole list. Already unlocked chunks stay where they are;
 * the saved command records only the chunks it unlocked. */
export function applyUnlockChunks(member, payload, { checkChunk, checkDestination }) {
  const ids = payload.chunkIds;
  if (!Array.isArray(ids) || !ids.length) fail('List the chunks to unlock');
  if (ids.length > MAX_UNLOCK_CHUNKS) fail(`Unlock at most ${MAX_UNLOCK_CHUNKS} chunks at once`);
  const seen = new Set(), pending = new Set(member.pendingRoll);
  for (const [index, id] of ids.entries()) {
    checkChunk(id, `chunkIds[${index}]`);
    if (seen.has(id)) fail(`Chunk ${id} is listed twice`);
    seen.add(id);
    if (pending.has(id)) fail('Resolve or cancel the pending roll before editing its choices');
    checkDestination(id);
  }
  const unlocked = new Set(member.unlocked), fresh = ids.filter(id => !unlocked.has(id));
  if (!fresh.length) fail('Those chunks are already unlocked');
  const added = new Set(fresh);
  member.selected = member.selected.filter(id => !added.has(id));
  member.blacklisted = member.blacklisted.filter(id => !added.has(id));
  member.unlocked = [...member.unlocked, ...fresh];
  payload.chunkIds = fresh;
}

/** Splits pasted text on spaces, commas, semicolons and new lines. */
export function chunkListTokens(text) {
  return String(text ?? '').split(/[\s,;]+/).filter(Boolean);
}

/** Read-only review of a pasted list against the displayed world and one
 * member. `valid` keeps paste order and would be unlocked; the other lists
 * explain what was left out. `membersOnly` names valid walkable chunks outside
 * F2P when the game is F2P: a single unlock allows them too, but their members
 * content stays unavailable. */
export function reviewChunkList(text, { world, member, f2p = false, max = MAX_UNLOCK_CHUNKS } = {}) {
  const valid = [], unknown = [], already = [], rolling = [], seen = new Set();
  const unlocked = new Set(member?.unlocked ?? []), pending = new Set(member?.pendingRoll ?? []);
  let duplicates = 0;
  for (const token of chunkListTokens(text)) {
    const id = token.replace(/^#/, '');
    if (!CHUNK_NUMBER.test(id) || !Number.isSafeInteger(Number(id)) || !world?.chunks?.has(id) || (world.surface && !world.surface.has(id))) {
      if (!unknown.includes(token)) unknown.push(token);
      continue;
    }
    if (seen.has(id)) { duplicates++; continue; }
    seen.add(id);
    if (unlocked.has(id)) already.push(id);
    else if (pending.has(id)) rolling.push(id);
    else valid.push(id);
  }
  const membersOnly = f2p ? valid.filter(id => world.walkable?.has(id) && !world.f2p?.has(id)) : [];
  return { valid, unknown, already, rolling, duplicates, membersOnly, overCap: valid.length > max, max };
}
