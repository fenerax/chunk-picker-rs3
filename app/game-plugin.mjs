import { openPluginKeys } from './plugin-keys.mjs';
import { LOGIN_SUSPENDED } from './storage/login-suspensions.mjs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { openPluginAchievements } from './plugin-achievements.mjs';
import { openPluginItems, openPluginJournalCommits, importPluginItemEvidence } from './plugin-items.mjs';
import { mergeJournalCommits } from './core/plugin-item-evidence.mjs';
import { GAME_ITEMS, GAME_TOOLBELT, GAME_WORN_TASKS, COINS, COIN_BILLIONS, ITEM_REVIEW_LIMIT, matchGameItems } from './integrations/game-items.mjs';
import { fields, validatePluginReport, pluginProposal, matchPluginAchievements, ACHIEVEMENT_REVIEW_LIMIT } from './integrations/game-plugin.mjs';
import { pluginTaskRows, pluginTaskList, pluginTaskFrom, pluginDoneRows, pluginDoneList, pluginDoneLocations, rememberActiveLocations, PLUGIN_DONE_AGE_MS, pluginRollSummary } from './game-plugin-tasks.mjs';
import { createPluginProgressSource } from './integrations/progress-sources.mjs';
import { createGameCoordinates } from './core/game-coords.mjs';
import { partnerConnections } from './core/rules.mjs';

const fail = (status, message) => Object.assign(new Error(message), { status });
const LIFETIME = 10 * 60 * 1000;
// Status also describes the block of map squares centred on the player (2 each way: 5x5).
const NEARBY_RADIUS = 2;
const COMPLETED_SNAPSHOT_LIMIT = 8;
const HANDLED_RETRY_INTERVAL = 60 * 1000;
const ITEM_RETENTION_NOTICE = 'Some catch-up item evidence could not be retained. The journal remains unacknowledged and queued in the game plugin. Item evidence stores hold at most 500 distinct IDs per world. If a store is full, ask the server operator to export and review retained evidence before clearing space. Live progress continues independently.';
const positionGameId = latest => latest ? String(latest.position.x * 256 + latest.position.z) : null;
function selectItems(preview, selections) {
  if (!Array.isArray(selections) || selections.length > preview.items.length) throw fail(400, 'Choose item tasks from this review.');
  const tasks = new Set();
  return selections.map(selection => {
    fields(selection, ['taskId'], 'item selection');
    const row = preview.items.find(row => row.taskId === selection.taskId);
    if (!row || tasks.has(row.taskId)) throw fail(400, 'Choose each reviewed item task once.');
    tasks.add(row.taskId);
    return itemCommand(row);
  });
}
const itemCommand = row => ({ taskId: row.taskId, title: row.gameName, gameItemId: row.gameItemId, evidence: row.evidence, seen: row.seen });
const PLUGIN_ROUTES = new Map([['/api/plugin/v1/report', 'POST'], ['/api/plugin/v1/status', 'GET'], ['/api/plugin/v1/tasks', 'GET']]);

/** Positions, assemblies and proposals are ephemeral. Ticks use store.command. */
export async function openGamePlugin({ dataDir, store, world, registry, questMapping, bodyJSON, json,
  serializeMutation, checkRequestOrigin, unauthenticated = () => {}, notify = () => {}, onActivity = () => {}, clock = Date.now, savedTasks = () => null, peekPrediction = () => null, taskCatalogue = () => [], itemsBetaAsLive = false, liveWorldReports = false, log = console.warn, indexKey, removeKey, authorizeKey, loginSuspended = () => false, pickerLimits, pickerId }) {
  const progressSource = createPluginProgressSource({ clock });
  // The plugin's world flag is a player checkbox; the server has no other signal.
  // Until the operator says the plugin is approved for live worlds, every report
  // is beta-world data. Journal events keep their stored identity; evidence
  // observed on "live" is routed as beta while held (see slotOf).
  const held = !liveWorldReports;
  const holdReport = report => held && report?.world ? { ...report, world: { ...report.world, beta: true } } : report;
  // The pending label for an incoming journal event; it matches the held ledger.
  const journalLabel = label => held ? label === 'live' ? 'beta' : label : itemsBetaAsLive && label === 'beta' ? 'live' : label;
  const coordinates = createGameCoordinates(world);
  const diaryDefinitions = world.definitions?.challenges?.Diary;
  const gameId = id => coordinates.pickerChunkToGameId(id);
  const keys = await openPluginKeys({ dataDir, clock, maxActiveKeysPerPlayer: pickerLimits?.config.pluginKeysPerCharacter });
  const handled = await openPluginAchievements({ dataDir, members: () => state().members, clock, log });
  let importedItems, importedRevision = -1;
  const importedEvidence = () => {
    const revision = store.getInfo().revision;
    if (revision !== importedRevision) {
      importedItems = importPluginItemEvidence(dataDir, store.getPluginItemEvidence ? store.getPluginItemEvidence() : state().provenance?.pluginItemEvidence);
      importedRevision = revision;
    }
    return importedItems;
  };
  const inherited = world => player => importedEvidence().players[player]?.records[world];
  const itemStore = await openPluginItems({ dataDir, members: () => state().members, clock, log, inherited: inherited('live') });
  const journalStores = new Map();
  for (const journalWorld of ['beta', 'unknown']) journalStores.set(journalWorld,
    await openPluginItems({ dataDir, members: () => state().members, clock, log, journalWorld, inherited: inherited(journalWorld) }));
  // Held: pending live journal events are stored as beta, so approval never promotes them.
  const journalCommits = await openPluginJournalCommits({ holdLive: held, dataDir, members: () => state().members, clock, log,
    inherited: player => importedEvidence().players[player]?.commits });
  const itemRetentionIssues = new Map();
  // Non-live containers remain ephemeral; acknowledged journals are durable and separate.
  const itemMemory = new Map(), itemAcks = new Map(), itemHandled = new Map();
  // One unfinished bank set per player and the last complete one.
  const bankAssemblies = new Map(), bankAcks = new Map();
  let itemTasks;
  const positions = new Map(), pending = new Map(), sequences = new Map(), buckets = new Map(), diagnostics = new Map();
  const assemblies = new Map(), completedSnapshots = new Map(), achievementSummaries = new Map();
  const testingModes = new Map();
  // Only unacknowledged testing deliveries need retry protection. No facts or
  // permanent replay history: successful acknowledgements retire these entries.
  // One boundary per journal, plus a null-key mark for journal-less reports.
  const pendingTestingReports = new Map();
  let testingModesDirty = true, pendingRestore;
  const retainedReviewRestores = new Set();
  const testing = player => store.getPluginTestingMode?.(player) ?? false;
  function clearTestingCaches(player, restored = false) {
    // No assembly, proposal, source cache or container may cross this boundary.
    for (const cache of [pending, completedSnapshots, achievementSummaries, itemMemory]) cache.delete(player);
    // Dropped multipart sets contain counters only. Preserve their delivery
    // positions across toggles so the plugin can finish and discard the set.
    if (restored || !assemblies.get(player)?.dropped) assemblies.delete(player);
    if (restored || !bankAssemblies.get(player)?.dropped) bankAssemblies.delete(player);
    if (restored) { itemAcks.delete(player); bankAcks.delete(player); }
    progressSource.clear(player);
  }
  function refreshTestingModes() {
    if (!testingModesDirty) return;
    // Snapshot metadata owns only IDs; never materialize its calculation state.
    const members = new Set(store.getCalculationSnapshot().members.map(owner => owner.id));
    const restored = pendingRestore === null ? members : pendingRestore;
    for (const player of testingModes.keys()) if (!members.has(player)) {
      clearTestingCaches(player, true); testingModes.delete(player); pendingTestingReports.delete(player);
    }
    for (const player of members) {
      const enabled = testing(player), previous = testingModes.get(player);
      testingModes.set(player, enabled);
      if (restored?.has(player)) retainedReviewRestores.add(player);
      // A restore boundary also clears caches when several restores return to
      // the original mode before the next plugin use.
      if (restored?.has(player) || previous !== undefined && previous !== enabled) clearTestingCaches(player, restored?.has(player));
    }
    testingModesDirty = false; pendingRestore = undefined;
  }
  function refreshRetainedReviews() {
    if (!retainedReviewRestores.size) return;
    const restored = [...retainedReviewRestores]; retainedReviewRestores.clear();
    rebuildRetainedReviews(restored);
  }
  const pendingHandled = new Map();
  let handledFlush, handledRetryAt = 0, handledFailure = false, closePromise;
  let statusRevision = -1; const statuses = new Map(); let closed = false, warming = false;
  // Last saved task list per plugin player. The bytes are the server's own saved
  // play result, so a fresh list costs no extra memory; after a tick clears the
  // saved results, this reference keeps the list readable until the next load.
  const retainedTasks = new Map(), taskRows = new Map(), activeLocations = new Map();
  function state() {
    const snapshot = store.getCalculationSnapshot();
    return snapshot.readState ?? snapshot.state;
  }
  function claimState() { return store.getTaskClaimReadState?.() ?? store.getTaskClaimState?.() ?? state(); }
  function member(player) {
    const owner = state().members.find(owner => owner.id === player);
    if (!owner) throw fail(403, 'This player is no longer available.'); return owner;
  }
  function rate(id) {
    const at = clock(); let entry = buckets.get(id);
    if (!entry || at >= entry.until) { entry = { until: at + 1000, count: 0 }; buckets.set(id, entry); }
    if (++entry.count > 4) throw Object.assign(fail(429, 'The game plugin can make four requests per second per key.'), { retryAfter: 1 });
  }
  function authorize(identity, player) {
    if (!identity || identity.readOnly || !identity.admin && (!identity.memberId || identity.memberId !== player)) throw fail(403, 'Choose your own player for the game plugin.');
    member(player);
  }
  function liveReview(player) {
    // One bounded proposal per player waits for explicit review. The plugin
    // sends progress only when it changes, so position expiry must not lose it.
    return pending.get(player) ?? null;
  }
  function achievementStatus(player) {
    const assembly = assemblies.get(player);
    return assembly ? { snapshot: assembly.snapshot, received: assembly.received, parts: assembly.parts } : null;
  }
  function rememberTestingReport(player, report) {
    if (!report) return;
    const value = report.items, id = value?.journal.id ?? null;
    const waiting = pendingTestingReports.get(player) ?? new Map();
    waiting.set(id, Math.max(waiting.get(id) ?? 0, value?.journal.events.at(-1)?.[0] ?? 0));
    pendingTestingReports.set(player, waiting);
  }
  function retryingTestingReport(player, report) {
    return pendingTestingReports.get(player)?.has(report.items?.journal.id ?? null);
  }
  function acknowledgeTestingReport(player, ack, report) {
    if (!report) return;
    const waiting = pendingTestingReports.get(player), id = report.items?.journal.id ?? null;
    if (!waiting?.has(id)) return;
    if (id === null || ack?.id === id && ack.event >= waiting.get(id)) waiting.delete(id);
    if (!waiting.size) pendingTestingReports.delete(player);
  }
  async function dropTestingReport(player, report, boundary) {
    if (report.items) {
      const value = report.items, ledger = journalCommits.get(player);
      const event = boundary ?? value.journal.events.at(-1)?.[0] ?? 0;
      let next;
      try {
        next = mergeJournalCommits(ledger, { journals: [{ id: value.journal.id, committed: event, pending: [] }] });
        // Delivery bookkeeping only: no journal names, items or environments.
        if (JSON.stringify(next) !== JSON.stringify(ledger)) await journalCommits.put(player, next);
      } catch { throw fail(503, 'Testing report acknowledgement could not be saved. The plugin must retry.'); }
      const entry = next.journals.find(entry => entry.id === value.journal.id);
      itemAcks.set(player, { snapshot: value.snapshot, journal: { id: value.journal.id, event: entry?.committed ?? event } });
    }
    for (const [part, cache] of [[report.achievements, assemblies], [report.bank, bankAssemblies]]) {
      if (!part) continue;
      let assembly = cache.get(player);
      if (assembly?.snapshot !== part.snapshot || assembly.parts !== part.parts || !assembly.dropped) {
        if (part.part !== 1) { cache.delete(player); continue; }
        assembly = { snapshot: part.snapshot, parts: part.parts, received: 0, dropped: true };
        cache.set(player, assembly);
      }
      if (part.part === assembly.received + 1) assembly.received++;
      if (part === report.bank && assembly.received === assembly.parts) {
        bankAcks.set(player, { snapshot: part.snapshot }); bankAssemblies.delete(player);
      }
    }
  }
  function isHandled(player, id) { return handled.has(player, id) || pendingHandled.get(player)?.has(id) || store.isPluginHandled?.(player, 'achievements', id); }
  function flushHandled(force = false) {
    if (handledFlush) return handledFlush;
    if (!pendingHandled.size || !force && (closed || clock() < handledRetryAt)) return Promise.resolve();
    handledFlush = (async () => {
      try {
        for (const [player, waiting] of pendingHandled) {
          // New reports may add IDs while this write is in flight. Remove only
          // the attempted IDs; the remaining ones need their own durable write.
          while (waiting.size) {
            const ids = [...waiting];
            await handled.add(player, ids);
            for (const id of ids) waiting.delete(id);
          }
          pendingHandled.delete(player);
        }
        handledRetryAt = 0; handledFailure = false;
      } catch {
        handledRetryAt = clock() + HANDLED_RETRY_INTERVAL;
        if (!handledFailure) log('Could not save handled plugin achievement IDs; keeping them in memory and retrying in the background.');
        handledFailure = true;
      }
    })().finally(() => { handledFlush = undefined; });
    return handledFlush;
  }
  function rememberHandled(player, ids) {
    const waiting = pendingHandled.get(player) ?? new Set();
    for (const id of ids) waiting.add(id);
    if (!waiting.size) return;
    // Pending IDs count as handled even if the sidecar stays unavailable. A late
    // successful command after close must not reject because storage is closed.
    pendingHandled.set(player, waiting);
    void flushHandled();
  }
  function achievementReview(player, report, rows) {
    const prior = liveReview(player)?.report;
    // Keep other progress waiting for review. Every completed set replaces only
    // its own achievement section and invalidates the old review token.
    if (!rows.length && prior?.skills === undefined && prior?.quests === undefined && !prior?.itemReview?.length
      && !prior?.unmappedItems?.length && !itemRetentionIssues.has(player)) { pending.delete(player); return; }
    const hasProgress = prior?.skills !== undefined || prior?.quests !== undefined;
    pending.set(player, { report: { ...prior, sentAt: report.sentAt, world: hasProgress ? prior.world : report.world,
      achievementReview: rows.slice(0, ACHIEVEMENT_REVIEW_LIMIT), achievementsMore: Math.max(0, rows.length - ACHIEVEMENT_REVIEW_LIMIT) }, proposal: null });
  }
  async function receiveAchievements(player, report) {
    const part = report.achievements;
    let assembly = assemblies.get(player);
    const cachedWorld = completedSnapshots.get(player)?.get(part.snapshot);
    if (cachedWorld && (cachedWorld === 'live' || report.world?.beta !== false)) {
      // The plugin resumes from status only when it describes its own snapshot.
      assemblies.set(player, { snapshot: part.snapshot, received: part.parts, parts: part.parts,
        live: cachedWorld === 'live', beta: cachedWorld === 'beta' });
      return;
    }
    if (assembly?.snapshot === part.snapshot && assembly.parts === part.parts && part.part <= assembly.received) return;
    if (part.part === 1) {
      assembly = { snapshot: part.snapshot, received: 0, parts: part.parts, complete: [], live: true, beta: false };
      assemblies.set(player, assembly);
    }
    if (!assembly || assembly.snapshot !== part.snapshot || assembly.parts !== part.parts || part.part !== assembly.received + 1) return;
    assembly.complete.push(...part.complete); assembly.received++;
    assembly.live &&= report.world?.beta === false;
    if (report.world?.beta === true) assembly.betaWorld = report.world;
    assembly.beta ||= report.world?.beta === true;
    if (assembly.received !== assembly.parts) return;
    const matches = matchPluginAchievements(state(), player, assembly.complete, diaryDefinitions);
    // Release rows after matching. Durable handled IDs make evicting old
    // snapshots safe: this small cache only acknowledges recent replays quickly.
    assembly.complete = [];
    const previous = achievementSummaries.get(player);
    const summary = { completeCount: matches.completeCount, matchedTaskCount: matches.matchedTaskCount, unmatchedCount: matches.unmatchedCount,
      lastTickedCount: previous?.lastTickedCount ?? 0, lastTickedAt: previous?.lastTickedAt ?? null };
    const world = assembly.live ? 'live' : assembly.beta ? 'beta' : 'unknown';
    const candidates = matches.candidates.filter(row => !isHandled(player, row.achievementId));
    const review = matches.unclear.filter(row => !isHandled(player, row.achievementId));
    let appliedIds = [];
    if (assembly.live && candidates.length) {
      const achievements = [...new Map(candidates.map(row => [row.candidates[0].taskId,
        { taskId: row.candidates[0].taskId, title: row.title, achievementId: row.achievementId }])).values()];
      try {
        // Already inside the server's mutation queue. This is the same checked
        // command path as review Apply, one History/Undo entry for the batch.
        await store.command({ type: 'apply-game-progress', memberId: player, fetchedAt: report.sentAt, skills: [], quests: [], achievements }, store.getInfo().revision,
          { pluginHandled: { achievements: candidates.map(row => row.achievementId), items: [] } });
        appliedIds = candidates.map(row => row.achievementId);
        summary.lastTickedCount = achievements.length; summary.lastTickedAt = new Date(clock()).toISOString();
      } catch {
        // A failed write must not reject the report or lose the candidates.
        review.push(...candidates.map(row => ({ ...row, reason: 'retry' })));
      }
    } else review.push(...candidates.map(row => ({ ...row, reason: assembly.beta ? 'beta' : 'world-unknown' })));
    const seen = completedSnapshots.get(player) ?? new Map(); seen.set(part.snapshot, world);
    while (seen.size > COMPLETED_SNAPSHOT_LIMIT) seen.delete(seen.keys().next().value);
    completedSnapshots.set(player, seen);
    achievementSummaries.set(player, summary);
    achievementReview(player, { ...report, world: assembly.live ? report.world : assembly.betaWorld }, review.map(row => ({ ...row, world })));
    if (appliedIds.length) rememberHandled(player, appliedIds);
  }
  function itemTask(id) {
    // Only goal and Wear rows named by the reviewed table can ever be proposed.
    if (!itemTasks) {
      const goals = new Set([...GAME_ITEMS.values()].map(item => item.goalId));
      itemTasks = new Map([...taskCatalogue()].filter(row => row && (goals.has(row.id) || GAME_WORN_TASKS.has(row.id))).map(row => [row.id, { id: row.id, label: row.label }]));
    }
    return state().tasks.find(task => task.id === id) ?? itemTasks.get(id) ?? null;
  }
  function itemReview(player, report, result) {
    const prior = liveReview(player)?.report;
    if (!result.rows.length && !result.unmapped.length && !itemRetentionIssues.has(player) && prior?.skills === undefined && prior?.quests === undefined && !prior?.achievementReview?.length) { pending.delete(player); return; }
    const hasProgress = prior?.skills !== undefined || prior?.quests !== undefined;
    pending.set(player, { report: { ...prior, sentAt: report.sentAt, world: hasProgress ? prior.world : report.world, itemReview: result.rows,
      itemsMore: result.more, unmappedItems: result.unmapped, unmappedItemsMore: result.unmappedMore,
      itemRetentionIssue: itemRetentionIssues.get(player) ?? null }, proposal: null });
  }
  // itemsBetaAsLive is for a synthetic scratch save only: beta items then tick it as live ones would.
  const itemWorld = report => report.world?.beta === false || itemsBetaAsLive && report.world?.beta === true ? 'live' : report.world?.beta === true ? 'beta' : 'unknown';
  // Delivery-world records keep the single-slot lifecycle reports always had: a beta or
  // unknown report replaces the other's memory. Journal records have separate durable stores.
  function itemRecord(player, world) {
    const memory = itemMemory.get(player);
    return world === 'live' ? itemStore.get(player) : memory?.world === world ? structuredClone(memory.record) : null;
  }
  const journalRecords = player => [...journalStores].map(([world, store]) => ({ record: store.get(player), world })).filter(row => row.record);
  // Live records are saved; beta and unknown ones stay in memory. False when the write failed.
  async function keepItemRecord(player, world, record) {
    if (world !== 'live') { itemMemory.set(player, { world, record }); return true; }
    try { await itemStore.put(player, record); return true; }
    catch { log('Could not save plugin item evidence; the plugin will send it again.'); return false; }
  }
  // Journal entries also retain unmapped IDs: acknowledgement must not discard their evidence.
  function addEvidence(record, entries, now, fresh, journal = false) {
    let changed = false;
    const unmapped = new Map();
    for (const [id, name, worn] of entries) {
      const item = GAME_ITEMS.get(id);
      if (!item) { if (name && !unmapped.has(id)) unmapped.set(id, name); if (!journal) continue; }
      const key = String(id);
      if (!record.items[key]) { record.items[key] = { name: name ?? item.name, ownedAt: now, wornAt: null, first: fresh }; changed = true; }
      if (worn && !item?.noted && !record.items[key].wornAt) { record.items[key].wornAt = now; changed = true; }
    }
    return { changed, unmapped: [...unmapped].map(([gameItemId, name]) => ({ gameItemId, name })) };
  }
  function itemMatches(player, record, world, unmapped, others = [], autoTick = true) {
    const owner = member(player), dismissed = itemHandled.get(player), live = itemStore.get(player);
    const retained = [...(live ? [{ record: live, world: 'live' }] : []), ...journalRecords(player)];
    const handledByWorld = new Map(retained.map(({ record, world }) => [world, new Set(record.handled)]));
    const explicit = handledByWorld.get('live');
    if (unmapped !== null) {
      const records = [record, ...others.map(row => row.record), ...retained.map(row => row.record)];
      const retainedHandled = new Set(records.flatMap(record => record.handled));
      const retainedUnmapped = records
        .flatMap(record => Object.entries(record.items).filter(([id]) => !GAME_ITEMS.has(Number(id)))
          .map(([id, fact]) => ({ gameItemId: Number(id), name: fact.name })));
      unmapped = [...new Map([...unmapped, ...retainedUnmapped].map(row => [row.gameItemId, row])).values()]
        .filter(row => !dismissed?.has(`unmapped:${row.gameItemId}`) && !retainedHandled.has(`unmapped:${row.gameItemId}`));
    }
    // Prefer live rows when several environments support the same task. Match all
    // records before publishing one review, so queued evidence cannot hide containers.
    // Retained journal records join every review (items and bank) until handled.
    const results = [{ record, world }, ...others, ...retained.filter(row => row.world !== 'live')].sort((a, b) =>
      ['live', 'beta', 'unknown'].indexOf(a.world) - ['live', 'beta', 'unknown'].indexOf(b.world)).map(({ record, world }) =>
      matchGameItems({ evidence: new Map(Object.entries(record.items).map(([id, fact]) => [Number(id), fact])),
        task: itemTask, completed: new Set(owner.completedTasks), world,
        // Held: live evidence retained from before the hold, or imported, is review only.
        // A synthetic scratch save that ticks beta items keeps doing so.
        autoTick: autoTick && world === 'live' && !testing(player) && (!held || itemsBetaAsLive),
        // Fresh container and bank records do not carry retained decisions.
        // Literal handled IDs and committed automatic decisions remain authoritative.
        handled: id => record.handled.includes(id) || !!handledByWorld.get(world)?.has(id) || !!dismissed?.has(id)
          || !!explicit?.has(`~plugin-review:${id}`) || !!store.isPluginHandled?.(player, 'items', id), unmapped: unmapped ?? [] }));
    const ticks = results.flatMap(result => result.ticks), tickIds = new Set(ticks.map(row => row.taskId));
    const unique = new Map();
    for (const row of results.flatMap(result => result.rows)) if (!tickIds.has(row.taskId) && !unique.has(row.taskId)) unique.set(row.taskId, row);
    const rows = [...unique.values()];
    const result = { ...results[0], ticks, rows: rows.slice(0, ITEM_REVIEW_LIMIT),
      more: results.reduce((sum, result) => sum + result.more, 0) + Math.max(0, rows.length - ITEM_REVIEW_LIMIT) };
    // null keeps the unmapped list from the last items report.
    if (unmapped === null) { const prior = liveReview(player)?.report; result.unmapped = prior?.unmappedItems ?? []; result.unmappedMore = prior?.unmappedItemsMore ?? 0; }
    return result;
  }
  async function matchItems(player, report, record, world, unmapped, others = []) {
    const result = itemMatches(player, record, world, unmapped, others);
    if (result.ticks.length) {
      try {
        // Live owned items tick their BiS goals. Already inside the server's mutation queue: the
        // same checked command as review Apply, one History/Undo entry for the batch.
        await store.command({ type: 'apply-game-progress', memberId: player, fetchedAt: report.sentAt, skills: [], quests: [], achievements: [],
          items: result.ticks.map(itemCommand) }, store.getInfo().revision,
          { pluginHandled: { achievements: [], items: result.ticks.map(row => row.taskId) } });
        // Handled, so a later Undo or untick isn't ticked again by the next report.
        await rememberItemsHandled(player, result.ticks);
      } catch {
        // A failed write must not reject the report or lose the matches.
        result.rows = [...result.ticks, ...result.rows].slice(0, ITEM_REVIEW_LIMIT);
      }
    }
    itemReview(player, report, result);
  }
  const coinCount = (rows, billions = false) => (rows ?? []).reduce((sum, [, id, count]) => sum + (id === COINS ? count : billions && id === COIN_BILLIONS ? count * 1e9 : 0), 0);
  async function receiveItems(player, report, includeContainers = true) {
    const value = report.items, now = new Date(clock()).toISOString(), world = itemWorld(report);
    const saved = itemRecord(player, world);
    let ledger = journalCommits.get(player);
    const committed = () => journalCommits.get(player).journals.find(entry => entry.id === value.journal.id)?.committed;
    const ack = { snapshot: value.snapshot, journal: committed() === undefined ? itemAcks.get(player)?.journal ?? null : { id: value.journal.id, event: committed() } };
    // The first look needs both containers; until then only the snapshot is acknowledged.
    if (includeContainers && !saved && (value.worn === null || value.backpack === null)) { itemAcks.set(player, ack); return; }
    // Remember every unresolved event before any processing watermark can advance.
    // A delayed subset after restart must still cover this durable pending prefix.
    let intentSaved = false, intentValidated = false;
    let events = ledger.journals.flatMap(entry => entry.pending);
    try {
      const next = mergeJournalCommits(ledger, { journals: [{ id: value.journal.id, committed: 0,
        pending: value.journal.events.map(event => [event[0], event[1], event[2], journalLabel(event[3] ?? 'unknown')]) }] });
      intentValidated = true;
      // A failed write can still retain valid live evidence independently. A
      // conflicting retry must never replace the original event's provenance.
      events = next.journals.flatMap(entry => entry.pending);
      if (JSON.stringify(next) !== JSON.stringify(ledger)) await journalCommits.put(player, next);
      ledger = next; intentSaved = true;
    } catch { log('Could not save the pending item journal; its prefix remains unacknowledged.'); }
    // A full ledger can drain its already durable work before accepting another
    // event or journal identity. The rejected incoming suffix remains retryable.
    let retained = intentSaved || !intentValidated;
    const entries = includeContainers ? [...(value.worn ?? []).map(([, id, , name]) => [id, name, true]), ...(value.backpack ?? []).map(([, id, , name]) => [id, name, false])] : [];
    // Toolbelt evidence goes after the delivery world's journal events, as before: the
    // first entry for an item names it, so a reported journal name wins over the tool name.
    const tools = [];
    for (const [name, level] of includeContainers ? value.toolbelt ?? [] : []) {
      const id = GAME_TOOLBELT.get(`${name}=${level}`);
      if (id !== undefined) tools.push([id, null, false]);
    }
    // Containers describe the delivery world. Legacy journal triples cannot prove
    // their observation world, so retain them as unknown catch-up evidence. Qualified
    // events carry their observation environment, whatever world delivers them.
    const slotOf = event => {
      if (event.length < 4) return 'unknown';
      // While held, live observations (including unacknowledged ones saved
      // before the hold) are beta evidence; a scratch save then treats beta as live.
      const observed = held && event[3] === 'live' ? 'beta' : event[3];
      const scope = itemsBetaAsLive && observed === 'beta' ? 'live' : observed;
      return scope === 'live' ? world === 'live' ? 'delivery' : 'live' : scope;
    };
    // Persist the live record first. Partial writes remain safe for a full-prefix retry.
    const slots = [...new Set([world === 'live' ? 'delivery' : 'live', 'delivery', 'beta', 'unknown'])]
      .filter(slot => slot === 'delivery' || events.some(event => slotOf(event) === slot));
    const records = new Map(), unmapped = new Map();
    for (const slot of slots) {
      const scope = slot === 'delivery' ? world : slot;
      const prior = slot === 'delivery' ? saved : slot === 'live' ? itemRecord(player, 'live') : journalStores.get(slot).get(player);
      const record = prior ?? { baselineAt: now, items: {}, handled: [], journal: null };
      const after = record.journal?.id === value.journal.id ? record.journal.event : 0;
      const scoped = slot === 'delivery' ? [...entries] : [];
      const added = addEvidence(record, scoped, now, !prior);
      const scopedEvents = events.filter(event => slotOf(event) === slot).map(event => [event[1], event[2], true]);
      const journalAdded = addEvidence(record, scopedEvents, now, !prior, true);
      const toolsAdded = addEvidence(record, slot === 'delivery' ? tools : [], now, !prior);
      added.changed ||= journalAdded.changed || toolsAdded.changed;
      added.unmapped.push(...journalAdded.unmapped);
      for (const row of added.unmapped) if (!unmapped.has(row.gameItemId)) unmapped.set(row.gameItemId, row);
      const accepted = ledger.journals.find(entry => entry.id === value.journal.id);
      const last = Math.max(after, accepted?.pending.at(-1)?.[0] ?? accepted?.committed ?? 0);
      const journalChanged = record.journal?.id !== value.journal.id || last > after;
      record.journal = { id: value.journal.id, event: last };
      if (slot === 'beta' || slot === 'unknown') {
        if (!prior || added.changed || journalChanged) {
          try { await journalStores.get(slot).put(player, record); }
          catch { log('Could not save plugin journal evidence; the plugin will send it again.'); retained = false; continue; }
        }
      }
      // Every affected durable store must succeed before acknowledging the prefix.
      else if ((!prior || added.changed || journalChanged) && !await keepItemRecord(player, scope, record)) { retained = false; continue; }
      records.set(slot, { record, world: scope });
    }
    if (retained) {
      try {
        const next = { journals: ledger.journals.map(entry => ({ ...entry,
          committed: Math.max(entry.committed, entry.pending.at(-1)?.[0] ?? 0), pending: [] })) };
        if (JSON.stringify(next) !== JSON.stringify(ledger)) await journalCommits.put(player, next);
      } catch { retained = false; log('Could not commit the item journal acknowledgement; the plugin will retry.'); }
    }
    if (retained && intentSaved) itemRetentionIssues.delete(player);
    else itemRetentionIssues.set(player, ITEM_RETENTION_NOTICE);
    itemAcks.set(player, { snapshot: value.snapshot, journal: committed() === undefined ? ack.journal : { id: value.journal.id, event: committed() } });
    const record = records.get('delivery')?.record ?? saved ?? { items: {}, handled: [], journal: null };
    // Journal records reach the review through journalRecords; only a live record joins here.
    // Successful live writes are processed even when another scope or the commit fails.
    const live = world !== 'live' ? itemRecord(player, 'live') : null;
    await matchItems(player, report, record, world, [...unmapped.values()], live ? [{ record: live, world: 'live' }] : []);
  }
  // Bank parts arrive in order, part 1 first; a new part 1 replaces an unfinished set. Status
  // acknowledges the last complete snapshot only.
  async function receiveBank(player, report) {
    // A held set sent again in full is the bank seen open again: it only moves "bank as of" on.
    const part = report.bank, world = itemWorld(report);
    let assembly = bankAssemblies.get(player);
    if (part.part === 1) { assembly = { snapshot: part.snapshot, parts: part.parts, received: 0, rows: [], world }; bankAssemblies.set(player, assembly); }
    if (!assembly || assembly.snapshot !== part.snapshot || assembly.parts !== part.parts || assembly.world !== world || part.part !== assembly.received + 1) return;
    assembly.rows.push(...part.rows); assembly.received++;
    if (assembly.received !== assembly.parts) return;
    bankAssemblies.delete(player);
    const now = new Date(clock()).toISOString(), seenAt = new Date(Date.parse(report.sentAt) - part.age * 1000).toISOString();
    const saved = itemRecord(player, world), record = saved ?? { baselineAt: now, items: {}, handled: [], journal: null };
    // Bank rows carry no names, so unmapped bank items aren't listed for review.
    addEvidence(record, assembly.rows.map(([id]) => [id, null, false]), now, !saved);
    // Held reports record no coins, including on a scratch save: the earlier count stays.
    const coins = held ? saved?.bank?.coins ?? 0 : Math.min(1e12, coinCount(assembly.rows.map(([id, count]) => [0, id, count])));
    record.bank = { snapshot: part.snapshot, seenAt, coins };
    if (!await keepItemRecord(player, world, record)) return;
    bankAcks.set(player, { snapshot: part.snapshot, world, seenAt });
    // Held: retained live evidence stays in the review (review only) instead of being hidden.
    const live = held && world !== 'live' ? itemRecord(player, 'live') : null;
    await matchItems(player, report, record, world, null, live ? [{ record: live, world: 'live' }] : []);
  }
  async function rememberItemsHandled(player, rows, unmapped = []) {
    const dismissed = itemHandled.get(player) ?? new Set();
    for (const row of rows) dismissed.add(row.taskId);
    for (const row of unmapped) dismissed.add(`unmapped:${row.gameItemId}`);
    if (dismissed.size) itemHandled.set(player, dismissed);
    const live = rows.filter(row => row.world === 'live').map(row => row.taskId);
    const record = live.length ? itemStore.get(player) : null;
    if (!record) return;
    record.handled = [...new Set([...record.handled, ...live])].sort().slice(-2000);
    // The in-memory set still hides these rows if the write fails.
    try { await itemStore.put(player, record); } catch { log('Could not save handled plugin item tasks; keeping them in memory.'); }
  }
  function status(player) {
    const owner = member(player), revision = store.getInfo().revision;
    if (revision !== statusRevision) { statuses.clear(); rollSummaries = new WeakMap(); statusRevision = revision; }
    const pool = store.peekRollPool(player);
    // Nobody may have the picker page open. Warm the pool after this response, outside the
    // mutation queue, so a later status can say "can be picked next".
    if (!pool) warmRollPool(player);
    if (!statuses.has(player)) {
      const shared = registry.resolve(state().rules)['access.shared'];
      const base = id => id.split('-')[0], others = state().members.filter(other => other.id !== player);
      const own = new Set(owner.unlocked.map(base)), partner = shared ? new Set(others.flatMap(other => other.unlocked).map(base)) : new Set();
      // Reuse the picker's map travel projection once per player/save revision,
      // independently of late roll-pool fills. Missing topology cannot prove shared access.
      const connected = partner.size && world.sectionTopology ? partnerConnections(world, state(), player, registry).bases : [];
      statuses.set(player, { unlocked: new Set([...own, ...connected]),
        // Shared access only: who unlocked each chunk, so the game can mark a partner's chunks.
        own, partner, count: owner.unlocked.length });
    }
    const cached = statuses.get(player), latest = positions.get(player);
    if (!cached.available || cached.pool !== pool) {
      cached.pool = pool;
      cached.available = new Set([...(pool?.eligible ?? []).map(row => row.id), ...(owner.pendingRoll ?? []), ...(owner.selected ?? [])].map(id => id.split('-')[0]));
    }
    const position = latest && clock() - Date.parse(latest.seenAt) < LIFETIME ? latest : null;
    const chunkId = position?.chunkId ?? null, chunk = chunkId === null ? null : world.chunks.get(chunkId);
    // Set lookups only: the same cached sets answer the current chunk and its neighbours.
    const stateOf = id => cached.unlocked.has(id) ? 'unlocked' : cached.partner.has(id) ? 'locked' : !world.chunks.get(id) ? 'unknown' : cached.available.has(id) ? 'available' : 'locked';
    let nearby = null;
    if (position) {
      nearby = [];
      const { x, z } = position.position;
      for (let dz = -NEARBY_RADIUS; dz <= NEARBY_RADIUS; dz++) for (let dx = -NEARBY_RADIUS; dx <= NEARBY_RADIUS; dx++) {
        const nx = x + dx, nz = z + dz;
        if (nx < 0 || nx > 199 || nz < 0 || nz > 199) continue;
        // Lua decodes chunkId into map squares for shading. Lookup ownership in
        // picker space, but leave the row at the reported game's coordinates.
        const id = coordinates.gameSquareToPickerChunk(nx, nz), row = { chunkId: String(nx * 256 + nz), state: stateOf(id) };
        if (cached.partner.size && (cached.own.has(id) || cached.partner.has(id))) row.by = !cached.partner.has(id) ? 'me' : cached.own.has(id) ? 'both' : 'partner';
        nearby.push(row);
      }
    }
    return { v: 1, accepts: ['achievements', 'items', 'item-journal-world', 'toolbelt', 'pouch', 'bank'], achievements: achievementStatus(player), items: itemAcks.get(player) ?? null, bank: bankStatus(player), player: { id: player, name: owner.name }, chunkId: positionGameId(position), chunkName: chunk?.name ?? null,
      state: !position ? 'unknown' : stateOf(chunkId),
      activeTaskCount: taskRows.get(player)?.revision === revision && !taskRows.get(player).stale ? taskRows.get(player).rows.length : null, unlockedChunkCount: cached.count, pendingProgress: !!liveReview(player), seenAt: position?.seenAt ?? null, nearby,
      pickableCount: pool ? pool.eligible.length : null,
      pendingRoll: (owner.pendingRoll ?? []).map(id => ({ chunkId: gameId(id), chunkName: world.chunks.get(id.split('-')[0])?.name ?? null, summary: rollSummary(player, id) })),
      rollChoice: !!(owner.preferences?.roll2 ?? state().legacy?.maps?.[owner.sourceMapId]?.settings?.roll2 ?? true),
      partners: partners(player) };
  }
  // Cache only compact summaries; a late prediction can fill the same revision.
  let rollSummaries = new WeakMap();
  function rollSummary(player, id) {
    const prediction = peekPrediction(player, id);
    if (!prediction) return null;
    let summaries = rollSummaries.get(prediction);
    if (!summaries) { summaries = new Map(); rollSummaries.set(prediction, summaries); }
    if (summaries.has(id)) return summaries.get(id);
    const summary = pluginRollSummary(prediction, world.definitions?.chunks?.[id]);
    summaries.set(id, summary);
    return summary;
  }
  function warmRollPool(player) {
    if (!store.peekRollPool(player) && store.rollPool && !warming) {
      warming = true;
      setTimeout(() => { warming = false; if (!closed) try { store.rollPool(player); } catch {} }, 0).unref?.();
    }
  }
  // The last complete bank this picker holds; after a restart, the saved live one.
  function bankStatus(player) {
    const snapshot = bankAcks.get(player)?.snapshot ?? itemStore.get(player)?.bank?.snapshot;
    return snapshot ? { snapshot } : null;
  }
  function bankSeenAt(player) { return bankAcks.get(player)?.seenAt ?? itemStore.get(player)?.bank?.seenAt ?? null; }
  function hasActiveKey(player) { return keys.list(player).some(record => !record.revoked); }
  // Reads the saved task list only. A missing list is reported, never calculated.
  function tasks(player, from) {
    member(player);
    const revision = store.getInfo().revision, fresh = savedTasks(player);
    if (fresh?.bytes) retainedTasks.set(player, fresh.bytes);
    const current = fresh?.bytes && fresh.revision === revision, bytes = current ? fresh.bytes : retainedTasks.get(player);
    const latest = positions.get(player), position = latest && clock() - Date.parse(latest.seenAt) < LIFETIME ? latest : null;
    const chunkId = position?.chunkId ?? null;
    if (!bytes) return { ...pluginTaskList({ rows: null, chunkId, stateRevision: revision, stale: false }), chunkId: positionGameId(position),
      done: pluginDoneList({ chunkId, now: clock() }) };
    let cached = taskRows.get(player);
    // The getter returns a stable live-history view immediately. Background archive
    // completion replaces that view, invalidating only the finished-row projection.
    const history = store.getTaskCompletionHistory?.(player, { since: clock() - PLUGIN_DONE_AGE_MS });
    let snapshot, result;
    if (cached?.bytes !== bytes || cached.revision !== revision) {
      snapshot = claimState();
      result = JSON.parse(bytes.toString('utf8'));
      const doneLocations = cached?.revision === revision ? cached.doneLocations : new Map();
      cached = { bytes, revision, stale: !current, doneLocations,
        rows: pluginTaskRows({ state: snapshot, result, registry, memberId: player, stale: !current }) };
      taskRows.set(player, cached);
      if (!activeLocations.has(player)) activeLocations.set(player, new Map());
      rememberActiveLocations({ memory: activeLocations.get(player), rows: cached.rows, state: snapshot, result, world });
    }
    if (!cached.doneRows || cached.history !== history) {
      cached.history = history;
      // Reparse only if the background ledger changed; do not keep a second
      // expanded copy of every saved task and the gameplay snapshot in memory.
      snapshot ??= claimState();
      result ??= JSON.parse(bytes.toString('utf8'));
      const rows = pluginDoneRows({ state: { ...snapshot, history: history ?? snapshot.history ?? [] },
        result, registry, memberId: player });
      cached.doneRows = pluginDoneLocations({ rows, state: snapshot, result, world, now: clock(), cache: cached.doneLocations,
        remembered: activeLocations.get(player) });
    }
    // Filter tasks in picker space, then keep the wire's current-chunk identity
    // consistent with status and the plugin's position/debounce checks.
    return { ...pluginTaskList({ rows: cached.rows, chunkId, stateRevision: revision, stale: cached.stale, from }), chunkId: positionGameId(position),
      done: pluginDoneList({ rows: cached.doneRows, chunkId, now: clock() }) };
  }
  // Other players' last reported chunks, from their own plugins. Never their exact tiles.
  function partners(player) {
    return state().members.filter(other => other.id !== player).map(other => {
      const latest = positions.get(other.id), fresh = latest && clock() - Date.parse(latest.seenAt) < LIFETIME;
      return { name: other.name, chunkId: fresh ? positionGameId(latest) : null, chunkName: fresh ? world.chunks.get(latest.chunkId)?.name ?? null : null,
        seenAt: fresh ? latest.seenAt : null };
    });
  }
  function credentialFor(request) {
    const credential = keys.authenticate(request);
    // Keys issued to a suspended login are refused but kept, in shared games too.
    const owner = keys.accountIdFor(request);
    if (owner && loginSuspended(owner)) throw fail(403, LOGIN_SUSPENDED);
    authorizeKey?.(request, credential.player);
    return credential;
  }
  // Startup and successful imports use the same synchronous projection. Imported
  // live evidence is reviewable too, but restoration never issues a tick command.
  function rebuildRetainedReviews(restoredMemberIds) {
    const members = new Set(state().members.map(owner => owner.id));
    for (const id of pending.keys()) if (!members.has(id)) pending.delete(id);
    // A member restore invalidates only that player's temporary dismissals.
    // Retained sidecars for the other players still describe the same evidence.
    const restored = new Set(restoredMemberIds ?? members);
    for (const id of itemHandled.keys()) if (!members.has(id) || restored.has(id)) itemHandled.delete(id);
    for (const id of itemRetentionIssues.keys()) if (!members.has(id) || restored.has(id)) itemRetentionIssues.delete(id);
    for (const player of restored) {
      if (!members.has(player)) continue;
      if (journalCommits.get(player).journals.some(entry => entry.pending.length)) itemRetentionIssues.set(player, ITEM_RETENTION_NOTICE);
      const live = itemStore.get(player);
      const result = itemMatches(player, { items: {}, handled: [] }, 'unknown', [], live ? [{ record: live, world: 'live' }] : [], false);
      itemReview(player, { sentAt: new Date(clock()).toISOString() }, result);
    }
  }
  rebuildRetainedReviews();
  refreshTestingModes();
  const unsubscribe = store.subscribe?.(event => {
    // Plugin metadata can be published without changing the gameplay revision.
    importedRevision = -1;
    if (closed) return;
    // Ordinary saves must not capture or materialize a calculation snapshot.
    testingModesDirty = true;
    if (event.restored) {
      pendingRestore = pendingRestore === null || event.restoredMemberIds === undefined ? null
        : new Set([...(pendingRestore ?? []), ...event.restoredMemberIds]);
      notify();
    }
    if (event.renamedMemberIds?.length) {
      if (pendingRestore === null) pendingRestore = new Set(state().members.map(owner => owner.id));
      for (const player of event.renamedMemberIds) {
        pendingRestore?.delete(player); retainedReviewRestores.delete(player);
        clearTestingCaches(player, true);
      }
    }
  });
  return {
    authenticate: credentialFor,
    async handle(request, response, { route, security, closed: serverClosed }) {
      if (!PLUGIN_ROUTES.has(route)) {
        // A prefixed explicit key cannot fall back to a cookie, even after revocation/restart.
        if (keys.isCredential(request)) { unauthenticated(security.rateKey); throw fail(401, 'Game plugin keys cannot open picker routes.'); }
        return false;
      }
      refreshTestingModes(); refreshRetainedReviews();
      let credential;
      try { credential = credentialFor(request); }
      catch (error) { if (error.status === 401) unauthenticated(security.rateKey); throw error; }
      member(credential.player);
      if (pickerLimits) pickerLimits.plugin(request, pickerId, credential.player); else rate(credential.id);
      if (request.method !== PLUGIN_ROUTES.get(route)) throw fail(405, 'Method not allowed.');
      // Only the task list takes a query: `from` pages through the whole active list.
      const search = new URL(request.url, 'http://localhost').search, from = route === '/api/plugin/v1/tasks' ? pluginTaskFrom(search) : search ? null : 0;
      if (from === null) throw fail(400, route === '/api/plugin/v1/tasks' ? 'The task list takes only a from row number.' : 'Game plugin routes take no query parameters.');
      if (request.method === 'GET' && (Number(request.headers['content-length']) > 0 || request.headers['transfer-encoding'])) {
        throw fail(Number(request.headers['content-length']) > 16384 ? 413 : 400, 'Plugin reads take no body.');
      }
      if (closed || serverClosed) throw fail(503, 'The picker is stopping.');
      // This exact authenticated boundary never reads browser credentials. Missing
      // Origin is allowed, including Funnel; supplied origins retain normal checks.
      if (request.headers.origin || request.headers['sec-fetch-site'] === 'cross-site') checkRequestOrigin(request, security);
      onActivity();
      if (route === '/api/plugin/v1/tasks') {
        // Outside the mutation queue: parsing a saved list must not delay commands.
        keys.touch(credential.id); await json(request, response, 200, tasks(credential.player, from)); return true;
      }
      // Parsing and the mutation queue both yield: a later off-toggle must not
      // promote a report that arrived while testing was enabled.
      const testingAtReceipt = testing(credential.player);
      // The one place the hold applies: every consumer below sees the held world.
      const claimed = route === '/api/plugin/v1/report' ? validatePluginReport(await bodyJSON(request, 16384)) : null;
      let report = holdReport(claimed);
      if (testingAtReceipt) rememberTestingReport(credential.player, report);
      const result = await serializeMutation(async () => {
        if (closed || serverClosed) throw fail(503, 'The picker is stopping.');
        credentialFor(request); member(credential.player);
        refreshTestingModes();
        if (report) {
          const continuingDropped = report.achievements && assemblies.get(credential.player)?.dropped
            && assemblies.get(credential.player).snapshot === report.achievements.snapshot
            || report.bank && bankAssemblies.get(credential.player)?.dropped
            && bankAssemblies.get(credential.player).snapshot === report.bank.snapshot;
          const testingReport = testingAtReceipt || testing(credential.player);
          const retry = retryingTestingReport(credential.player, report);
          if (testingReport || retry || continuingDropped) {
            // Only actual testing receipts extend the boundary. An off-mode
            // retry may contain newly observed live events above it.
            if (testingReport) rememberTestingReport(credential.player, report);
            const boundary = testingReport ? undefined : pendingTestingReports.get(credential.player)?.get(report.items?.journal.id ?? null) ?? 0;
            await dropTestingReport(credential.player, report, boundary);
            const suffix = !testingReport && report.items?.journal.events.filter(event => event[0] > boundary);
            if (!suffix?.length) {
              keys.touch(credential.id);
              notify();
              return status(credential.player);
            }
            report = { ...report, items: { ...report.items, journal: { ...report.items.journal, events: suffix } } };
            // Only the fresh journal suffix is live. All non-journal parts
            // of this quarantined delivery have already been discarded.
            await receiveItems(credential.player, report, false);
            keys.touch(credential.id);
            notify();
            return status(credential.player);
          }
          refreshRetainedReviews(); void flushHandled();
          // A lost reply to an item report may be resent with the same seq; the
          // hold keeps that retry admission but never writes coins.
          const currencyReport = report.items && itemWorld(claimed) === 'live';
          if (!currencyReport && report.seq <= (sequences.get(credential.id) ?? -1)) throw fail(409, 'The report seq must increase for this key.');
          sequences.set(credential.id, Math.max(sequences.get(credential.id) ?? -1, report.seq));
          const assembly = assemblies.get(credential.player);
          if (report.world?.beta === false && assembly && assembly.received === assembly.parts && !assembly.live && !assembly.dropped) {
            // World is absent from the plugin's snapshot hash. Ordinary live
            // reports must also reset status so its next sync resends the set.
            assemblies.delete(credential.player);
            completedSnapshots.get(credential.player)?.delete(assembly.snapshot);
          }
          positions.set(credential.player, { memberId: credential.player, chunkId: coordinates.gameSquareToPickerChunk(report.position.x, report.position.z),
            position: report.position, seenAt: new Date(clock()).toISOString() });
          progressSource.receive(credential.player, report);
          if (report.diagnostics) diagnostics.set(credential.id, { lines: [...report.diagnostics], receivedAt: new Date(clock()).toISOString() });
          if (report.skills !== undefined || report.quests !== undefined) {
            const prior = liveReview(credential.player)?.report;
            const previous = report.world && prior?.world && report.world.beta !== prior.world.beta ? null : prior;
            // Optional fields are deltas: preserve other unapplied observations.
            const observations = new Map((previous?.skills ?? []).map(row => [row.skill, row]));
            for (const row of report.skills ?? []) observations.set(row.skill, row);
            const merged = { ...report, skills: [...observations.values()], quests: report.quests ?? previous?.quests,
              world: report.world ?? previous?.world, achievementReview: previous?.achievementReview, achievementsMore: previous?.achievementsMore,
              itemReview: previous?.itemReview, itemsMore: previous?.itemsMore, unmappedItems: previous?.unmappedItems, unmappedItemsMore: previous?.unmappedItemsMore,
              itemRetentionIssue: itemRetentionIssues.get(credential.player) ?? null };
            pending.set(credential.player, { report: merged, proposal: null });
          }
          if (report.achievements) await receiveAchievements(credential.player, report);
          if (report.items) {
            let currencyRetry = false;
            if (itemWorld(report) === 'live' && !held) {
              const { pouch, backpack } = report.items;
              const coins = Array.isArray(pouch) && Array.isArray(backpack) ? Math.min(1e12, coinCount(pouch, true) + coinCount(backpack)) : null;
              currencyRetry = (await store.observePluginCurrency({ memberId: credential.player, keyId: credential.id, seq: report.seq, sentAt: report.sentAt, coins })).currencyRetry;
            }
            await receiveItems(credential.player, report);
            if (currencyRetry && itemAcks.has(credential.player)) {
              // Request a fresh snapshot without losing the durable journal ack.
              itemAcks.set(credential.player, { ...itemAcks.get(credential.player), snapshot: null });
            }
          }
          if (report.bank) await receiveBank(credential.player, report);
          notify();
        } else {
          // Status reads still drive sidecar recovery, including a completed
          // retry that callers can observe without polling the filesystem.
          refreshRetainedReviews(); await flushHandled();
        }
        keys.touch(credential.id, report?.world);
        return status(credential.player);
      });
      await json(request, response, 200, result);
      acknowledgeTestingReport(credential.player, result.items?.journal, report);
      return true;
    },
    list(identity) {
      refreshTestingModes();
      const latest = [...positions.values()].filter(position => clock() - Date.parse(position.seenAt) < LIFETIME && testingModes.has(position.memberId));
      const visible = identity.readOnly || !identity.admin && !identity.memberId ? [] : keys.list(identity.admin ? undefined : identity.memberId);
      const modes = Object.fromEntries(testingModes);
      return { liveWorlds: !held, ...(Object.values(modes).some(Boolean) ? { testingModes: modes } : {}), keys: visible.map(record => ({ ...record, diagnostics: diagnostics.get(record.id) ?? null, bankSeenAt: bankSeenAt(record.player),
        achievements: assemblies.has(record.player) ? { ...achievementStatus(record.player), completeCount: null, matchedTaskCount: null, lastTickedCount: 0, lastTickedAt: null, ...achievementSummaries.get(record.player) } : null })), positions: latest, active: latest.length > 0 };
    },
    review(identity, player) {
      refreshTestingModes(); refreshRetainedReviews();
      member(player); const review = liveReview(player);
      if (!review) return { preview: null };
      if (!review.proposal || review.proposal.preview.stateRevision !== store.getInfo().revision) review.proposal = pluginProposal(state(), player, review.report, questMapping);
      return review.proposal.preview;
    },
    // False while reports are held: plugin progress, fresh or saved, is then no sync source.
    liveWorlds: !held,
    progressSnapshot(owner) { refreshTestingModes(); return !held && !testing(owner.id) && hasActiveKey(owner.id) ? progressSource.snapshot(owner) : null; },
    async setTestingMode(identity, body) {
      fields(body, ['memberId', 'enabled', 'expectedRevision'], 'testing mode'); authorize(identity, body.memberId);
      if (typeof body.enabled !== 'boolean') throw fail(400, 'Turn plugin testing mode on or off.');
      await store.setPluginTestingMode(body.memberId, body.enabled, body.expectedRevision);
      refreshTestingModes(); notify(); return { enabled: testing(body.memberId) };
    },
    async create(identity, body) {
      fields(body, ['memberId', 'label'], 'key'); authorize(identity, body.memberId);
      if (typeof body.label !== 'string' || !body.label.trim() || body.label.length > 80 || /[\x00-\x1f\x7f]/.test(body.label)) throw fail(400, 'Use a key label from 1 to 80 characters.');
      pickerLimits?.keyChange(identity, pickerId, body.memberId);
      const reservation = pickerLimits?.reserveKey(identity, pickerId, body.memberId);
      let result;
      try {
        result = await keys.create(body.memberId, body.label.trim(), pickerLimits ? identity.accountId : undefined);
        await indexKey?.(identity, result.key, result.record.player);
        reservation?.finish(result.key);
      } catch (error) {
        reservation?.finish();
        if (result) await keys.revoke(result.record.id, result.record.player);
        throw error;
      }
      notify(); return result;
    },
    async revoke(identity, id, body) {
      fields(body, [], 'revocation');
      if (identity.readOnly || !identity.admin && !identity.memberId) throw fail(403, 'Player access required.');
      pickerLimits?.keyChange(identity, pickerId, identity.memberId);
      const result = await keys.revoke(id, identity.admin ? undefined : identity.memberId);
      if (removeKey || pickerLimits) {
        // The public key record redacts its hash. Read only this already-selected
        // context's durable record, after local authorization and revocation.
        const document = JSON.parse(await readFile(path.join(dataDir, 'plugin-keys.json'), 'utf8'));
        const record = document.keys.find(record => record.id === result.id);
        if (!record) throw fail(503, 'Retry revoking this key to finish removing its capability.');
        await removeKey?.(identity, record.tokenHash, result.player);
        pickerLimits?.revokeKey(record.tokenHash);
      }
      notify(); return { record: result };
    },
    findReview(identity, body, apply = false) {
      refreshTestingModes(); refreshRetainedReviews();
      fields(body, apply ? ['previewId', 'expectedRevision', 'skills', 'quests', 'achievements', 'items'] : ['previewId'], 'review');
      if (typeof body.previewId !== 'string') throw fail(400, 'A reviewed preview ID is required.');
      const review = [...pending.keys()].map(liveReview).find(review => review?.proposal?.preview.previewId === body.previewId);
      if (!review) throw fail(410, 'This game progress review expired or changed. Review it again.');
      authorize(identity, review.proposal.preview.memberId);
      if (apply && testing(review.proposal.preview.memberId)) throw fail(409, 'Plugin testing mode is on. Plugin progress is not applied.');
      if (apply && (!Number.isSafeInteger(body.expectedRevision) || body.expectedRevision !== review.proposal.preview.stateRevision || body.expectedRevision !== store.getInfo().revision)) throw fail(409, 'The save changed. Review game progress again.');
      if (!apply) return review.proposal;
      // Skipping levels or quests leaves them out of the command; omitted means apply, as before.
      if (['skills', 'quests'].some(key => body[key] !== undefined && body[key] !== false)) throw fail(400, 'Skills and quests can only be skipped with false.');
      // Item rows apply only when chosen; nothing from items ticks by default.
      const items = body.items === undefined ? [] : selectItems(review.proposal.preview, body.items);
      const command = { ...review.proposal.command, ...(body.skills === false ? { skills: [] } : {}), ...(body.quests === false ? { quests: [] } : {}), items };
      const nothing = rows => body.skills === false && body.quests === false && !rows.length && !items.length;
      if (body.achievements === undefined) { if (nothing([])) throw fail(400, 'Nothing is selected. Dismiss the review instead.'); return { ...review.proposal, command }; }
      if (!Array.isArray(body.achievements) || body.achievements.length > ACHIEVEMENT_REVIEW_LIMIT) throw fail(400, 'Choose at most 200 achievements.');
      const ids = new Set(), tasks = new Set();
      const achievements = body.achievements.map(selection => {
        fields(selection, ['achievementId', 'taskId'], 'achievement selection');
        if (!Number.isSafeInteger(selection.achievementId) || selection.achievementId < 0 || typeof selection.taskId !== 'string'
          || ids.has(selection.achievementId) || tasks.has(selection.taskId)) throw fail(400, 'Choose each achievement and task once.');
        const row = review.proposal.preview.achievements.find(row => row.achievementId === selection.achievementId && row.candidates.some(task => task.taskId === selection.taskId));
        if (!row) throw fail(400, 'Choose a task from the reviewed achievement candidates.');
        ids.add(selection.achievementId); tasks.add(selection.taskId);
        return { taskId: selection.taskId, achievementId: selection.achievementId, title: row.title };
      });
      if (nothing(achievements)) throw fail(400, 'Nothing is selected. Dismiss the review instead.');
      return { ...review.proposal, command: { ...command, achievements } };
    },
    async finish(memberId, { command, expectedRevision = store.getInfo().revision, actor } = {}) {
      refreshTestingModes(); refreshRetainedReviews();
      const review = liveReview(memberId);
      const rows = review?.proposal?.preview.items ?? [], unmapped = review?.proposal?.preview.unmappedItems ?? [];
      // Capture and validate all retained scopes inside the store's mutation
      // queue. Apply's gameplay and the decision share one state-file commit.
      let result;
      if (rows.length || unmapped.length) result = await store.commitPluginReview({ memberId, command,
        taskIds: rows.map(row => row.taskId), taskWorlds: rows.map(row => row.world), unmappedIds: unmapped.map(row => row.gameItemId) }, expectedRevision, { actor });
      else if (command) result = await store.command(command, expectedRevision, { actor });
      importedRevision = -1; // Dismissal retains metadata without advancing gameplay.
      const dismissed = itemHandled.get(memberId) ?? new Set();
      for (const row of rows) dismissed.add(row.taskId);
      for (const row of unmapped) dismissed.add(`unmapped:${row.gameItemId}`);
      if (dismissed.size) itemHandled.set(memberId, dismissed);
      const ids = (review?.proposal?.preview.achievements ?? []).filter(row => row.world === 'live').map(row => row.achievementId);
      if (ids.length) rememberHandled(memberId, ids);
      pending.delete(memberId); notify();
      return result;
    },
    rememberTasks(memberId, bytes) {
      if (closed || !bytes) return;
      if (hasActiveKey(memberId)) retainedTasks.set(memberId, bytes); else { retainedTasks.delete(memberId); taskRows.delete(memberId); activeLocations.delete(memberId); }
    },
    revokeDeletion() { return keys.revokeDeletion(); },
    invalidateName(player) {
      clearTestingCaches(player, true);
      retainedReviewRestores.delete(player);
      notify();
    },
    async revokeMember(player) {
      const rows = await keys.revokeMember(player);
      for (const row of rows) pickerLimits?.revokeKey(row.tokenHash);
      clearTestingCaches(player, true); positions.delete(player); diagnostics.delete(player); retainedTasks.delete(player); taskRows.delete(player); activeLocations.delete(player); pendingTestingReports.delete(player);
      itemHandled.delete(player); sequences.delete(player); testingModes.delete(player); notify();
    },
    async prepareSnapshot() { await handledFlush; await flushHandled(true); await keys.flush(); },
    close() {
      if (closePromise) return closePromise;
      closed = true;
      unsubscribe?.();
      closePromise = (async () => {
        await handledFlush;
        await flushHandled(true);
        await Promise.all([keys.close(), handled.close(), itemStore.close(), journalCommits.close(), ...[...journalStores.values()].map(store => store.close())]);
        itemRetentionIssues.clear();
        itemMemory.clear(); itemAcks.clear(); itemHandled.clear(); bankAssemblies.clear(); bankAcks.clear();
        progressSource.clear(); itemTasks = undefined;
        sequences.clear(); buckets.clear(); statuses.clear(); pendingHandled.clear(); pendingTestingReports.clear();
        rollSummaries = new WeakMap(); positions.clear(); pending.clear(); diagnostics.clear(); retainedTasks.clear(); taskRows.clear(); activeLocations.clear(); assemblies.clear(); completedSnapshots.clear(); achievementSummaries.clear();
      })();
      return closePromise;
    },
  };
}
