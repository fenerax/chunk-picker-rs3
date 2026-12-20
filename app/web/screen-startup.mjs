import { gameStorage } from './screen-save-status.mjs';
import { retryStartupRead, setStartupSession } from '../startup-read.mjs';
import { createFeedback } from './feedback.mjs';
import { createBackupStatus } from './backup-status.mjs';
import { createUpdates } from './updates.mjs';
import { createRuneMetricsControls } from './runemetrics.mjs';
import { createInvites } from './invites.mjs';
import { createAccountPanel } from './account-panel.mjs';
import { createAccountsPanel } from './accounts-panel.mjs';
import { createOverlayPanel } from './overlay-panel.mjs';
import { loadTerrainManifest, loadMapPins, createMapPinsPanel } from './map-pins.mjs';
import { hydrateDisplayWorld } from './display-world.mjs';
import { createRuleRegistryFromDefinitions } from './core/rule-registry.mjs';
import { ChunkMap } from './map.mjs';
import { loadIcons } from './icons.mjs';
import { loadMapInformation } from './map-info.mjs';
import { createDuoCoordination } from './duo-coordination.mjs';
import { loadArtStatus, installPictureFallbacks, observeArtStatus } from './art-status.mjs';
import { bindTaskViewPreferences } from './task-view-preferences.mjs';

// Main-screen startup; shared values and callbacks live in the explicit screen context.
export function createScreenStartup(c) {
  let feedbackSessionReady = false;
  function mapChunkClick(id, event) {
    c.closeChunkMenu();
    if (event?.pointerType === 'touch') {
      if (c.phoneLayout?.isPhone && !c.$('chunk-info').hidden) { c.$('chunk-close').click(); return; }
      return c.showChunk(id);
    }
    if (event?.ctrlKey || event?.metaKey) {
      if (!c.canWrite()) return c.notice('View-only link: you can’t change the roll pool.');
      if (c.sandbox.active) return c.notice('Leave Sandbox to change the roll pool.');
      if (!c.world.surface.has(id)) return c.notice('Only surface chunks can be added to the roll pool.');
      if (c.member().unlocked.includes(id)) return c.notice('This chunk is already unlocked. Only locked chunks can be added to the roll pool.');
      if (c.member().pendingRoll.includes(id)) return c.notice('This chunk is a pending roll choice. Finish or cancel the roll first.');
      return c.command({ type: 'set-chunk', memberId: c.memberId, chunkId: id, status: c.member().selected.includes(id) ? 'locked' : 'selected' }).catch(c.showError);
    }
    if (c.canWrite() && (c.sandbox.active || c.preferences().shiftUnlock && event?.shiftKey)) return c.toggleChunk(id).catch(c.showError);
    if (c.preferences().info) { if (!c.$('chunk-info').hidden && c.chunkId === id) c.$('chunk-close').click(); else c.showChunk(id); }
  }
  async function start() {
    const startup = new AbortController();
    const discardPrefetch = () => {
      const unclaimed = c.startupTaskPrefetch;
      c.startupTaskPrefetch = undefined;
      if (typeof unclaimed?.values === 'function') for (const entry of unclaimed.values()) entry.controller.abort();
    };
    startup.signal.addEventListener('abort', discardPrefetch, { once: true });
    const read = path => retryStartupRead((signal, readJSON) => c.api(path, undefined, signal, { retryRead: false, readJSON }), { signal: startup.signal });
    setStartupSession(undefined);
    feedbackSessionReady = false;
    // Feedback: what the sender is looking at helps reproduce bugs.
    const feedbackPanel = createFeedback({ api: c.api, el: c.el, button: c.button, input: c.input, field: c.field, openDialog: c.openDialog, dialogCurrent: c.dialogCurrent, notice: c.notice, isAdmin: () => c.sessionAdmin, advanced: () => Boolean(c.state) && c.advanced(),
      entryButton: c.$('feedback-open'), isReadOnly: () => !feedbackSessionReady || !c.canWrite(), streamSafe: c.streamSafe,
      context: () => c.state ? ({ player: c.member()?.name ?? '', chunk: c.chunkId && !c.$('chunk-info').hidden ? `${c.chunkId}${c.world.chunks.get(c.chunkId)?.name ? ` ${c.plain(c.world.chunks.get(c.chunkId).name)}` : ''}` : '', tab: c.chunkId && !c.$('chunk-info').hidden ? (c.chunkTab ?? c.defaultChunkTab()) : '', dialog: c.$('tool-dialog').open ? c.$('dialog-title').textContent : '', screen: `${innerWidth}x${innerHeight}`, revision: c.state?.revision ?? 0 }) : ({ screen: `${innerWidth}x${innerHeight}` }) });
    c.openFeedback = feedbackPanel.open;
    c.$('feedback-open')?.addEventListener('click', () => { if (c.canWrite()) c.openFeedback(); });
    c.updates = createUpdates({ el: c.el, button: c.button, openDialog: c.openDialog, dialogCurrent: c.dialogCurrent, api: c.api, banner: c.$('update-banner') });
    c.$('whats-new-open')?.addEventListener('click', () => c.updates.openList());
    c.$('roadmap-open')?.addEventListener('click', () => c.updates.openRoadmap());
    // One click to the progress review for the player being viewed (also inside Activity Info).
    c.$('runemetrics-open')?.addEventListener('click', function openRuneMetrics() {
      if (!c.canWrite() || c.supportsFeature?.('runeMetrics') === false) return;
      const owner = c.member(); let generation;
      const controls = createRuneMetricsControls({ ...c.panelContext, field: c.field }, { memberId: owner.id,
        isCurrent: () => c.memberId === owner.id && c.dialogCurrent(generation), onApplied: () => { if (c.dialogCurrent(generation)) openRuneMetrics(); } });
      generation = c.openDialog(`Sync progress for ${owner.name}`, controls);
    });
    c.backupStatus = createBackupStatus({ api: c.api, el: c.el, button: c.button, document, isAdmin: () => c.sessionAdmin, advanced: c.advanced, menuLine: c.$('backup-status-menu'), banner: c.$('backup-status-notice'), openBackup: c.backupDialog });
    const invites = createInvites({ api: c.api, el: c.el, button: c.button, input: c.input, field: c.field, openDialog: c.openDialog, dialogCurrent: c.dialogCurrent, dialog: c.$('tool-dialog'), menuButton: c.$('invites-open'), members: () => c.state?.members ?? [], streamSafe: c.streamSafe });
    const account = createAccountPanel({ el: c.el, openDialog: c.openDialog, closeDialog: (...args) => c.closeDialog?.(...args), notice: (...args) => c.notice?.(...args), menuButton: c.$('account-open'), topMenu: c.$('account-tools'), beforeSignOut: () => c.panelContext?.pickerSession?.beforeSignOut(),
      beforeSwitch: () => c.panelContext.pickerSession.beforeSwitch(),
      beforeDeparture: () => c.panelContext.pickerSession.beforeDeparture(),
      beginAccountAction: () => c.panelContext.pickerSession.beginAccountAction(), dialogCurrent: c.dialogCurrent,
      renameCharacter: {
        canRename: () => Boolean(c.sessionMember) && c.panelContext?.canRenameMember?.(c.sessionMember) === true && c.supportsFeature?.('externalNames') !== false,
        currentName: () => c.state?.members?.find(member => member.id === c.sessionMember)?.runescapeName ?? '',
        save: (name, { acknowledgeDuplicate = false } = {}) => c.command({ type: 'set-runescape-name', memberId: c.sessionMember, name, ...(acknowledgeDuplicate ? { acknowledgeDuplicate: true } : {}) }),
      },
      ownerActions: { 'Rules': () => c.rulesDialog(), 'Preferences': () => c.settingsPanels.settings(),
        'Export or restore gameplay': () => c.backupDialog(), 'Plugin keys': () => c.gamePlugin.open() } });
    c.panelContext.account = account;
    const accounts = createAccountsPanel({ api: c.api, el: c.el, button: c.button, openDialog: c.openDialog, dialogCurrent: c.dialogCurrent, menuButton: c.$('accounts-open'), members: () => c.state?.members ?? [], streamSafe: c.streamSafe });
    c.$('account-open')?.addEventListener('click', account.open);
    c.$('accounts-open')?.addEventListener('click', () => { if (c.sessionAdmin) void accounts.open().catch(c.showError); });
    const overlayPanel = createOverlayPanel({ api: c.api, el: c.el, button: c.button, openDialog: c.openDialog, dialogCurrent: c.dialogCurrent, dialog: c.$('tool-dialog'), members: () => c.state?.members ?? [] });
    c.$('overlays-open')?.addEventListener('click', () => { if (c.sessionAdmin) void overlayPanel.open().catch(c.showError); });
    const assetPrefix = c.dataset?.assetPrefix || '';
    const isMultiPickerPath = /^\/pickers\//.test(globalThis.location?.pathname ?? '')
      || /[?&]character=/.test(globalThis.location?.search ?? '');
    const pinnedCatalogue = globalThis.document?.querySelector?.('meta[name="rs3-task-catalogue"]')?.getAttribute?.('content') || '';
    // Versioned display/rule/world definitions and the content-addressed task
    // catalogue are picker-independent. On single-picker reloads, starting them
    // alongside /api/session overlaps disk-cache JSON parsing with the session
    // round-trip without delaying cold loads or changing multi-picker ordering.
    let preloadedState, preloadedDefinitions, preloadedRules, preloadedDisplayWorld;
    if (assetPrefix && !isMultiPickerPath) {
      preloadedState = read('/api/state');
      preloadedDefinitions = read(`${assetPrefix}/data/display-definitions.json`);
      preloadedRules = read(`${assetPrefix}/data/rule-definitions.json`);
      preloadedDisplayWorld = read(`${assetPrefix}/data/display-world.json`);
      for (const pending of [preloadedState, preloadedDefinitions, preloadedRules, preloadedDisplayWorld]) pending.catch(() => {});
      if (/^[a-f0-9]{64}$/.test(pinnedCatalogue) && c.taskCatalogue && !c.taskCatalogue.ready()) void c.taskCatalogue.load();
    }
    const viewerSession = invites.loadSession(read).then(session => { setStartupSession(session); c.usage?.stageLegacy?.(); if (session.multiPicker) c.panelContext?.pickerSession.initialize(session); c.usage?.applySession?.(session); c.applySession(session); account.setSession(session); accounts.setSession(session); if (c.$('overlays-open')) c.$('overlays-open').hidden = !c.sessionAdmin; feedbackSessionReady = true; feedbackPanel.setSession(session); return session; });
    globalThis.addEventListener?.('pagehide', event => {
      feedbackPanel.pause();
      if (!event.persisted) { startup.abort(); c.taskController?.abort(); }
    });
    globalThis.addEventListener?.('pageshow', event => { if (event.persisted) { c.streamSafe.refreshFromStorage(); feedbackPanel.start(); } });
    c.$('invites-open').addEventListener('click', () => invites.open().catch(c.showError));
    const activeSession = await viewerSession.catch(error => { startup.abort(); throw error; });
    let sessionExpiredNotified = false;
    c.onSessionExpired = () => {
      if (sessionExpiredNotified) return;
      sessionExpiredNotified = true;
      feedbackPanel.stop();
      c.backupStatus?.dispose();
      c.usage?.stop();
      c.saved('Sign in required', true);
      c.notice?.('Your session expired. Reload the page to sign in again.', true);
    };
    if (activeSession.multiPicker) c.panelContext?.pickerSession.registerStop(() => { startup.abort(); feedbackPanel.stop(); });
    try { c.memberId = gameStorage().getItem('duo-member'); } catch {}
    c.memberId ??= c.sessionMember ?? c.owners[0]?.id;
    c.syncViewCache?.();
    void c.paintStartupView();
    // On reloads of a versioned document, the content-addressed task catalogue
    // is already in HTTP disk cache; priming it alongside /api/state lets the
    // first /api/tasks read use compact play-v2 without delaying cold loads.
    if (/^[a-f0-9]{64}$/.test(pinnedCatalogue) && c.taskCatalogue && !c.taskCatalogue.ready()) void c.taskCatalogue.load();
    const readVersionedOrApi = async (preloaded, versionedPath, apiPath) => {
      if (!assetPrefix) return read(apiPath);
      try { return await (preloaded ?? read(`${assetPrefix}${versionedPath}`)); }
      catch (error) {
        if (error?.status !== 404 || error.code === 'ASSET_VERSION_CHANGED') throw error;
      }
      const value = await read(apiPath);
      const digest = value?.datasetDigest ?? (await read('/data/dataset-runtime.json'))?.dataset?.digest;
      if (!c.dataset?.digest || digest !== c.dataset.digest) {
        throw Object.assign(new Error('Game data changed. Reload the picker.'), { status: 404, code: 'ASSET_VERSION_CHANGED' });
      }
      return value;
    };
    const terrainManifest = c.supportsFeature?.('mapMetadata') === false ? Promise.resolve(null) : loadTerrainManifest();
    const statePromise = preloadedState ?? read('/api/state');
    bindTaskViewPreferences(c.$);
    // As soon as state arrives, overlap the initial task list reads with
    // definitions/world hydration and ChunkMap construction.
    const primeInitialTasks = !isMultiPickerPath && !c.panelContext?.guest && typeof c.savedTaskPath === 'function'
      ? statePromise.then(loaded => {
        if (startup.signal.aborted || c.panelContext?.pickerSession?.stopped || !loaded?.state?.members?.length) return;
        let selected;
        try { selected = (activeSession.multiPicker ? gameStorage() : localStorage).getItem('duo-member'); } catch {}
        if (!loaded.state.members.some(item => item.id === selected)) selected = loaded.state.members.find(item => item.id === c.sessionMember)?.id ?? loaded.state.members[0].id;
        const group = loaded.state.members.length > 1 && c.$('group-view')?.checked !== false;
        const projection = group ? 'duo-sidebar-v1' : undefined;
        const rev = loaded.state.revision;
        const paths = [c.savedTaskPath(selected, rev, projection),
          ...(group ? loaded.state.members.filter(m => m.id !== selected).map(m => c.savedTaskPath(m.id, rev, undefined, selected)) : [])];
        c.startupTaskPrefetch = new Map();
        for (const taskPath of paths) {
          const controller = new AbortController();
          const promise = c.api(taskPath, undefined, controller.signal, {
            feedbackState: loaded.state,
            feedbackMemberId: selected,
            feedbackGroupView: group,
          });
          promise.catch(() => {});
          c.startupTaskPrefetch.set(taskPath, { controller, promise });
        }
      }).catch(() => {}) : undefined;
    const [loaded, data, rules, displayWorld, session] = await Promise.all([
      statePromise,
      readVersionedOrApi(preloadedDefinitions, '/data/display-definitions.json', '/api/definitions?view=display-v1'),
      readVersionedOrApi(preloadedRules, '/data/rule-definitions.json', '/api/rules'),
      readVersionedOrApi(preloadedDisplayWorld, '/data/display-world.json', '/api/display-world'),
      viewerSession,
    ]).catch(error => {
      startup.abort();
      throw error;
    });
    void primeInitialTasks;
    installPictureFallbacks(document);
    const pictureNotice = c.el('p', undefined, 'art-status'); pictureNotice.setAttribute('role', 'status');
    c.$('map-stage').append(pictureNotice);
    observeArtStatus(art => { pictureNotice.hidden = !art?.placeholderPictures; pictureNotice.textContent = 'Using placeholder pictures'; });
    c.definitions = data; c.definitionsAreFull = Object.keys(data).some(key => key !== 'chunks' && key !== 'datasetDigest'); c.world = hydrateDisplayWorld(displayWorld);
    c.registry = createRuleRegistryFromDefinitions(rules.definitions);
    const configuredOwners = new Map(c.owners.map(owner => [owner.id, owner]));
    c.owners = loaded.state.members.map(({ id, name, sourceMapId }) => {
      const mapId = sourceMapId || configuredOwners.get(id)?.mapId;
      return { id, name, ...(mapId ? { mapId } : {}) };
    });
    try { c.memberId = (session.multiPicker ? gameStorage() : localStorage).getItem('duo-member'); } catch { /* Private browsing may block preference storage. */ }
    if (!loaded.state.members.some(item => item.id === c.memberId)) c.memberId = loaded.state.members.find(item => item.id === c.sessionMember)?.id ?? loaded.state.members[0]?.id;
    try { gameStorage().setItem('duo-member', c.memberId); } catch { /* Display still works without preference storage. */ }
    c.map = new ChunkMap({ stage: c.$('map-stage'), baseCanvas: c.$('map-base'), stateCanvas: c.$('map-state'), pinCanvas: c.$('map-pins'), hoverCanvas: c.$('map-hover'), tooltip: c.$('map-tooltip'), deferFallback: true, onChunk: c.mapChunkClick,
      onEmptyTap: event => {
        c.closeChunkMenu();
        if ((event?.pointerType === 'touch' || c.phoneLayout?.isPhone) && !c.$('chunk-info').hidden) c.$('chunk-close').click();
      },
      canChunkHold: () => !document.documentElement.classList.contains('screenshot-mode'),
      onChunkHold: (id, point) => c.chunkMenu(id, point.clientX, point.clientY, 'touch'),
      onContext: (id, x, y, pointerType) => c.chunkMenu(id, x, y, pointerType) });
    c.perfMark?.('map-constructed');
    c.$('chunk-close').addEventListener('click', () => { c.disposeAccessSections(); c.map.setConnectionChunk(null); });
    c.adopt(loaded.state, loaded.pools, undefined, false);
    // Start the critical foreground task read before secondary metadata fetches
    // and map centering so it takes the first available connection slot.
    let catalogueQueued = false, idlePanelWarmQueued = false;
    c.tasksPainted = () => {
      if (!idlePanelWarmQueued && assetPrefix && !isMultiPickerPath && !c.panelContext?.guest) {
        idlePanelWarmQueued = true;
        setTimeout(() => {
          if (c.panelContext?.pickerSession?.stopped) return;
          void c.dataset?.ensureIdentity?.().catch(() => {});
          void c.ensurePanelDefinitions?.().catch(() => {});
        }, 250);
      }
      if (catalogueQueued || !c.taskCatalogue || c.taskCatalogue.ready()) return;
      catalogueQueued = true;
      let started = false;
      const load = () => { if (started) return; started = true; catalogueQueued = false; void c.taskCatalogue.load(); };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => setTimeout(load, 0));
      // A hidden tab runs no animation frames; it still loads shortly after.
      setTimeout(load, typeof requestAnimationFrame === 'function' ? 1000 : 0);
    };
    void c.loadTasks();
    // The selected loader claims synchronously. createDuoResultCache queues
    // each partner's claim in a microtask before loadTasks returns.
    void Promise.resolve().then(discardPrefetch);
    c.map.centerOnUnlocked(); c.saved('Saved', false, c.state.revision);
    // Optional presentation and status polls start after the critical task read is on the wire.
    void loadArtStatus();
    c.backupStatus.start();
    feedbackPanel.start();
    loadIcons().then(loaded => { c.taskIconPainter.settle(loaded); c.categoryIconPainter.settle(loaded); });
    terrainManifest.then(async manifest => {
      c.map.setMapAssets(manifest, { pins: [] });
      if (!manifest) return;
      const assets = await loadMapPins(manifest);
      if (!assets) return;
      c.mapAssets = assets; c.map.setMapPins(assets.manifest, assets.dataset);
      createMapPinsPanel({ panel: c.$('map-pins-panel'), toggle: c.$('map-pins-open'), map: c.map, ...assets, onSources: c.mapSourcesDialog, preferences: c.preferences, canWrite: c.canWrite });
      for (const event of ['click', 'change']) c.$('map-pins-panel').addEventListener(event, () => requestAnimationFrame(c.renderLegend));
      c.renderLegend();
    }).catch(c.showError);
    if (c.supportsFeature?.('mapMetadata') !== false) loadMapInformation().then(information => { if (information) c.map.setMapInformation(information); });
    c.duoCoordination = createDuoCoordination({ canWrite: c.canWrite, api: c.api, viewer: session ?? {}, getState: () => ({ revision: c.state.revision, members: c.state.members, sandboxActive: c.sandbox.active }),
      lookups: () => { const names = c.historyLookups(); return { ...names, chunkName: id => c.advanced() ? `${names.chunkName(id)} (${id})` : names.chunkName(id) }; }, el: c.el, button: c.button, openDialog: c.openDialog, closeDialog: c.closeDialog, command: c.command, openHistory: c.historyDialog,
      undoButton: c.$('undo'), undoFocusFallback: () => c.phoneLayout?.isPhone ? c.$('phone-tab-map') : c.$('info-tools')?.querySelector('summary'), ownHost: c.$('undo-own'), catchUpHost: c.$('duo-catchup'), liveHost: c.$('duo-live'),
      storage: (() => { try { return gameStorage(); } catch { return null; } })() });
    void c.duoCoordination.refresh();
    void c.gamePlugin.refresh();
    c.bindControls();
    c.applyDatasetControls?.();
    c.usage?.start();
    c.connectEvents();
  }

  Object.assign(c, { start, mapChunkClick });
}
