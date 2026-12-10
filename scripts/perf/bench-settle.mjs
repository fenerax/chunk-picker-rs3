// Settled-view detection for Chunk Info tabs (Tasks, Clues, Preview).
//
// The v1/v2 bench stopped its Chunk Tasks stopwatch on the first frame where the
// tab view had a child and no loading words. Right after the click, the Tasks
// tab is an open <details> whose body has not started loading (its toggle event
// fires on a later task), so that predicate held at ~10 ms while the rows took
// seconds. The functions below classify a view from what a player can see, so
// "settled" means the correct rows are on screen and nothing still says loading.
//
// snapshotTabView and classifyTabView run inside the page through
// Function.prototype.toString, so they must stay self-contained.

/** Visible loading copy, including the cached-result and calculator wake hints. */
export const LOADING_TEXT_SOURCE = String.raw`\b(?:Loading|Calculating|Working out|Checking|Opening|Updating|Waking up)\b[^…\n]{0,60}…|Still checking`;
export const LOADING_TEXT = new RegExp(LOADING_TEXT_SOURCE, 'i');
/** The note Chunk Tasks and Clues show only once their result has been applied. */
export const SETTLED_PLANNING_NOTE = 'Tasks that use something in this chunk.';
/** States that end a measurement. Only 'settled' counts as success. */
export const TERMINAL_STATES = Object.freeze(['settled', 'error', 'map-changed']);
/** States that tell the player the click was received. */
export const ACK_STATES = Object.freeze(['loading', 'stale', 'settled', 'error', 'map-changed']);
/** The API route whose response fills each tab. */
export const TAB_ROUTES = Object.freeze({ tasks: '/api/chunk-planning', clues: '/api/chunk-planning', unlock: '/api/predict' });

/** Page-side: a plain-data snapshot of one Chunk Info tab and its view. */
export function snapshotTabView(tabId, loadingSource, settledNote) {
  const panel = document.getElementById('chunk-info');
  if (!panel || panel.hidden) return { present: false };
  const tab = [...panel.querySelectorAll('[data-tab]')].find(node => node.dataset.tab === tabId);
  if (!tab) return { present: false };
  const view = document.getElementById(tab.getAttribute('aria-controls') || '');
  const root = view?.firstElementChild ?? null;
  const shown = node => Boolean(node) && !node.hidden && !node.closest('[hidden]');
  const loadingText = new RegExp(loadingSource, 'i');
  const lines = root ? [...root.querySelectorAll('p, [role="status"]')].filter(shown).map(node => (node.textContent || '').trim()).filter(Boolean) : [];
  const snap = { present: true, selected: tab.getAttribute('aria-selected') === 'true', hasRoot: Boolean(root), open: root?.tagName === 'DETAILS' ? root.open : null,
    textLength: (root?.textContent || '').trim().length, loading: lines.some(line => loadingText.test(line)), rowCount: 0,
    errorCount: root ? [...root.querySelectorAll('.error')].filter(shown).length : 0, finalNote: false, previewCount: null, mapChanged: false };
  if (!root) return snap;
  if (tabId === 'unlock') {
    const count = root.querySelector('.unlock-count');
    snap.previewCount = shown(count) ? (count.textContent || '').trim() : null;
    snap.rowCount = root.querySelectorAll('.unlock-preview .linked-task').length;
    snap.mapChanged = lines.some(line => line.startsWith('The map changed while this was calculating'));
  } else {
    snap.rowCount = root.querySelectorAll('.linked-task, .info-row').length;
    snap.finalNote = lines.some(line => line === settledNote);
  }
  return snap;
}

/**
 * Pure: what the player sees in a tab snapshot.
 * absent | unselected | blank | loading | stale | settled | error | map-changed
 * 'stale' is last-known rows under an "Updating…" hint: on screen, not current.
 */
export function classifyTabView(tabId, snap) {
  if (!snap?.present) return 'absent';
  if (!snap.selected) return 'unselected';
  if (snap.errorCount > 0) return 'error';
  if (tabId === 'unlock') {
    if (snap.mapChanged) return 'map-changed';
    if (snap.loading) return snap.previewCount ? 'stale' : 'loading';
    return snap.previewCount ? 'settled' : 'blank';
  }
  if (tabId === 'tasks' || tabId === 'clues') {
    if (snap.loading) return snap.rowCount > 0 ? 'stale' : 'loading';
    return snap.finalNote ? 'settled' : 'blank';
  }
  if (snap.loading) return 'loading';
  return snap.textLength > 0 ? 'settled' : 'blank';
}

/** The v1/v2 Chunk Tasks predicate, kept to show which states it wrongly accepted. */
export function legacyTabPredicate(snap, { alreadySelected = false, rootChanged = true, panelText = '' } = {}) {
  return Boolean(snap?.present && snap.hasRoot && (alreadySelected || rootChanged) && !/Working out|Loading|Checking|Calculating/i.test(panelText));
}

/** Whether one parsed reply is the result a tab click must apply. */
export function responseMatches(response, { route, chunkId, memberId, expectedRevision }) {
  if (!response || response.route !== route) return false;
  if (chunkId == null || response.chunkId == null || String(response.chunkId) !== String(chunkId)) return false;
  if (memberId == null || response.memberId == null || String(response.memberId) !== String(memberId)) return false;
  if (response.pickerOk !== true) return false;
  if (!(response.status >= 200 && response.status < 300)) return false;
  if (!Number.isFinite(response.stateRevision)) return false;
  return !Number.isFinite(expectedRevision) || response.stateRevision >= expectedRevision;
}

// Why one reply cannot be the applied result.
function mismatch(response, { memberId, expectedRevision }) {
  if (!(response.status >= 200 && response.status < 300)) return 'error-response';
  if (memberId == null || response.memberId == null || String(response.memberId) !== String(memberId)) return 'wrong-member';
  if (response.pickerOk !== true) return 'wrong-picker';
  if (!Number.isFinite(response.stateRevision)) return 'unverified-revision';
  if (Number.isFinite(expectedRevision) && response.stateRevision < expectedRevision) return 'stale-revision';
  return null;
}
const sameChunk = (response, chunkId) => chunkId != null && response.chunkId != null && String(response.chunkId) === String(chunkId);
const round = value => value == null ? null : Math.round(value * 10) / 10;

/**
 * Pure: turns a click's state samples and the API replies into acknowledgement
 * and settlement times. A settled view counts only when the result the page
 * applied is identified and verified. The applied result is the LAST reply for
 * the tab's route and the clicked chunk that the page held when the view
 * settled: a reply after the click ('server'), or, when none arrived after the
 * click, the last one the page already held ('browser-memory'). That one reply
 * must be 2xx, for this picker and the current member, at a revision at or
 * after both the click's and the paint's. An earlier matching reply never
 * vouches for a later one that does not match, and a reply for the chunk that
 * arrives between the settled frame and the paint must match too. The view must
 * still be settled after the paint.
 * samples: [{ at, state }] in ms since the click.
 * responses / history: [{ seq, at, route, chunkId, memberId, pickerOk, stateRevision, status, cache }] after / before the click.
 * Returns the applied reply's identity, timing and cache label as `applied`.
 */
export function settleTimeline({ tabId, chunkId = null, memberId = null, samples = [], responses = [], history = [], expectedRevision = null, revisionAtPaint = null, paintedAt = null, afterPaintState = null }) {
  const ack = samples.find(sample => ACK_STATES.includes(sample.state));
  const end = samples.find(sample => TERMINAL_STATES.includes(sample.state));
  const route = TAB_ROUTES[tabId];
  const requiredRevision = [expectedRevision, revisionAtPaint].filter(Number.isFinite).reduce((a, b) => Math.max(a, b), -Infinity);
  const want = { route, chunkId, memberId, expectedRevision: Number.isFinite(requiredRevision) ? requiredRevision : null };
  const relevant = route ? responses.filter(response => response.route === route) : [];
  const forChunk = relevant.filter(response => sameChunk(response, chunkId));
  const held = end ? forChunk.filter(response => response.at <= end.at) : forChunk;
  const latestNew = held.at(-1);
  const latestOld = route && !latestNew ? history.filter(response => response.route === route && sameChunk(response, chunkId)).at(-1) : undefined;
  const candidate = latestNew ?? latestOld;
  // Replies for this chunk after the settled frame but by the paint could have replaced what was painted.
  const paintCut = Number.isFinite(paintedAt) ? paintedAt : end?.at;
  const late = end ? forChunk.filter(response => response.at > end.at && response.at <= paintCut) : [];
  let source = null, failure = null;
  if (!route) source = 'static';
  else if (chunkId == null) failure = 'unverified-chunk';
  else if (memberId == null) failure = 'unverified-member';
  else if (!candidate) failure = 'unverified-result';
  else if ((failure = mismatch(candidate, want))) { /* the applied reply is not the clicked result */ }
  else if (late.some(response => !responseMatches(response, want))) failure = 'replaced-before-paint';
  else source = latestNew ? 'server' : 'browser-memory';
  const evidence = source === 'server' || source === 'browser-memory' ? candidate : null;
  const revisionOk = !route ? null : evidence ? true : failure === 'stale-revision' ? false : null;
  const outcome = !end ? 'timeout' : end.state !== 'settled' ? end.state
    : afterPaintState !== null && afterPaintState !== 'settled' ? 'regressed' : failure ?? 'settled';
  return {
    outcome,
    ackMs: round(ack?.at ?? null),
    settledMs: outcome === 'settled' ? round(paintedAt ?? end.at) : null,
    settledConditionMs: outcome === 'settled' ? round(end.at) : null,
    source, revisionOk, expectedRevision: Number.isFinite(expectedRevision) ? expectedRevision : null,
    revisionAtPaint: Number.isFinite(revisionAtPaint) ? revisionAtPaint : null,
    responseRevision: Number.isFinite(evidence?.stateRevision) ? evidence.stateRevision : null,
    responseStatus: evidence?.status ?? candidate?.status ?? relevant.at(-1)?.status ?? null,
    // The one reply the verdict rests on: its identity, timing and cache label.
    applied: evidence ? { seq: evidence.seq ?? null, at: round(evidence.at), chunkId: evidence.chunkId ?? null, memberId: evidence.memberId ?? null,
      stateRevision: evidence.stateRevision, status: evidence.status, cache: evidence.cache ?? null } : null,
    requests: forChunk.length,
    sawStale: samples.some(sample => sample.state === 'stale'),
    afterPaintState,
    states: samples.map(sample => `${sample.state}@${round(sample.at)}`),
  };
}

/** CDP expression for clickTabAndSettle; functions are inlined, not eval'd, so page CSP cannot block them. */
export function clickTabAndSettleExpression(tabId, chunkId, timeoutMs) {
  return `(${clickTabAndSettle})(${JSON.stringify(tabId)}, ${JSON.stringify(chunkId ?? null)}, ${Number(timeoutMs)}, ${JSON.stringify(LOADING_TEXT_SOURCE)}, ${JSON.stringify(SETTLED_PLANNING_NOTE)}, ${snapshotTabView}, ${classifyTabView})`;
}

/**
 * Page-side: clicks one Chunk Info tab and resolves when the view reaches a
 * terminal state, sampling on every DOM mutation. Returns the raw timeline;
 * settleTimeline turns it into numbers. Self-contained for toString injection.
 */
export async function clickTabAndSettle(tabId, chunkId, timeoutMs, loadingSource, settledNote, snapshot, classify) {
  const B = globalThis.__bench;
  if (!B) return { missingRuntime: true };
  const panel = document.getElementById('chunk-info');
  const tab = panel && !panel.hidden ? [...panel.querySelectorAll('[data-tab]')].find(node => node.dataset.tab === tabId) : null;
  if (!tab) return null;
  const alreadySelected = tab.getAttribute('aria-selected') === 'true';
  const seqAtClick = B.responseSeq?.() ?? 0;
  const expectedRevision = B.latestRevision?.() ?? null;
  const member = () => document.getElementById('member')?.value || null;
  const memberAtClick = member();
  const samples = [];
  const terminal = ['settled', 'error', 'map-changed'];
  let t0 = performance.now();
  const sample = () => {
    const state = classify(tabId, snapshot(tabId, loadingSource, settledNote));
    if (samples.at(-1)?.state !== state) samples.push({ at: performance.now() - t0, state });
    return terminal.includes(state);
  };
  t0 = performance.now();
  tab.click();
  const hit = await B.waitUntil(sample, timeoutMs);
  const paintedAt = hit === null ? null : (await B.afterPaint()) - t0;
  // The newest state revision the page knew of when the result was painted.
  const revisionAtPaint = hit === null ? null : B.latestRevision?.() ?? null;
  // The painted view must still be the settled one: a view that went back to
  // loading before the paint did not deliver the result.
  const afterPaintState = hit === null ? null : classify(tabId, snapshot(tabId, loadingSource, settledNote));
  const memberAfterPaint = member();
  const all = B.responses ?? [];
  const history = all.filter(response => response.seq <= seqAtClick).slice(-200).map(response => ({ ...response, at: response.at - t0 }));
  const responses = all.filter(response => response.seq > seqAtClick).map(response => ({ ...response, at: response.at - t0 }));
  return { tabId, chunkId, alreadySelected, expectedRevision, revisionAtPaint, clickedAtEpoch: performance.timeOrigin + t0, memberId: memberAtClick === memberAfterPaint ? memberAfterPaint : null,
    samples, responses, history, paintedAt, afterPaintState, timedOut: hit === null, waitedMs: performance.now() - t0 };
}
