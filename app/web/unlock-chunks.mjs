import { MAX_UNLOCK_CHUNKS, MAX_UNLOCK_CHUNKS_TEXT, UNLOCK_CHUNKS, reviewChunkList } from '../core/unlock-chunks.mjs';

const SHOWN = 20;
const conflictText = 'Another save arrived first. Nothing was unlocked. The review below uses the latest map; check it and try again.';
const plural = (count, one, many = `${one}s`) => `${count.toLocaleString()} ${count === 1 ? one : many}`;
// A list kept in this tab across the reload a guest conflict asks for.
const DRAFT_KEY = 'rs3:unlock-chunks-draft';
const draftStore = () => { try { return globalThis.sessionStorage ?? null; } catch { return null; } };
function readDraft({ take = false } = {}) {
  const store = draftStore();
  try { const text = store?.getItem(DRAFT_KEY) ?? ''; if (take) store?.removeItem(DRAFT_KEY); return text; } catch { return ''; }
}
function keepDraft(text) {
  const store = draftStore();
  try { if (!store) return false; store.setItem(DRAFT_KEY, text); return true; } catch { return false; }
}

// Rebuilding a map played elsewhere: paste chunk numbers, review what would
// change, then save them as one unlock-chunks command (one History entry and
// one Undo). Viewers never get the form; Sandbox saves nothing.
export function createUnlockChunks(c) {
  function chunkLabel(id) {
    const name = c.plain(c.world?.chunks?.get(id)?.name ?? '');
    return name ? `${name} (${id})` : `Chunk ${id}`;
  }
  function shortList(values, label = value => value) {
    const shown = values.slice(0, SHOWN).map(label).join(', ');
    return values.length > SHOWN ? `${shown} and ${(values.length - SHOWN).toLocaleString()} more` : shown;
  }
  // A guest save changed in another tab: until this page reloads, no list can
  // be reviewed, and the kept list waits for the fresh page.
  let reloadMessage;

  /** Opens the dialog for the player whose map is shown. `text` prefills and reviews a list. */
  function open({ text } = {}) {
    if (!c.canWrite()) return;
    const memberId = c.memberId, owner = () => c.state.members.find(member => member.id === memberId);
    const name = owner()?.name ?? 'this player';
    if (c.sandbox?.active) {
      c.openDialog('Unlock chunks from a list', c.el('p', 'Exit Sandbox before unlocking chunks from a list. Nothing in Sandbox is saved.', 'section-intro'));
      return;
    }
    const intro = c.el('p', `Unlock many of ${name}’s chunks in one step, for example to rebuild a map you already play elsewhere.`, 'section-intro');
    // No maxLength: a browser would silently cut a long paste. The review refuses it instead.
    const box = c.el('textarea'); box.rows = 6; box.spellcheck = false; box.autocomplete = 'off';
    box.placeholder = 'e.g. 12341, 12342, 12597';
    // A list kept for a reload is shown again but reviewed only on request.
    // Before the reload it stays stored, so reopening the dialog does not use it up.
    const draft = text ? '' : readDraft({ take: !reloadMessage });
    if (text) box.value = String(text); else if (draft) box.value = draft;
    const help = c.el('p', 'Separate chunk numbers with spaces, commas or new lines. With Advanced on in Settings, the chunk menu shows each chunk’s number.', 'field-help');
    const review = c.el('div', undefined, 'form-stack'); review.hidden = true; review.setAttribute('role', 'status'); review.setAttribute('aria-live', 'polite');
    const status = c.el('p', '', 'status-detail'); status.setAttribute('role', 'alert'); status.hidden = true;
    const actions = c.el('div', undefined, 'form-actions');
    let generation, reviewed, busy = false;
    const reviewButton = c.button('Review chunks', () => runReview());
    const confirm = c.button('Unlock', () => apply(), 'primary-action'); confirm.hidden = true;
    const cancel = c.button('Cancel', () => c.closeDialog(generation));
    actions.append(reviewButton, confirm, cancel);

    function clearReview() {
      reviewed = undefined; confirm.hidden = true; review.replaceChildren(); review.hidden = true;
      status.textContent = ''; status.hidden = true;
    }
    function runReview(prefix) {
      clearReview();
      const member = owner();
      if (reloadMessage) { status.textContent = reloadMessage; status.hidden = false; return; }
      if (box.value.length > MAX_UNLOCK_CHUNKS_TEXT) {
        status.textContent = `That list is too long to check at once (${box.value.length.toLocaleString()} characters; at most ${MAX_UNLOCK_CHUNKS_TEXT.toLocaleString()}). Split it and unlock the rest afterwards.`;
        status.hidden = false; return;
      }
      if (!member) { status.textContent = 'This player is no longer in the picker. Close this and choose a player.'; status.hidden = false; return; }
      const f2p = c.registry?.resolve?.(c.state.rules)?.['content.f2p'] === true;
      const result = reviewChunkList(box.value, { world: c.world, member, f2p });
      const lines = [];
      if (prefix) lines.push(c.el('p', prefix, 'warning'));
      if (!result.valid.length && !result.unknown.length && !result.already.length && !result.rolling.length) {
        lines.push(c.el('p', 'Paste or type at least one chunk number.'));
      } else if (result.overCap) {
        lines.push(c.el('p', `That is ${plural(result.valid.length, 'new chunk')}. Unlock at most ${MAX_UNLOCK_CHUNKS.toLocaleString()} at once: split the list and unlock the rest afterwards.`, 'warning'));
      } else if (result.valid.length) {
        lines.push(c.el('p', `${plural(result.valid.length, 'chunk')} will be unlocked for ${name}.`, 'unlock-chunks-summary'));
        const shown = c.details(result.valid.length === 1 ? 'Show the chunk' : `Show the ${plural(result.valid.length, 'chunk')}`, c.list(result.valid.map(chunkLabel)));
        lines.push(shown);
      } else lines.push(c.el('p', `No new chunks to unlock for ${name}.`));
      if (result.unknown.length) lines.push(c.el('p', `Not recognised (${result.unknown.length.toLocaleString()}): ${shortList(result.unknown)}. Only chunk numbers on this game’s map are accepted.`, 'field-help'));
      if (result.already.length) lines.push(c.el('p', `Already unlocked (${result.already.length.toLocaleString()}): ${shortList(result.already, chunkLabel)}.`, 'field-help'));
      if (result.rolling.length) lines.push(c.el('p', `Waiting in a roll (${result.rolling.length.toLocaleString()}): ${shortList(result.rolling, chunkLabel)}. Choose or cancel the roll first to include ${result.rolling.length === 1 ? 'it' : 'them'}.`, 'field-help'));
      if (result.duplicates) lines.push(c.el('p', `${plural(result.duplicates, 'repeated number')} counted once.`, 'field-help'));
      if (result.membersOnly.length && !result.overCap) lines.push(c.el('p', `${plural(result.membersOnly.length, 'chunk is', 'chunks are')} members-only. This game is F2P, so ${result.membersOnly.length === 1 ? 'its' : 'their'} members content stays unavailable.`, 'field-help'));
      if (result.valid.length && !result.overCap) {
        lines.push(c.el('p', 'Saved as one change. Undo reverses it in one step.', 'field-help'));
        reviewed = { ids: result.valid, revision: c.state.revision, text: box.value };
        confirm.textContent = `Unlock ${plural(result.valid.length, 'chunk')}`; confirm.hidden = false;
      }
      review.replaceChildren(...lines); review.hidden = false;
      // A long review pushes the buttons below the fold on a phone.
      if (!confirm.hidden) actions.scrollIntoView?.({ block: 'nearest' });
    }

    async function apply() {
      if (busy || !reviewed || !c.dialogCurrent(generation)) return;
      if (reviewed.text !== box.value || reviewed.revision !== c.state.revision) {
        runReview(reviewed.text !== box.value ? 'The list changed. Check this review before unlocking.' : 'The map changed. Check this review before unlocking.');
        return;
      }
      const { ids, revision, text: submitted } = reviewed;
      busy = true; confirm.disabled = reviewButton.disabled = cancel.disabled = box.disabled = true;
      status.textContent = 'Saving…'; status.hidden = false;
      try {
        await c.command({ type: UNLOCK_CHUNKS, memberId, chunkIds: ids }, revision);
        c.closeDialog(generation);
        c.notice(`Unlocked ${plural(ids.length, 'chunk')} for ${name}. Undo reverses this.`);
      } catch (error) {
        // A server conflict loads the latest map, so the list is reviewed again.
        // Without that state (a guest save changed in another tab) a reload is
        // needed; the list is kept for it even if the dialog was closed meanwhile.
        const reload = error.status === 409 && !Number.isSafeInteger(error.stateRevision);
        if (reload) {
          const kept = keepDraft(submitted);
          reloadMessage = `Nothing was unlocked. ${error.message} ${kept ? 'After the reload, Unlock chunks from a list shows your list again.' : 'Copy your list before reloading.'}`;
        }
        if (!c.dialogCurrent(generation)) { c.showError(reload ? Object.assign(error, { message: reloadMessage }) : error); return; }
        if (error.status === 409 && !reload) runReview(conflictText);
        else {
          if (reload) clearReview();
          status.textContent = reload ? reloadMessage : error.message; status.hidden = false;
        }
      } finally {
        busy = false; confirm.disabled = reviewButton.disabled = cancel.disabled = box.disabled = false;
      }
    }

    box.addEventListener('input', () => { if (reviewed) clearReview(); if (reloadMessage) keepDraft(box.value); });
    const root = c.el('div', undefined, 'form-stack unlock-chunks');
    root.append(intro, c.field('Chunk numbers', box), help, review, status, actions);
    generation = c.openDialog('Unlock chunks from a list', root);
    if (text || reloadMessage) runReview();
    else {
      if (draft) { status.textContent = 'Your list from before the reload is back. Review it against this save before unlocking.'; status.hidden = false; }
      box.focus?.();
    }
    return generation;
  }
  return { open };
}
