import { memberDisplay, memberLabel, memberSelect, shortMemberName } from './screen-ui.mjs';
import { gameStorage } from './screen-save-status.mjs';
import { projectChunkState } from './command-state.mjs';
import { chunkColourLegend } from './chunk-colour-picker.mjs';
import { createTravelLinesKey } from './map-info.mjs';
import { createMapAvailability } from './map-availability.mjs';
import { createMapTaskCounts } from './map-task-counts.mjs';
import { createMapActivityLayers } from './map-activity-layers.mjs';
import { resolveDeathSettings } from '../core/death-settings.mjs';
import { CHOOSE_START } from '../core/setup-guide.mjs';
import { startChunkSearch } from './setup-guide.mjs';
import { showUnlockChanges } from './preview-additions.mjs';

// Main-screen map; shared values and callbacks live in the explicit screen context.
export function createScreenMap(c) {
  let comparison;
  function compareChoices() {
    const ids = [...c.member().pendingRoll], memberId = c.memberId, revision = c.state.revision;
    if (ids.length !== 2 || !c.canWrite() || c.sandbox.active) return;
    const body = c.el('div', undefined, 'roll-comparison');
    const generation = c.openDialog('Compare roll choices',
      c.el('p', `Changes to ${c.member().name}’s Active Tasks for each choice separately, before display filters.`, 'status-detail'), body);
    const current = () => c.dialogCurrent(generation) && c.memberId === memberId && c.canWrite() && !c.sandbox.active
      && c.compatibleTaskRevision(revision) && ids.every((id, i) => c.member().pendingRoll[i] === id);
    comparison = { current, generation };
    for (const id of ids) {
      const column = c.el('section'), name = c.plain(c.world.chunks.get(id)?.name) || id;
      const outcome = c.el('div', undefined, 'unlock-preview');
      outcome.setAttribute('aria-live', 'polite');
      column.append(c.el('h3', name), outcome);
      body.append(column);
      const load = async () => {
        if (!current()) return;
        outcome.replaceChildren(c.el('p', 'Calculating tasks…', 'status-detail'));
        try {
          const value = await c.predictUnlock(id);
          if (!current()) return;
          if (value.memberId !== memberId || !c.compatibleTaskRevision(value.stateRevision)) {
            outcome.replaceChildren(c.el('p', 'The map changed. Reopen the comparison.'));
            return;
          }
          showUnlockChanges(c, outcome, value.delta);
        } catch {
          if (current()) outcome.replaceChildren(c.el('p', 'Could not load this preview.'), c.button(`Retry ${name}`, load));
        }
      };
      void load();
    }
  }
  c.mapAvailability = createMapAvailability(c);
  c.mapTaskCounts = createMapTaskCounts(c);
  c.activityLayers = createMapActivityLayers(c);
  function mapControls() {
    const section = c.el('section', undefined, 'map-controls');
    section.append(c.el('h3', 'Map controls'), c.el('p', 'Click or tap: chunk info · Ctrl/Cmd-click: add/remove a locked surface chunk from the roll pool · Shift-click: unlock or re-lock (when Shift-click unlock is on in Settings) · Right-click or long-press: chunk menu.', 'status-detail'));
    if (!c.canWrite()) section.append(c.el('p', 'View-only link: map changes are unavailable.', 'status-detail'));
    else if (c.sandbox.active) section.append(c.el('p', 'In Sandbox, click to lock or unlock. Leave Sandbox to change the roll pool.', 'status-detail'));
    else section.append(c.el('p', 'Adding to the roll pool keeps the chunk locked. Other roll rules still apply. By default, remaining hand-added chunks are removed after you unlock a rolled chunk; change this in Chunk Rules.', 'status-detail'));
    return section;
  }
  function renderState(options) {
    if (!c.member()) return;
    if (comparison && !comparison.current()) {
      if (c.dialogCurrent(comparison.generation)) c.closeDialog(comparison.generation);
      comparison = undefined;
    }
    c.syncViewCache?.();
    c.originalSync.refresh();
    c.applyPreferences();
    const multiPicker = c.panelContext?.account?.isMultiPicker?.() === true;
    const labelFor = item => memberLabel(item, c.state.members, { multiPicker, selfMemberId: c.sessionMember, includeYou: true });
    const dropdown = c.$('member'); dropdown.replaceChildren(...c.state.members.map(item => { const node = c.el('option', labelFor(item)); node.value = item.id; return node; })); dropdown.value = c.memberId; memberSelect(dropdown, c.state.members);
    // The visible switch drives the same select, so its change handler stays the single code path.
    const soloAccount = c.state.members.length === 1 && c.panelContext?.account?.available?.() === true;
    c.$('member-switch').replaceChildren(...c.state.members.map(item => {
      const node = c.button(labelFor(item), () => {
        if (item.id === c.memberId) { if (soloAccount) c.panelContext.account.open(); return; }
        dropdown.value = item.id; dropdown.dispatchEvent(new Event('change'));
      });
      memberDisplay(node, [item]);
      if (soloAccount && !node.title) node.title = 'Open account and characters';
      node.setAttribute('aria-pressed', String(item.id === c.memberId)); return node;
    }));
    const groupToggle = c.$('group-view')?.closest?.('.group-toggle');
    if (groupToggle) groupToggle.hidden = c.state.members.length < 2;
    c.pool = c.statePools[c.memberId] ?? { eligible: [], excluded: [], accessible: [] };
    c.syncRollPresentation?.();
    c.syncPredictionIntents();
    c.renderMapState();
    c.deathChunks.refresh();
    c.poolRanking?.refresh();
    c.renderRollControls();
    c.mapDisplay?.refresh();
    c.finishLine?.refresh();
    c.partnerSupply?.refresh();
    const supplies = c.$('partner-supply-open');
    if (supplies) supplies.textContent = c.state.members.length === 1 ? 'Supplies' : c.state.members.length === 2 ? 'Ask your partner' : 'Ask your group';
    const instructions = c.$('empty-map-instructions');
    if (instructions && c.dataset?.capabilities?.independent !== true) instructions.textContent = `Import a gameplay export or a full backup. ${c.state.members.length === 1 ? 'Your map retains its owner' : c.state.members.length === 2 ? 'Your two maps retain their owners' : 'Your maps retain their owners'}, hand-added roll pool, notes and progress.`;
    c.bossGatesView?.refresh();
    if (c.duoCoordination) c.duoCoordination.render();
    else c.$('undo').disabled = !c.canWrite() || c.sandbox.active || !c.state.history.some(event => event.undo && !event.undoneRevision);
    c.gamePlugin?.render();
    for (const id of ['settings-open', 'game-plugin-open', 'bis-open', 'activity-open', 'teleports-open', 'backup-open', 'original-sync-open', 'invites-open', 'feedback-open', 'custom-task-open', 'random-start', 'choose-start']) if (c.$(id)) c.$(id).disabled = c.sandbox.active;
    for (const theme of ['dark', 'gray', 'light']) { const choice = c.$(`theme-${theme}`); if (choice) choice.disabled = c.sandbox.active; }
    const pending = c.$('pending-panel'); pending.hidden = !c.member().pendingRoll.length; pending.replaceChildren();
    if (c.member().pendingRoll.length) {
      pending.append(c.el('h2', c.canWrite() ? 'Choose your next chunk' : `${c.member().name}’s pending roll`), c.el('p', !c.canWrite() ? 'Waiting for the player to choose a chunk.' : c.member().pendingRoll.length > 1 ? 'Unlock a choice below, or let the picker choose at random.' : 'Review this chunk, then unlock it when you’re ready.', 'pending-intro'));
      for (const id of c.member().pendingRoll) {
        const row = c.el('div', undefined, 'pending-choice'), title = c.el('div', undefined, 'pending-choice-title');
        const name = c.plain(c.world.chunks.get(id)?.name) || id; title.append(c.el('strong', name)); if (c.advanced() && name !== id) title.append(c.el('small', `Chunk ${id}`));
        row.append(title, ...(c.canWrite() ? [c.button(`Unlock ${name}`, () => c.acceptRoll({ type: 'unlock-selection', memberId: c.memberId, chunkId: id }), 'primary-action')] : []), c.button(`View ${name}`, () => { c.map.centerOnChunk(id); c.showChunk(id); }, 'choice-view'));
        pending.append(row);
      }
      const actions = c.el('div', undefined, 'pending-actions');
      if (c.member().pendingRoll.length === 2 && !c.sandbox.active) actions.append(c.button('Compare tasks', compareChoices));
      actions.append(c.button('Pick for me', () => c.acceptRoll({ type: 'pick-for-me', memberId: c.memberId })));
      if (c.member().pendingRoll.length > 1) actions.append(c.button('Unlock both', () => c.acceptRoll({ type: 'unlock-both', memberId: c.memberId })));
      actions.append(c.button('Cancel roll', () => c.acceptRoll({ type: 'cancel-roll', memberId: c.memberId }), 'cancel-roll')); if (c.canWrite()) pending.append(actions);
      for (const button of pending.querySelectorAll('button')) if (button.className !== 'choice-view') button.disabled = c.rollBusy;
    }
    c.$('recent-panel').hidden = !c.preferences().recent || !!c.member().pendingRoll.length;
    c.$('recent-content').replaceChildren(c.mapTools.recentPanel());
    if (c.chunkId && !c.$('chunk-info').hidden && (c.accessSections && c.accessSectionsMember !== c.memberId || c.sandbox.active && ['unlock', 'challenges', 'clues', 'tasks'].includes(c.chunkTab ?? c.defaultChunkTab()) || !c.$('chunk-content').contains(document.activeElement)) && c.chunkSignature(c.chunkId) !== c.shownChunkSignature) c.showChunk(c.chunkId);
    c.refreshChunkNotes();
    c.refreshChunkSummary();
    // Adoption may leave the list to the load that paints the reply's own list.
    if (options?.deferTasks !== true || !c.deferredTaskRender) c.renderTasks();
    c.$('map-hint').textContent = c.defaultMapHint ? c.defaultMapHint() : (c.sandbox.active ? 'Sandbox: click chunks to lock or unlock · Right-click or Search for details' : 'Drag to pan · Scroll to zoom · Click for chunk info');
    c.areaCheck?.refreshRevision();
    c.sandbox.refreshChrome();
    c.applyDatasetControls?.();
  }

  function renderMapState() {
    const projected = projectChunkState(c.state, c.pendingChunkChanges), owner = projected.members.find(item => item.id === c.memberId);
    if (!owner) return;
    c.map.setModel({ world: c.world, state: projected, memberId: c.memberId, groupView: projected.members.length > 1 && c.$('group-view').checked, pool: c.pool, preferences: c.preferences(), sandbox: c.sandbox.markers() });
    c.questMap?.refresh();
    void c.activityLayers.refresh();
    c.mapAvailability.refresh();
    const chunkWord = value => value === 1 ? 'chunk' : 'chunks';
    const count = (value, label, kind) => { const node = c.el('span', undefined, 'map-count'); if (kind && node.dataset) node.dataset.count = kind; node.append(c.el('strong', value.toLocaleString()), ` ${label}`); return node; };
    const uniqueUnlocked = new Set(projected.members.flatMap(item => item.unlocked)).size;
    const rollCandidates = c.preferences().randomStartAlways ? c.rollCandidateCount() : 0;
    c.$('map-counts').replaceChildren(
      count(owner.unlocked.length, `${chunkWord(owner.unlocked.length)} unlocked by ${owner.name}`, 'unlocked'),
      ...(projected.members.length > 1 ? [count(uniqueUnlocked, `unique ${chunkWord(uniqueUnlocked)} unlocked by group`, 'group-unlocked')] : []),
      count(c.pool.eligible.length, `${owner.pendingRoll.length ? 'other ' : ''}${chunkWord(c.pool.eligible.length)} in ${owner.name}’s ordinary roll pool`, 'pool'),
      ...(c.preferences().randomStartAlways ? [count(rollCandidates, `roll-anywhere candidate ${chunkWord(rollCandidates)} for ${owner.name}`, 'roll-anywhere')] : []));
    c.copyLists?.map(owner, c.pool);
    c.$('empty-map').hidden = owner.unlocked.length > 0 || owner.pendingRoll.length > 0;
    c.renderLegend();
  }

  // Empty-map exact start: one choose-start command unlocks the chunk and
  // records it as the starting chunk, so one Undo reverses both.
  function chooseStartDialog() {
    const owner = c.member(), ownerId = c.memberId, revision = c.state.revision;
    if (!c.canWrite() || c.sandbox.active || !owner || owner.unlocked.length || owner.pendingRoll.length) return;
    let generation;
    const picker = startChunkSearch({ el: c.el, button: c.button, input: c.input, world: c.world, plain: c.plain, advanced: c.advanced,
      settings: c.registry.resolve(c.state.rules), member: owner,
      pick: async chunkId => {
        if (!c.dialogCurrent(generation)) return;
        await c.command({ type: CHOOSE_START, memberId: ownerId, chunkId }, revision);
        if (!c.dialogCurrent(generation)) return;
        c.closeDialog(generation);
        c.map.centerOnChunk(chunkId);
      } });
    const content = c.el('div', undefined, 'form-stack');
    content.append(c.el('p', `Search for where ${owner.name} begins. Picking a chunk unlocks it and marks it as the starting chunk. Undo can reverse this.`, 'section-intro'), picker.root);
    generation = c.openDialog(`Pick ${owner.name}’s starting chunk`, content);
    picker.search.focus?.();
  }

  function storedOverlay() { try { return gameStorage().getItem('picker.overlay'); } catch { return null; } }

  function setMembershipOverlay(on) {
    if (c.supportsFeature?.('rsCatalogues') === false) on = false;
    c.$('membership-overlay').setAttribute('aria-pressed', String(on)); c.map.setOverlay(on ? 'membership' : null);
    try { if (on) gameStorage().setItem('picker.overlay', 'membership'); else gameStorage().removeItem('picker.overlay'); } catch {}
    if (c.state && c.member()) c.renderLegend();
  }

  function renderLegend() {
    const focusedLayer = /^map-activity-(clues|slayer)-legend$/.test(globalThis.document?.activeElement?.id ?? '') ? document.activeElement.id : null;
    const item = (label, kind, color) => { const node = c.el('span', undefined, 'legend-item'); const swatch = c.el('i', undefined, `swatch swatch-${kind}`); if (color) swatch.style.setProperty('--swatch', color); swatch.setAttribute('aria-hidden', 'true'); node.append(swatch, label); return node; };
    const visible = c.$('group-view').checked ? c.map.members : c.map.members.filter(owner => owner.id === c.memberId);
    const active = c.member(), hasOffer = !!active.pendingRoll?.length;
    const owners = c.$('group-view').checked && c.map.members.length > 1 ? c.map.members.filter(owner => owner.unlocked?.some(id => !c.map.members.every(other => other.unlocked?.includes(id)))).map(owner => item(shortMemberName(owner.name) === owner.name ? `${owner.name} only` : memberDisplay(c.el('span', `${owner.name} only`), [owner]), 'tab', owner.color)) : [];
    const disconnected = c.$('group-view').checked && Object.values(c.map.connections?.byChunk ?? {}).some(connection => connection.connected === false);
    c.$('map-legend').replaceChildren(
      ...(visible.some(owner => owner.unlocked?.length) ? [item('Unlocked', 'border', c.preferences().unlockedBorderColor || '#FF0000')] : []), ...owners,
      ...(disconnected ? [item(c.state.members.length === 2 ? 'Disconnected partner' : 'Disconnected group chunks', 'disconnected')] : []),
      ...(c.pool?.eligible?.length ? [item(hasOffer ? 'Other roll options' : `${active.name}’s roll options (numbered)`, 'pool')] : []),
      ...visible.filter(owner => owner.selected?.length).map(owner => item(`${owner.name}’s saved hand selections`, 'selected')),
      c.el('span', hasOffer ? 'Only the pending choices can be picked for this roll.'
        : `Numbers show ${active.name}’s current roll options. Saved selections and ${c.state.members.length === 1 ? 'map overlays' : c.state.members.length === 2 ? 'partner overlays' : 'group overlays'} do not imply eligibility.`, 'status-detail'),
      ...(visible.some(owner => owner.pendingRoll?.length) ? [item('Roll choices', 'pending')] : []),
      item('Chunk info open', 'open'),
      chunkColourLegend(c, visible),
      ...(c.preferences().showTaskCounts !== false ? [item('Active task count', 'task-count')] : []),
      ...(c.supportsFeature?.('mapMetadata') !== false && c.preferences().showPlaceNames !== false ? [item('Place names', 'place-name')] : []),
      ...(c.sandbox.active ? [item('Sandbox change (hatched)', 'sandbox')] : []),
      ...(resolveDeathSettings(c.member()).showDeathChunks && c.map.deathMarkers?.size ? [item('Estimated death chunk', 'death')] : []),
      ...(c.map.pins?.enabled?.size ? [item('Map icons', 'pin')] : []),
      ...(c.map.overlay === 'membership' ? [item('Members-only land', 'members'), item('Free-to-play boundary', 'members-edge'), item('Not walkable', 'border', '#96a5b4')] : []),
      c.activityLayers.controls('legend'), c.mapAvailability.legend(), c.mapControls(),
      ...(c.map.travelLinesVisible !== false && typeof createTravelLinesKey === 'function' ? [(() => { const group = c.el('div', undefined, 'legend-travel'); group.append(c.el('span', 'Travel lines (selected chunk)', 'legend-travel-title'), createTravelLinesKey(document)); return group; })()] : []));
    if (focusedLayer) c.$(focusedLayer)?.focus?.();
  }

  Object.assign(c, { renderState, renderMapState, storedOverlay, setMembershipOverlay, renderLegend, mapControls, chooseStartDialog });
}
