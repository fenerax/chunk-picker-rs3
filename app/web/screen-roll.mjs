import { memberDisplay } from './screen-ui.mjs';
// Main-screen roll; shared values and callbacks live in the explicit screen context.
export function createScreenRoll(c) {
  function renderRollControls() {
    const owner = c.member(), candidates = c.rollCandidateCount();
    const blocked = !c.canWrite() || c.sandbox.active || c.rollBusy || !owner || !!owner.pendingRoll.length;
    c.$('pick').disabled = blocked || candidates < 1;
    c.$('roll-two').disabled = blocked || candidates < 2;
    const target = owner?.name ?? 'selected player';
    c.$('pick').textContent = c.preferences().randomStartAlways ? `Roll anywhere for ${target}` : `Roll for ${target}`;
    c.$('roll-two').textContent = `Roll 2 choices for ${target}`;
    const pickLabel = c.$('pick').textContent;
    memberDisplay(c.$('pick'), owner ? [owner] : []); memberDisplay(c.$('roll-two'), owner ? [owner] : []);
    // After formatting, so clearing an earlier long name cannot drop the current label.
    c.$('pick').setAttribute('aria-label', pickLabel);
    c.$('roll-two').title = `Roll two choices for ${target}, then choose which chunk to unlock`;
    c.$('roll-two').setAttribute('aria-label', `Roll two choices for ${target}`);
    c.$('pick').title = `Roll one chunk for ${target}`;
    c.$('unpick').disabled = blocked || !owner?.unlocked.length;
  }

  function rollCandidateCount() {
    if (!c.preferences().randomStartAlways) return c.statePools[c.memberId]?.eligible.length ?? 0;
    const settings = c.registry.resolve(c.state.rules), unlocked = new Set(c.member().unlocked);
    const blocked = new Set(c.member().blacklisted);
    return [...c.world.surface].filter(id => c.world.walkable.has(id) && (!settings['content.f2p'] || c.world.f2p.has(id)) && !unlocked.has(id) && !blocked.has(id)).length;
  }

  function rollBaseline() {
    if (!c.preferences().newTasks) return Promise.resolve(null);
    const memberId = c.memberId, revision = c.state.revision;
    if (c.result?.memberId === memberId && c.result.stateRevision === revision) return Promise.resolve(c.result);
    // This comparison is display-only. Start it before the command, but never
    // wait for a calculator before saving the roll or adopt its superseded rows.
    return c.fetchSavedTasks(memberId, revision, c.foregroundProjection()).then(value => value.memberId === memberId && value.stateRevision === revision ? value : null).catch(() => null);
  }

  // The roll controls unlock once the save lands, while the display-only
  // comparison may still run. Only the roll that took the busy flag may clear
  // it, so an older comparison finishing cannot unlock a newer roll's save.
  function takeRollBusy() { c.rollBusy = true; c.rollBusyOwner = (c.rollBusyOwner ?? 0) + 1; return c.rollBusyOwner; }
  function releaseRollBusy(owner) {
    if (owner !== c.rollBusyOwner || !c.rollBusy) return false;
    c.rollBusy = false; return true;
  }

  async function rollChunks(count, confirmed = false) {
    if (!c.canWrite()) return;
    const owner = c.member(), candidates = c.rollCandidateCount();
    if (c.rollBusy || !owner || owner.pendingRoll.length || candidates < count) return;
    if (c.preferences().rollWarning && !confirmed) {
      const reviewedMember = c.memberId, revision = c.state.revision;
      const unit = candidates === 1 ? 'chunk' : 'chunks';
      const generation = c.openDialog('Confirm chunk roll', c.el('p', `Roll ${count === 2 ? 'two choices' : 'one chunk'} for ${owner.name} from ${candidates} ${c.preferences().randomStartAlways ? `roll-anywhere candidate ${unit}` : `${unit} in their ordinary roll pool`}?`), c.button('Roll now', async () => {
        if (c.memberId !== reviewedMember || c.state.revision !== revision) throw new Error('The map changed. Close this window and review the roll again.');
        c.closeDialog(generation); await c.rollChunks(count, true);
      }), c.button('Cancel', () => c.closeDialog(generation))); return;
    }
    const rollingMemberId = c.memberId, generation = c.dialogGeneration;
    const rollingName = owner.name, fancy = c.preferences().cinematicRoll;
    const rollType = c.preferences().randomStartAlways ? 'random-start' : 'roll';
    const busy = takeRollBusy();
    c.renderRollControls();
    const rolling = fancy ? startRolling(rollingName, count) : null;
    try {
      const baseline = count === 1 ? rollBaseline() : Promise.resolve(null);
      const response = await c.command({ type: rollType, memberId: rollingMemberId, count });
      if (releaseRollBusy(busy)) c.renderRollControls();
      const picks = response.state.history.at(-1)?.command?.rolled ?? [];
      // The loop gives way to the saved result in the same task, so no frame shows neither.
      rolling?.stop();
      if (rollingMemberId === c.memberId && fancy && picks.length) await c.presentRoll(picks, rollingName);
      const before = await baseline;
      if (before && count === 1 && rollingMemberId === c.memberId) await c.newTaskPopup(before, generation);
    }
    catch (error) { rolling?.stop(); c.showError(error); }
    finally { rolling?.stop(); releaseRollBusy(busy); c.renderState(); }
  }

  // Shown from the click until the save answers. Its names are decoration only:
  // a failed or refused roll removes it without settling on any chunk.
  function startRolling(ownerName, count) {
    if (globalThis.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? true) return null;
    const ids = (c.pool?.eligible ?? []).map(row => typeof row === 'string' ? row : row?.id).filter(Boolean);
    const overlay = c.el('section', undefined, 'roll-presentation rolling');
    overlay.setAttribute('role', 'status');
    overlay.setAttribute('aria-busy', 'true');
    overlay.append(c.el('h2', `Rolling for ${ownerName}…`));
    const cards = c.el('div', undefined, 'roll-cards');
    cards.setAttribute('aria-hidden', 'true');
    const names = [];
    for (let index = 0; index < Math.max(1, count); index++) {
      const card = c.el('div', undefined, 'roll-card'), name = c.el('strong', '…');
      card.append(name); cards.append(card); names.push(name);
    }
    overlay.append(cards);
    c.$('map-panel').append(overlay);
    let timer, stopped = false, offset = Math.floor(Math.random() * Math.max(1, ids.length));
    const tick = () => {
      if (stopped) return;
      if (ids.length) names.forEach((name, index) => {
        const id = ids[(offset + index * 7) % ids.length];
        name.textContent = c.plain(c.world.chunks.get(id)?.name) || id;
      });
      offset = (offset + 1) % Math.max(1, ids.length);
      timer = setTimeout(tick, 90);
    };
    tick();
    return { overlay, stop() { if (stopped) return; stopped = true; clearTimeout(timer); overlay.remove(); } };
  }

  async function presentRoll(ids, ownerName) {
    const overlay = c.el('section', undefined, 'roll-presentation');
    overlay.setAttribute('role', 'status');
    overlay.setAttribute('aria-label', `${ownerName}’s roll result`);
    overlay.append(c.el('h2', ids.length > 1 ? `${ownerName}’s roll choices` : `${ownerName}’s new chunk`));
    const cards = c.el('div', undefined, 'roll-cards');
    for (const id of ids) {
      const card = c.el('div', undefined, 'roll-card');
      const name = c.plain(c.world.chunks.get(id)?.name) || id; card.append(c.el('strong', name)); if (c.advanced() && name !== id) card.append(c.el('span', id));
      cards.append(card);
    }
    overlay.append(cards);
    c.$('map-panel').append(overlay);
    const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
    const animation = reduced ? null : cards.animate([{ opacity: 0, transform: 'translateY(-18px) scale(.95)' }, { opacity: 1, transform: 'none' }], { duration: 800, easing: 'cubic-bezier(.2,.8,.2,1)', fill: 'both' });
    const skip = c.button('Show result now', () => animation?.finish());
    overlay.append(skip);
    try { if (animation) await animation.finished.catch(() => {}); }
    finally { overlay.remove(); }
    if (ids.length === 1) c.map.centerOnChunk(ids[0]);
  }

  async function newTaskPopup(before, generation = c.dialogGeneration) {
    const after = await c.ensureResult(), prior = new Set((before.presentation?.tasks ?? []).map(task => task.id));
    if (generation !== c.dialogGeneration) return;
    const byId = new Map((after.tasks ?? []).map(task => [task.id, task]));
    const added = (after.presentation?.tasks ?? []).map(task => byId.get(task.id) ?? task).filter(task => task.status === 'available' && !prior.has(task.id));
    const content = c.el('div', undefined, 'form-stack'); content.append(c.el('p', `${added.length} new tasks after this roll. See all available methods in Activity Info.`));
    for (const task of added.slice(0, 100)) content.append(c.button(task.label, () => c.showTask(task)));
    if (added.length > 100) content.append(c.el('p', 'The task sidebar contains the full list.'));
    c.openDialog('New chunk tasks', content);
  }

  function unpickDialog() {
    const ownerId = c.memberId, revision = c.state.revision;
    const generation = c.openDialog('Forfeit a chunk', c.el('p', `Re-lock a random chunk from ${c.member().name}’s map? It will be added to the roll pool for future rolls. Your progress is kept, and Undo can reverse this change.`), c.button('Forfeit one chunk', async () => { await c.command({ type: 'unpick', memberId: ownerId }, revision); c.closeDialog(generation); }), c.button('Cancel', () => c.closeDialog(generation)));
  }

  async function acceptRoll(payload) {
    if (!c.canWrite() || c.rollBusy || c.hasPendingCommand?.()) return;
    const generation = c.dialogGeneration;
    const busy = takeRollBusy(); c.renderState();
    try {
      const baseline = payload.type === 'cancel-roll' ? Promise.resolve(null) : rollBaseline();
      // A chosen chunk appears on the map at once and reverts if the save fails.
      await (payload.type === 'unlock-selection' ? c.previewChunkCommand(payload) : c.command(payload));
      if (releaseRollBusy(busy)) c.renderRollControls();
      const before = await baseline;
      if (before && payload.memberId === c.memberId) await c.newTaskPopup(before, generation);
    } finally { releaseRollBusy(busy); c.renderState(); }
  }

  Object.assign(c, { renderRollControls, rollCandidateCount, rollChunks, presentRoll, newTaskPopup, unpickDialog, acceptRoll });
}
