import { openSandboxRules } from './sandbox-rules.mjs';
import { openTeleportsDialog } from './teleports.mjs';
import { backupSaveLabel } from './backup-status.mjs';
import { createSearchDialog } from './screen-search.mjs';
import { createBackupUpload, createOriginalPasteUpload, downloadFullBackup, originalTransferList } from './backup-transfer.mjs';
import { createOriginalMapCodeUpload } from './original-map-code.mjs';
import { BACKUP_LIMIT_LABEL } from './backup-limits.mjs';
import { createUnlockChunks } from './unlock-chunks.mjs';

// Native textarea focus can reveal only the caret, and progressive details can
// move a control after the browser has scrolled it. Keep the whole focused box
// in the body scrollport without changing focus, selection or the outer page.
export function keepDialogFocusVisible({ document, dialog, content, view = globalThis }) {
  let pending = false;
  const schedule = () => {
    if (pending) return;
    pending = true;
    view.requestAnimationFrame(() => {
      pending = false;
      const active = document.activeElement;
      if (!dialog.open || !content.contains(active) || !content.clientHeight) return;
      const box = active.getBoundingClientRect(), body = content.getBoundingClientRect();
      const top = body.top + content.clientTop, bottom = top + content.clientHeight;
      if (box.height <= content.clientHeight && box.bottom > bottom) content.scrollTop += box.bottom - bottom;
      else if (box.top < top) content.scrollTop += box.top - top;
    });
  };
  dialog.addEventListener('focusin', schedule);
  if (view.MutationObserver) new view.MutationObserver(schedule).observe(content, { childList: true, subtree: true, characterData: true });
  if (view.ResizeObserver) {
    const observer = new view.ResizeObserver(schedule);
    observer.observe(content);
    observer.observe(document.querySelector('.dialog-header'));
  }
}

// Main-screen dialogs; shared values and callbacks live in the explicit screen context.
export function createScreenDialogs(c) {
  const search = createSearchDialog(c);
  // Screen fixtures load this module without the list dialog, like the task-list collaborators.
  if (typeof createUnlockChunks === 'function') c.unlockChunks = createUnlockChunks(c);
  let returnFocus, returnToTasks;
  function restoreDialogFocus() {
    let target = returnFocus;
    const closedMenu = target?.closest?.('details:not([open])');
    if (closedMenu) target = closedMenu.querySelector('summary');
    if (!target?.isConnected || target === document.body || target.closest?.('[hidden], dialog:not([open])') || target.checkVisibility?.() === false) {
      target = returnToTasks ? c.$('task-filter') : c.$('map-hover');
      if (target?.closest?.('[hidden]')) target = c.$(`phone-tab-${document.documentElement?.dataset.phoneTab ?? 'map'}`);
      target ??= c.$('map-hover');
    }
    target?.focus({ preventScroll: true });
    returnFocus = undefined; returnToTasks = false;
  }
  function dialogCurrent(generation) { return generation === c.dialogGeneration && c.$('tool-dialog').open; }

  function beginDialogRequest() { search.clear(); return ++c.dialogGeneration; }

  function closeDialog(generation, { focusTarget } = {}) {
    if (generation !== undefined && !c.dialogCurrent(generation)) return;
    // A result can hand focus to the surface it opens instead of its old launcher.
    if (focusTarget) { returnFocus = focusTarget; returnToTasks = false; }
    search.clear(); c.dialogGeneration++; c.$('tool-dialog').close();
  }

  function bindDialogLifecycle() {
    const dialog = c.$('tool-dialog');
    keepDialogFocusVisible({ document, dialog, content: c.$('dialog-content') });
    dialog.addEventListener('close', () => { if (!dialog.open) { search.clear(); restoreDialogFocus(); } });
    dialog.addEventListener('cancel', c.beginDialogRequest); document.querySelector('.dialog-header').addEventListener('submit', c.beginDialogRequest);
    const outside = event => { const box = dialog.getBoundingClientRect?.(); return !!box && (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom); };
    let startedOutside = false;
    dialog.addEventListener('pointerdown', event => { startedOutside = event.target === dialog && outside(event); });
    dialog.addEventListener('click', event => { if (startedOutside && event.target === dialog && outside(event)) { c.beginDialogRequest(); c.closeDialog(); } startedOutside = false; });
  }

  function openDialog(title, ...nodes) {
    const dialog = c.$('tool-dialog');
    c.usage?.dialogOpened(title, nodes, dialog.open);
    if (!dialog.open && !dialog.contains?.(document.activeElement)) { returnFocus = document.activeElement; returnToTasks = !!returnFocus?.closest?.('.task-sidebar'); }
    search.clear(); c.taskHover?.hide(); for (const hover of c.duoHovers.values()) hover.hide();
    c.dialogGeneration++; c.$('dialog-title').textContent = title; c.$('dialog-content').replaceChildren(...nodes); c.$('dialog-content').scrollTop = 0;
    const modeless = title === 'Search' && typeof dialog.show === 'function';
    if (dialog.open && !!dialog.classList?.contains('search-dialog') !== modeless) dialog.close();
    dialog.classList?.toggle('search-dialog', modeless); dialog.scrollTop = 0;
    if (!dialog.open) { if (modeless) dialog.show(); else dialog.showModal(); }
    c.refreshSaveRecovery?.();
    return c.dialogGeneration;
  }

  function engineDetails(detailResult = c.result) {
    if (!c.advanced() || !detailResult) return;
    if (detailResult.format === 'play-v1' && !c.sandbox.active) {
      const revision = c.state.revision, requestedMember = c.memberId;
      const generation = c.openDialog('Task calculation', c.el('p', 'Loading calculation details…', 'status-detail'));
      return c.ensureFullResult().then(value => { if (c.dialogCurrent(generation) && revision === c.state.revision && requestedMember === c.memberId) c.engineDetails(value); });
    }
    const timing = detailResult.cache?.timingMs ?? {};
    const timings = [['Request', detailResult.cache?.requestMs], ['Engine', timing.engineMs], ['Collections', timing.collectionMs],
      ['Equipment', timing.equipmentMs], ['Presentation', timing.presentationMs], ['Calculation total', timing.totalMs]]
      .filter(([, value]) => Number.isFinite(value) && value >= 0).map(([label, value]) => `${label}: ${Math.round(value)} ms`);
    c.openDialog('Task calculation', c.el('p', 'Possible tasks describe what your accessible chunks can support. Personal quest progress and challenge checks are recorded separately.', 'section-intro'),
      ...(timings.length ? [c.el('p', `${timings.join(' · ')}${detailResult.cache?.hit ? ' · Cached result' : ''}`, 'info-meta')] : []),
      c.lazyJSON('Calculation and coverage', { metrics: detailResult.metrics, coverage: detailResult.coverage, presentation: detailResult.presentation?.coverage }), c.lazyJSON('Training methods', detailResult.training), c.lazyJSON('Data issues', detailResult.diagnostics));
  }

  function searchDialog() { return search.open(); }

  function rulesDialog(options) { return c.sandbox.active ? openSandboxRules(c.panelContext) : c.rulesPanel.open(options); }

  function teleportsDialog() {
    const toolOp = c.perfHud?.interactions?.claimTool?.('dom:teleports-open');
    if (c.supportsFeature?.('rsCatalogues') === false) { toolOp?.finish('interrupted'); return; }
    try {
      return openTeleportsDialog(c.panelContext, { uuid: c.browserUUID, interaction: toolOp }).ready;
    } catch (error) {
      toolOp?.finish('failed');
      throw error;
    }
  }

  function historyLookups() {
    const tasks = new Map([...(c.state.tasks ?? []), ...(c.fullResult?.tasks ?? []), ...(c.result?.tasks ?? [])].map(task => [task.id, c.plain(task.label)]));
    return { memberName: id => c.state.members.find(item => item.id === id)?.name ?? id,
      chunkName: id => { const record = c.world?.chunks.get(id) ?? c.world?.areas.get(id); return record ? c.plain(record.name) || id : id; },
      taskLabel: id => tasks.get(id) ?? id, ruleLabel: id => c.registry?.get?.(id)?.label ?? id, routeLabel: id => c.travelRouteNames?.get(id) ?? id };
  }

  function download(value, name) { const blob = new Blob([JSON.stringify(value, null, 2)], { type: 'application/json' }), url = URL.createObjectURL(blob), link = c.el('a'); link.href = url; link.download = name; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000); }

  // Keep native button activation; expose the purpose and current filename on it.
  function filePicker(file, purpose) {
    const wrap = c.el('span', undefined, 'file-picker'), name = c.el('span', 'No file chosen', 'file-picker-name');
    const choose = c.button('Choose file…', () => file.click());
    const field = c.field(purpose, wrap, choose);
    const action = c.el('span', choose.textContent); action.id = `${choose.id}-action`;
    choose.replaceChildren(action);
    name.id = `${choose.id}-filename`;
    // Include the visible button text as well as the surrounding purpose label.
    choose.setAttribute('aria-labelledby', `${action.id} ${field.firstChild.id}`);
    choose.setAttribute('aria-describedby', name.id);
    file.className = 'file-picker-input'; file.tabIndex = -1;
    file.addEventListener('change', () => { name.textContent = file.files?.[0]?.name ?? 'No file chosen'; });
    wrap.append(choose, name, file);
    return field;
  }
  async function readJSON(file) { const selected = file.files[0]; if (!selected) throw new Error('Choose a JSON file.'); if (selected.size > 32 * 1024 * 1024) throw new Error('This file is larger than 32 MB.'); try { return JSON.parse(await selected.text()); } catch { throw new Error('The file is not valid JSON.'); } }

  function replacementSummary(preview, incoming, { memberReplacement = false } = {}) {
    const rosterSize = incoming?.members?.length ?? preview?.members?.filter(member => member.status !== 'removed').length ?? 2;
    const content = c.el('div', undefined, 'form-stack'); content.append(c.el('p', `This preview uses the current save. If the save changes, preview it again.`, 'status-detail'));
    const count = (change, key) => change?.[`${key}Count`] ?? change?.[key]?.length ?? 0;
    for (const changes of preview?.members ?? []) { const row = c.el('section', undefined, 'history-row'), imported = incoming?.members?.find(member => member.id === changes.id); row.append(c.el('h3', `${changes.name}${changes.status === 'removed' ? ' · will be removed' : ''}`)); if (imported) row.append(c.el('p', `${imported.counts?.unlocked ?? imported.unlocked?.length ?? 0} unlocked · ${imported.counts?.selected ?? imported.selected?.length ?? 0} added by hand · ${imported.counts?.challengeCompleted ?? Object.values(imported.taskStatus ?? {}).filter(status => status?.challengeCompleted).length} challenge checks · ${imported.counts?.completedTasks ?? imported.completedTasks?.length ?? 0} personal game completions`)); row.append(c.el('p', `Unlocked: +${count(changes.unlocked, 'added')} / −${count(changes.unlocked, 'removed')} · Hand-added roll pool: +${count(changes.selected, 'added')} / −${count(changes.selected, 'removed')}`, 'status-detail')); content.append(row); }
    for (const changes of preview?.members ?? []) if (count(changes.obtainedEquipment, 'added') || count(changes.obtainedEquipment, 'removed')) content.append(c.el('p', `${changes.name}’s gear recorded by hand: +${count(changes.obtainedEquipment, 'added')} / −${count(changes.obtainedEquipment, 'removed')}`, 'status-detail'));
    if (preview?.rules?.changed?.length) content.append(c.details('Shared rule changes', c.list(preview.rules.changed.map(rule => `${c.registry?.get?.(rule.ruleId)?.label ?? rule.ruleId}: ${rule.before === undefined ? 'Automatic' : rule.before === true ? 'On' : rule.before === false ? 'Off' : rule.before} → ${rule.after === undefined ? 'Automatic' : rule.after === true ? 'On' : rule.after === false ? 'Off' : rule.after}`))));
    if (preview?.warnings?.length) content.append(c.details(`${preview.warnings.length} replacement warnings`, c.list(preview.warnings.map(warning => String(warning).replaceAll('selected candidates', 'hand-added roll pool chunks').replaceAll('selected chunks', 'hand-added roll pool chunks').replaceAll('blacklisted chunks', 'chunks set to never roll')))));
    content.append(c.el('p', memberReplacement ? 'Undo can reverse this player replacement. The previous save is retained under Browse previous saves.' : `After replacing ${rosterSize === 1 ? 'the map' : rosterSize === 2 ? 'both maps' : 'all maps'}, Undo only goes back as far as this replacement. Earlier changes remain in History and the full backup.`, 'status-detail')); if (c.advanced()) content.append(c.lazyJSON('Detailed replacement changes', preview)); return content;
  }

  function backupDialog() {
    if (!c.state) { c.notice('The picker is still loading. Try again in a moment.'); return; }
    let previewRequest = 0, retainedRequest = 0, reading = false, submitting = false, previewController;
    const statusLine = c.backupStatus?.line();
    void c.backupStatus?.refresh();
    const generic = c.dataset?.capabilities?.independent === true;
    const legacyImport = c.supportsFeature?.('originalSync') !== false;
    const content = c.el('div', undefined, 'form-stack'); content.append(c.el('p', generic ? 'Full backups include maps, tasks, progress, rules, notes and history. Every replacement retains the previous state on the server.' : `Full backups include ${c.state.members.length === 1 ? 'your map' : c.state.members.length === 2 ? 'both maps' : 'all maps'}, progress, rules, notes, teleport confirmations, original imported records and history. Every replacement retains the previous state on the server.`, 'section-intro'), c.button('Full picker backup', async () => downloadFullBackup(`${generic ? 'grid-challenge' : 'rs3-duo'}-${new Date().toISOString().slice(0, 10)}.json.gz`, c.panelContext?.pickerSession ? c.panelContext?.pickerSession.fetch : fetch)));
    content.append(c.el('p', 'Move this file between copies of this picker using the same dataset. It includes saved gameplay and History. Unaccepted plugin evidence, accounts, invitations, keys and reference datasets are excluded. Sign in to the destination picker you own, then import here. A fresh destination keeps your existing picker untouched.', 'status-detail'));
    const exportMember = c.select(c.state.members.map(member => ({ value: member.id, label: member.name })), c.sessionMember ?? c.state.members[0].id);
    const chunkExport = c.button('Move to the original picker', async () => {
      const generation = c.beginDialogRequest();
      const memberId = exportMember.value, memberName = c.state.members.find(member => member.id === memberId)?.name ?? 'this player';
      const result = await c.api(`/api/export/original-chunks?memberId=${encodeURIComponent(memberId)}`);
      if (!c.dialogCurrent(generation)) return;
      const instructions = c.el('div', undefined, 'form-stack');
      instructions.append(c.el('p', `Moving ${memberName}. Paste the pieces below into an editable original map yourself. Nothing is sent to the original picker.`, 'section-intro'),
        c.el('h3', '1. Keep a full backup'), c.el('p', 'The original cannot accept all your progress. Download this before moving so you can return with everything intact.'),
        c.button('Download full backup before moving', () => downloadFullBackup(`rs3-picker-before-moving-${new Date().toISOString().slice(0, 10)}.json.gz`, c.panelContext?.pickerSession ? c.panelContext.pickerSession.fetch : fetch)), originalTransferList(c));
      const piece = (heading, label, value, copyLabel, explanation) => {
        const input = c.el('textarea'); input.rows = 4; input.value = value; input.readOnly = true; input.spellcheck = false;
        const status = c.el('p', '', 'status-detail'); status.setAttribute('role', 'status');
        const copy = c.button(copyLabel, async () => {
          try { await navigator.clipboard.writeText(value); status.textContent = 'Copied.'; }
          catch { status.textContent = 'Select this text and copy it manually.'; input.focus(); input.select?.(); }
        });
        instructions.append(c.el('h3', heading), c.el('p', explanation, 'status-detail'), c.field(label, input), copy, status);
      };
      if (result.url) piece('2. Import the chunk link', 'Chunk link for Import from URL', result.url, 'Copy chunk link', result.message);
      else instructions.append(c.el('h3', '2. Recreate the empty map'), c.el('p', result.message, 'warning'));
      if (result.selectedOrderChanged) instructions.append(c.el('p', 'Your hand-added roll pool order changes: the original sorts selected chunks by descending grid position.', 'warning'));
      if (result.rulesJSON) {
        piece('3. Import the rules', 'Rules JSON for Chunk Rules → Import', result.rulesJSON, 'Copy original rules', 'Open Chunk Rules → Import on the original, paste this JSON and confirm. This replaces all its rules. Missing saved settings use the reference defaults; any newer original keys absent here switch off. Review the rules there before rolling: some behavior differs.');
        if (result.resetRules?.length) instructions.append(c.el('p', 'Check these rules in the original picker before importing this JSON. They use reference defaults; archived values are used only when their current import is unambiguous.', 'warning'), c.list(result.resetRules));
        if (result.resetRules?.length || result.appOnlyRules?.length) instructions.append(c.el('p', `${result.resetRuleCount ?? result.resetRules.length} rules use reference defaults; ${result.appOnlyRuleCount ?? result.appOnlyRules.length} app-only settings stay in your backup.`, 'status-detail'));
      } else instructions.append(c.el('p', 'No original rule inventory is available for this dataset; review rules in the original yourself.', 'warning'));
      piece('4. Paste the journal', 'Journal text for Notes', result.journal ?? '', 'Copy journal text', 'Open Notes → Edit on the original, replace its text with this journal and press Save. An empty journal means clearing the original notes if you want them to match.');
      instructions.append(c.el('h3', '5. Review before playing'), c.el('p', 'Check the original map, rules and notes. Task checks, backlog, favorites, pending choices and never-roll chunks need manual review. Keep your full backup for returning to this picker.'));
      c.openDialog('Move to the original picker', instructions);
    });
    content.append(c.el('h3', 'Move between pickers'), originalTransferList(c), c.el('p', 'Move to the original below, or use original-picker import here when enabled. Full legacy RS3 coordinates are required. Full backups move between copies of this picker with the same dataset.', 'status-detail'), c.field('Player to move to the original', exportMember), chunkExport);
    if (c.unlockChunks && c.canWrite() && !c.sandbox?.active) {
      content.append(c.el('h3', 'Unlock chunks from a list'), c.el('p', 'Rebuilding a map you play elsewhere? Paste its chunk numbers, review them, then unlock them all as one change.', 'status-detail'),
        c.button('Unlock chunks from a list', () => c.unlockChunks.open()));
    }
    content.append(c.el('h3', 'Import a backup'));
    if (statusLine) content.prepend(statusLine);
    const owner = c.panelContext?.account?.isOwner?.() === true;
    let originalMode = false, mapCodeMode = false;
    const mapCode = c.input('text'); mapCode.maxLength = 64; mapCode.autocomplete = 'off';
    const mapCodeFields = c.el('div', undefined, 'form-stack'); mapCodeFields.hidden = true;
    const pasteFields = c.el('div', undefined, 'form-stack'); pasteFields.hidden = true;
    const pasteChunks = c.el('textarea'), pasteRules = c.el('textarea'), pasteGameplay = c.el('textarea');
    for (const input of [pasteChunks, pasteRules, pasteGameplay]) { input.rows = 4; input.spellcheck = false; }
    const pasteRulesOn = c.input('checkbox'), pasteTasksOn = c.input('checkbox');
    const pastePlayer = c.select(c.state.members.filter(member => c.sessionAdmin || owner || member.id === c.sessionMember).map(member => ({ value: member.id, label: member.name })), c.sessionMember ?? c.state.members[0].id);
    const pasteControls = [pasteChunks, pasteRules, pasteGameplay, pasteRulesOn, pasteTasksOn, pastePlayer, mapCode];
    const originalOptions = c.el('div', undefined, 'form-stack'); originalOptions.hidden = true;
    originalOptions.append(c.field('Destination player', pastePlayer), c.field('Import equivalent player rules', pasteRulesOn), c.field('Import matched challenge checks, backlog and favorites', pasteTasksOn),
      c.el('p', 'Rules and task checks start off. F2P and other shared rules need separate review in Rules. Unsupported records stay in your full backup. This replaces one player map; Undo and the previous save are available.', 'status-detail'));
    const chooseOriginal = mode => {
      if (submitting) return;
      originalMode = mode; mapCodeMode = mode === 'code';
      pasteFields.hidden = mode !== 'paste'; mapCodeFields.hidden = !mapCodeMode; originalOptions.hidden = !mode;
      file.disabled = !!mode; if (scope) scope.disabled = !!mode; invalidatePreview();
    };
    if (c.originalMapCodeEnabled === true) {
      mapCodeFields.append(c.field('Original map code', mapCode), c.el('p', 'Your browser reads public gameplay only. Nothing is written to the original picker. Check the preview before replacing your map. If reading fails, retry or use pasted exports when available.', 'status-detail'));
      content.append(c.button('Import by original map code', () => chooseOriginal(mapCodeMode ? false : 'code')), mapCodeFields);
    }
    if (c.originalPasteEnabled === true) {
      pasteFields.append(c.el('p', 'From the original RS3 chunk picker, use Miscellaneous Actions > Chunks and Rules. Paste optional gameplay JSON only if its own UI offers it. Limit: 8 MiB total. No map-code read is available here.', 'status-detail'),
        c.field('Exported chunks (comma-separated IDs or legacy chunk URL)', pasteChunks),
        c.field('Rules JSON (required; {} for none)', pasteRules), c.field('Optional gameplay JSON', pasteGameplay));
      content.append(c.button('Import from the original chunk picker', () => {
        if (submitting) return;
        chooseOriginal(originalMode === 'paste' ? false : 'paste');
      }), pasteFields);
    }
    if (c.originalPasteEnabled === true || c.originalMapCodeEnabled === true) {
      content.append(originalOptions, c.button('Use a full backup instead', () => chooseOriginal(false)));
    }
    const file = c.input('file'); file.accept = '.json,.json.gz,application/json,application/gzip'; const preview = c.el('div');
    const progress = c.el('p', '', 'status-detail'); progress.setAttribute('role', 'status'); progress.setAttribute('aria-live', 'polite');
    const previewError = c.el('p', '', 'status-detail'); previewError.setAttribute('role', 'alert'); previewError.hidden = true;
    const cancel = c.button('Cancel preview', () => { invalidatePreview(); progress.textContent = 'Preview cancelled.'; previewButton.focus?.(); }); cancel.hidden = true;
    const invalidatePreview = () => { previewRequest++; previewController?.abort(); previewController = undefined; reading = false; previewButton.disabled = false; cancel.hidden = true; progress.textContent = ''; previewError.textContent = ''; previewError.hidden = true; preview.replaceChildren(); };
    // Admins replace both maps or one player's; an invite that owns a player restores only that map.
    const scopes = c.sessionAdmin ? [{ value: '', label: 'Whole picker save' }, ...c.state.members.map(member => ({ value: member.id, label: `Only ${member.name}’s map` }))] : [];
    const scope = scopes.length ? c.select(scopes, '') : null;
    scope?.addEventListener('change', invalidatePreview);
    file.addEventListener('change', invalidatePreview);
    for (const input of pasteControls) input.addEventListener('input', invalidatePreview);
    // A picker owner restores the whole save, like an admin choosing Both maps.
    const scopedMember = () => originalMode ? pastePlayer.value : owner ? null : c.sessionAdmin ? scope.value || null : c.sessionMember;
    const read = async (document, generation = c.dialogGeneration, request = ++previewRequest, backupId, preparedPayload) => {
      if (reading || submitting) return;
      reading = true; previewButton.disabled = true; previewError.textContent = ''; previewError.hidden = true; preview.replaceChildren(); cancel.hidden = false;
      const controller = new AbortController(); previewController = controller;
      const stage = text => { if (previewController === controller && c.dialogCurrent(generation) && request === previewRequest) progress.textContent = text; };
      stage(backupId !== undefined ? 'Checking replacement…' : 'Preparing backup…');
      try {
      if (!c.dialogCurrent(generation) || request !== previewRequest) return; const memberScope = scopedMember();
      const path = memberScope ? '/api/member-restore' : '/api/restore';
      const payload = preparedPayload ?? (backupId !== undefined ? { backupId, ...(memberScope ? { memberId: memberScope } : {}) }
        : mapCodeMode ? await createOriginalMapCodeUpload(mapCode.value, { includeRules: pasteRulesOn.checked, includeTasks: pasteTasksOn.checked }, { memberId: memberScope }, { onStage: stage, signal: controller.signal })
        : originalMode ? await createOriginalPasteUpload({ chunksText: pasteChunks.value, rulesText: pasteRules.value, gameplayText: pasteGameplay.value, includeRules: pasteRulesOn.checked, includeTasks: pasteTasksOn.checked }, { memberId: memberScope }, { onStage: stage, signal: controller.signal })
        : createBackupUpload(file.files[0], { members: c.owners, ...(memberScope ? { memberId: memberScope } : {}) }, { onStage: stage }));
      const value = await c.api(`${path}/preview`, payload, controller.signal); if (!c.dialogCurrent(generation) || request !== previewRequest) return; if (value.mappingRequired) {
        preview.replaceChildren(c.el('h3', 'Match the players'), c.el('p', memberScope ? 'Choose which source member belongs to your destination player. Only that member’s data will be restored.' : 'Assign every source member. New players are unclaimed gameplay slots; accounts and invitations never transfer. Every assigned destination participant must be mapped once. Unclaimed maps omitted here are replaced; the previous save is retained.', 'status-detail'));
        const choices = [];
        if (memberScope) {
          const choice = c.select(value.sourceRoster.map(member => ({ value: member.id, label: member.name })), value.sourceRoster[0].id);
          preview.append(c.field('Source player', choice)); choices.push(choice);
        } else for (const [index, member] of value.sourceRoster.entries()) {
          let newId = `transfer_${index + 1}`;
          while (value.destinationRoster.some(row => row.id === newId)) newId += '_new';
          const options = [{ value: '', label: 'Choose destination…' }, ...value.destinationRoster.map(row => ({ value: row.id, label: row.name })), { value: newId, label: `New unclaimed player: ${member.name}` }];
          const choice = c.select(options, ''); choices.push([member.id, choice]); preview.append(c.field(`${member.name} →`, choice));
        }
        preview.append(c.button('Preview mapped backup', () => {
          if (memberScope) payload.sourceMemberId = choices[0].value;
          else payload.rosterMapping = Object.fromEntries(choices.map(([id, choice]) => [id, choice.value]));
          return read(undefined, generation, ++previewRequest, backupId, payload);
        })); stage('Choose the players, then preview again.'); return;
      }
      const expectedRevision = (value.preview ?? value).currentRevision;
      preview.replaceChildren(c.el('h3', 'Review replacement'), c.el('p', memberScope ? `Applying this replaces ${c.state.members.find(member => member.id === memberScope)?.name ?? 'this player'}’s map only. Undo can reverse it.` : owner ? 'Applying this replaces the whole picker with the previewed state, including rules and History. Undo can’t reverse it; the current save stays under Browse previous saves. Download a full backup above to keep a portable copy.' : 'Applying this replaces the saved group with the previewed state. Download a full backup above to keep a portable copy.', 'warning'), c.replacementSummary(value.preview ?? value, value.state ?? document?.state, { memberReplacement: Boolean(memberScope) }));
      if (value.transferReport) preview.append(c.el('p', `${value.transferReport.counts.preservedForReview} records preserved for review; ${value.transferReport.counts.dropped} records dropped. Applying preserves all records, including those beyond the report sample.`, 'status-detail'), c.button('Download transfer report', () => c.download(value.transferReport, 'picker-transfer-report.json')));
      if (value.transferReport?.records?.length) preview.append(c.details('Records retained for review (sample)', c.list(value.transferReport.records.map(row => `${row.field ?? 'Import'}${row.key ? ` / ${row.key}` : ''}: ${row.reason}`))));
      if (value.transferReport?.rules?.length) preview.append(c.details('Original rule mapping (sample; full mapping stays in the backup)', c.list(value.transferReport.rules.map(row => `${row.key}: ${row.before === undefined ? 'Automatic' : row.before} → ${row.after === undefined ? 'Automatic' : row.after}; ${row.outcome}${row.applied ? ' · will import' : ' · retained only'}: ${row.reason}`))));
      if (value.warnings?.length) preview.append(c.details('Import warnings', c.list(value.warnings)));
      const apply = c.button('Apply reviewed replacement', async () => {
        if (apply.disabled || !c.dialogCurrent(generation) || request !== previewRequest) return;
        for (const input of pasteControls) input.disabled = true;
        submitting = true; apply.disabled = true; previewButton.disabled = true; file.disabled = true; if (scope) scope.disabled = true;
        progress.textContent = 'Applying replacement…';
        try {
          const response = await c.api(path, { ...payload, expectedRevision, previewToken: value.previewToken }); c.adopt(response.state, response.pools); c.saved('Saved', false, c.state.revision, { confirmed: true });
          if (!c.dialogCurrent(generation)) return;
          preview.replaceChildren(c.el('h3', 'Import complete'), c.el('p', 'Your transfer report lists records preserved for review and backup coverage.'), c.button('Download transfer report', () => c.download(response.transferReport ?? value.transferReport ?? { warnings: response.warnings ?? [], records: [] }, 'picker-transfer-report.json')), c.button('Done', () => c.closeDialog(generation))); progress.textContent = 'Import saved.'; c.map.centerOnUnlocked(); c.notice(memberScope ? `${c.state.members.find(member => member.id === memberScope)?.name ?? 'The'}’s map was replaced. Undo can reverse it.` : owner ? 'Backup restored. The previous save is under Browse previous saves.' : legacyImport ? 'Import saved. Your imported records and previous save are kept in the backup.' : 'Backup restored. The previous save is under Browse previous saves. This restore starts a new Undo boundary.');
        } catch (error) { if (c.dialogCurrent(generation)) { progress.textContent = 'Replacement was not confirmed. Check History before trying again.'; c.showError(error); } }
        finally { submitting = false; if (c.dialogCurrent(generation)) { previewButton.disabled = false; file.disabled = originalMode; for (const input of pasteControls) input.disabled = false; if (scope) scope.disabled = originalMode; } }
      });
      preview.append(apply); stage('Replacement ready to review.');
      } catch (error) { if (error.name !== 'AbortError' && c.dialogCurrent(generation) && request === previewRequest) { progress.textContent = 'Preview failed. Try again.'; previewError.textContent = `${error.message || String(error)} ${originalMode ? 'Check the pasted exports and preview again.' : 'Choose a full backup downloaded with Download full backup above.'}`; previewError.hidden = false; } }
      finally { if (previewController === controller) { previewController = undefined; reading = false; previewButton.disabled = false; cancel.hidden = true; } }
    };
    const retained = c.el('div', undefined, 'form-stack'); retained.append(c.button('Browse previous saves', async () => {
      const generation = c.dialogGeneration, request = ++retainedRequest, response = await c.api('/api/backups');
      if (!c.dialogCurrent(generation) || request !== retainedRequest) return;
      if (!response.backups.length) { retained.replaceChildren(c.el('p', 'No previous saves yet.')); return; }
      const lookups = c.historyLookups(), choices = c.select(response.backups.map(backup => ({ value: backup.id, label: backupSaveLabel(backup, lookups) })), response.backups[0].id);
      const summary = c.el('p', '', 'retained-save-summary'), technical = c.el('div');
      const selected = () => {
        const backup = response.backups.find(item => item.id === choices.value);
        summary.textContent = backupSaveLabel(backup, lookups);
        technical.replaceChildren(...(c.advanced() ? [c.lazyJSON('Save details', { label: `Revision ${backup.revision} · ${new Date(backup.at).toLocaleString()} · ${Math.round(backup.bytes / 1024)} KB`, ...backup })] : []));
      };
      choices.addEventListener('change', () => { invalidatePreview(); selected(); }); selected();
      retained.replaceChildren(c.field('Previous save', choices), summary, technical, c.button('Preview selected snapshot', async () => {
        const generation = c.dialogGeneration, request = ++previewRequest;
        await read(undefined, generation, request, choices.value);
      }));
    }));
    const ownName = c.state.members.find(member => member.id === c.sessionMember)?.name;
    if (!owner && !c.sessionAdmin && !ownName) { content.append(c.el('p', 'This link isn’t linked to a player, so it can’t restore a map. Ask an admin to set its player.', 'status-detail')); c.openDialog('Export / Import', content); return; }
    if (owner) content.append(c.el('p', 'Restoring here replaces this whole picker: maps, progress, rules, notes and History. Undo can’t reverse it, but the current save is kept and listed under Browse previous saves.', 'status-detail'));
    else if (scope) content.append(c.field('Replace', scope));
    else content.append(c.el('p', `Restoring here replaces only ${ownName}’s map. ${c.state.members.length === 1 ? 'Shared rules and History stay' : c.state.members.length === 2 ? 'The other map, shared rules and History stay' : 'The other maps, shared rules and History stay'}, and Undo can reverse it.`, 'status-detail'));
    const previewButton = c.button(legacyImport ? 'Preview import / restore' : 'Preview restore', () => read());
    content.append(filePicker(file, legacyImport ? `Choose a full backup or an exported copy of ${c.state.members.length === 1 ? 'your map' : c.state.members.length === 2 ? 'both maps' : 'all maps'}` : 'Choose a full backup'), c.el('p', `Choose .json or .json.gz. Backups download compressed. Limit: ${BACKUP_LIMIT_LABEL} after decompression.`, 'status-detail'), previewButton, progress, previewError, cancel, preview, retained, ...(legacyImport && c.advanced() ? [c.button('View migration report', async () => { const generation = c.beginDialogRequest(), value = await c.api('/api/migration'); if (c.dialogCurrent(generation)) c.openDialog('Migration report', c.lazyJSON('Imported names and unmatched records', value)); })] : [])); c.openDialog('Export / Import', content);
    c.$('tool-dialog')?.addEventListener('close', () => { previewController?.abort(); }, { once: true });
  }

  function mapSourcesDialog() {
    const content = c.el('div', undefined, 'form-stack');
    const storesLink = c.el('a', 'What this site stores', 'standalone-link'); storesLink.href = '/privacy'; storesLink.target = '_blank'; storesLink.rel = 'noopener noreferrer';
    content.append(storesLink);
    if (c.dataset?.capabilities?.independent === true) {
      content.append(c.el('p', (c.dataset.status?.() ?? c.dataset).description || 'This small coordinate world and its goals were independently written.'), c.el('p', 'The map uses a plain grid and placeholder pictures. This dataset supports territory, tasks, notes, history and sharing.', 'status-detail'));
      c.openDialog('About / Map sources', content); return;
    }
    const link = (label, href) => { const anchor = c.el('a', label, 'standalone-link'); anchor.href = href; anchor.target = '_blank'; anchor.rel = 'noopener noreferrer'; return anchor; };
    content.append(c.el('p', 'RuneScape map artwork and icons belong to Jagex Limited. This independent picker is not endorsed by or affiliated with Jagex.'),
      link('Jagex Fan Content Policy', 'https://legal.jagex.com/docs/policies/fan-content-policy'));
    content.append(c.el('h3', 'Map contributors'), c.el('p', 'Terrain rendering and coordinate data: Mejrs and the RuneScape Wiki mapping contributors. RuneScape Wiki is operated by Weird Gloop.'),
      link('Mejrs mapping project', 'https://github.com/mejrs/mejrs.github.io'), link('RuneScape Wiki mapping project', 'https://runescape.wiki/w/RuneScape:Map'), link('Weird Gloop', 'https://weirdgloop.org/'));
    if (c.mapAssets) {
      const { manifest, dataset } = c.mapAssets;
      const imported = manifest.retrievedAt ?? manifest.importedAt ?? manifest.generatedAt ?? manifest.createdAt;
      content.append(c.el('h3', 'Local map snapshot'), c.el('p', `Pins: ${dataset.snapshotDate ?? manifest.pins.snapshotDate ?? '2021-12-18'} · ${dataset.sourceKind === 'copied-cache' ? 'copied game-cache export' : 'community snapshot'}. Some icons depend on in-game conditions that have not been checked.`, 'status-detail'));
      if (imported) content.append(c.el('p', `Terrain imported: ${imported}. Repository dates do not establish the cache date of every tile.`, 'status-detail'));
      else content.append(c.el('p', 'Terrain dates and source versions are recorded in the local manifest. Tile cache dates are not verified.', 'status-detail'));
      if (c.advanced()) content.append(link('Local map source data', '/assets/map/manifest.json'));
      if (c.advanced() && manifest.pins.manifestPath) content.append(link('Cache pin provenance manifest', `/assets/map/${manifest.pins.manifestPath}`));
      if (c.advanced() && manifest.terrain.commit) content.append(c.el('p', `Terrain source commit: ${manifest.terrain.commit}${manifest.terrain.commitDate ? ` (${manifest.terrain.commitDate})` : ''}`, 'status-detail'));
      content.append(c.el('p', 'Separate local terrain and coordinate pins are displayed. The icons use checked categories from the Wiki legend. Other icon types are not shown.', 'status-detail'));
      content.append(c.el('p', 'Terrain uses community tiles, then available cache-rendered tiles, then the original image. Icons baked into the original image cannot be filtered. Some icons depend on in-game conditions. Instance locations still need checking.', 'status-detail'));
    } else content.append(c.el('h3', 'Built-in map'), c.el('p', 'The built-in reference image is active. Its icons are part of the image and cannot be filtered. A local terrain and pin import enables the Map icons control.', 'status-detail'));
    content.append(link('Terrain repository', 'https://github.com/mejrs/layers_rs3'), link('Pin snapshot and labels', 'https://github.com/mejrs/data_rs3/tree/b8424a43d8370adc71de53f7d6438ad0f77d0944'),
      link('Wiki icon legend and file credits', 'https://runescape.wiki/w/Icon'), link('Wiki licensing policy', 'https://meta.weirdgloop.org/w/Licensing'),
      c.el('p', 'Community asset repositories do not declare a reuse licence. Wiki text licensing does not cover Jagex artwork; source attribution does not establish redistribution permission.', 'status-detail'));
    c.openDialog('About / Map sources', content);
  }

  Object.assign(c, { dialogCurrent, beginDialogRequest, closeDialog, bindDialogLifecycle, openDialog, engineDetails, searchDialog, rulesDialog, teleportsDialog, historyLookups, download, readJSON, replacementSummary, backupDialog, mapSourcesDialog });
}
