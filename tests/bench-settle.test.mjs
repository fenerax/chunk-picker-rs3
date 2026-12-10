import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOADING_TEXT, LOADING_TEXT_SOURCE, SETTLED_PLANNING_NOTE, snapshotTabView, classifyTabView, legacyTabPredicate, settleTimeline, clickTabAndSettleExpression,
} from '../scripts/perf/bench-settle.mjs';
import { pageBenchRuntime, chunkTabResult, compareSummaries, usesLegacyTabPredicate, formatComparisonMarkdown } from '../scripts/perf/live-site-bench.mjs';
import { evaluateGoal, liveBenchEvidence, stepCacheState } from '../scripts/perf/bench-verdict.mjs';
import { SCENARIO_ROWS, clickSample, realShapeEvidence } from '../scripts/perf/real-shape-browser-bench.mjs';

// A minimal element tree: enough selector support for the Chunk Info markup.
class Node {
  constructor(tag, { cls = '', text = '', attrs = {}, hidden = false, open } = {}, children = []) {
    this.tagName = tag.toUpperCase(); this.classList = new Set(cls.split(/\s+/).filter(Boolean)); this.ownText = text;
    this.attrs = { ...attrs }; this.hidden = hidden; this.parent = null; this.children = [];
    if (open !== undefined) this.open = open;
    this.dataset = Object.fromEntries(Object.entries(attrs).filter(([key]) => key.startsWith('data-')).map(([key, value]) => [key.slice(5), value]));
    for (const child of children) this.append(child);
  }
  append(child) { child.parent = this; this.children.push(child); return this; }
  get firstElementChild() { return this.children[0] ?? null; }
  get textContent() { return this.ownText + this.children.map(child => child.textContent).join(''); }
  getAttribute(name) { return name === 'id' ? this.attrs.id ?? null : this.attrs[name] ?? null; }
  matchesSimple(simple) {
    for (const part of simple.match(/[a-z]+|\.[\w-]+|\[[^\]]+\]/gi)) {
      if (part.startsWith('.')) { if (!this.classList.has(part.slice(1))) return false; }
      else if (part.startsWith('[')) {
        const [, name, value] = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(part);
        if (name === 'hidden') { if (!this.hidden) return false; } else if (this.attrs[name] === undefined || value !== undefined && this.attrs[name] !== value) return false;
      } else if (this.tagName !== part.toUpperCase()) return false;
    }
    return true;
  }
  matches(selector) {
    return selector.split(',').some(alternative => {
      const parts = alternative.trim().split(/\s+/);
      if (!this.matchesSimple(parts.at(-1))) return false;
      let node = this.parent;
      for (const part of parts.slice(0, -1).reverse()) { while (node && !node.matchesSimple(part)) node = node.parent; if (!node) return false; node = node.parent; }
      return true;
    });
  }
  descendants() { return this.children.flatMap(child => [child, ...child.descendants()]); }
  querySelectorAll(selector) { return this.descendants().filter(node => node.matches(selector)); }
  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
  closest(selector) { for (let node = this; node; node = node.parent) if (node.matches(selector)) return node; return null; }
}
const p = (text, cls = 'info-meta', extra = {}) => new Node('p', { cls, text, ...extra });

function chunkInfo(tabId, view, { selected = true } = {}) {
  const panelView = new Node('div', { attrs: { id: 'chunk-tabpanel' } }, view ? [view] : []);
  const tabs = ['contents', 'tasks', 'clues', 'unlock'].map(id => new Node('button', { cls: 'tab', attrs: { 'data-tab': id, 'aria-controls': 'chunk-tabpanel', 'aria-selected': String(selected && id === tabId) } }));
  const root = new Node('section', { attrs: { id: 'chunk-info' } }, [...tabs, panelView]);
  return { getElementById: id => [root, ...root.descendants()].find(node => node.attrs.id === id) ?? null };
}
function withDocument(document, fn) {
  const previous = globalThis.document; globalThis.document = document;
  try { return fn(); } finally { globalThis.document = previous; }
}
const snap = (tabId, view, options) => withDocument(chunkInfo(tabId, view, options), () => snapshotTabView(tabId, LOADING_TEXT_SOURCE, SETTLED_PLANNING_NOTE));
const planning = (...children) => new Node('details', { cls: 'chunk-section', open: true }, [new Node('summary', { text: 'Possible Tasks' }), new Node('div', { cls: 'form-stack' }, children)]);
const taskRow = label => new Node('button', { cls: 'linked-task', text: label });

test('the legacy Chunk Tasks predicate accepted views with no current rows; settled-v2 rejects them', () => {
  // The frame right after the click: an open <details> whose toggle-driven load has not started.
  const blank = snap('tasks', planning());
  // A cached result under the "Updating…" hint: rows on screen, but last known, not current.
  const stale = snap('tasks', planning(p('Updating… · Last known chunk tasks', 'info-meta', { attrs: { role: 'status' } }), taskRow('Old row')));
  for (const [name, view] of [['blank', blank], ['stale', stale]]) {
    const panelText = name === 'stale' ? 'Updating… · Last known chunk tasks Old row' : '';
    assert.equal(legacyTabPredicate(view, { panelText }), true, `legacy predicate stopped the clock on the ${name} view`);
  }
  assert.equal(classifyTabView('tasks', blank), 'blank');
  assert.equal(classifyTabView('tasks', stale), 'stale');
  assert.equal(classifyTabView('tasks', snap('tasks', planning(p('Loading tasks for this chunk…', 'info-meta', { attrs: { role: 'status' } })))), 'loading');
  assert.equal(classifyTabView('tasks', snap('tasks', planning(p('Waking up the task calculator…')))), 'loading');
  assert.equal(classifyTabView('tasks', snap('tasks', planning(p(SETTLED_PLANNING_NOTE), taskRow('Cook a shrimp'), taskRow('Mine copper')))), 'settled');
  // A settled empty chunk still has the final note, so it is settled with zero rows.
  assert.equal(classifyTabView('tasks', snap('tasks', planning(p(SETTLED_PLANNING_NOTE)))), 'settled');
  assert.equal(classifyTabView('tasks', snap('tasks', planning(p('Calculation superseded', 'error'), new Node('button', { text: 'Retry chunk tasks' })))), 'error');
  assert.equal(classifyTabView('tasks', snap('tasks', planning(p(SETTLED_PLANNING_NOTE)), { selected: false })), 'unselected');
  assert.equal(classifyTabView('tasks', withDocument({ getElementById: () => null }, () => snapshotTabView('tasks', LOADING_TEXT_SOURCE, SETTLED_PLANNING_NOTE))), 'absent');
});

test('Preview is settled only when its count shows with the update hint hidden', () => {
  const box = (...children) => new Node('div', { cls: 'form-stack' }, children);
  const hint = (text, hidden) => p(text, 'status-detail', { hidden, attrs: { role: 'status' } });
  assert.equal(classifyTabView('unlock', snap('unlock', box(hint('', true), new Node('div', { cls: 'unlock-preview' }, [p('Working out what this chunk would add…', 'status-detail')])))), 'loading');
  assert.equal(classifyTabView('unlock', snap('unlock', box(hint('Updating… · Last known preview', false), new Node('div', { cls: 'unlock-preview' }, [p('3 new possible tasks', 'unlock-count')])))), 'stale');
  assert.equal(classifyTabView('unlock', snap('unlock', box(hint('', true), new Node('div', { cls: 'unlock-preview' }, [p('3 new possible tasks', 'unlock-count'), taskRow('A')])))), 'settled');
  assert.equal(classifyTabView('unlock', snap('unlock', box(hint('', false), new Node('div', { cls: 'unlock-preview' }, [p('The map changed while this was calculating.', 'status-detail')])))), 'map-changed');
});

test('the loading pattern covers cached and wake hints and matches the page runtime', () => {
  for (const text of ['Updating… · Last known chunk tasks', 'Updating… · Last known preview', 'Waking up the task calculator…', 'Loading tasks for this chunk…', 'Working out what this chunk would add…', 'Still checking']) assert.ok(LOADING_TEXT.test(text), text);
  assert.ok(!LOADING_TEXT.test(SETTLED_PLANNING_NOTE));
  assert.ok(pageBenchRuntime.toString().includes(`/${LOADING_TEXT_SOURCE}/i`), 'pageBenchRuntime loading regex drifted from bench-settle');
  const expression = clickTabAndSettleExpression('tasks', '12850', 1000);
  assert.ok(!/new Function|eval\(/.test(expression));
  assert.doesNotThrow(() => new Function(`return ${expression}`));
});

const reply = (extra = {}) => ({ at: 3150, route: '/api/chunk-planning', chunkId: '12850', memberId: 'm1', pickerOk: true, stateRevision: 41, status: 200, ...extra });
const settledSamples = [{ at: 0.4, state: 'blank' }, { at: 38, state: 'loading' }, { at: 3200, state: 'settled' }];
const timeline = (extra = {}) => settleTimeline({ tabId: 'tasks', chunkId: '12850', memberId: 'm1', samples: settledSamples, responses: [reply()], expectedRevision: 41, paintedAt: 3216, afterPaintState: 'settled', ...extra });

test('settle timeline separates acknowledgement from settlement and rejects stale or failed endings', () => {
  const fresh = timeline();
  assert.equal(fresh.outcome, 'settled'); assert.equal(fresh.ackMs, 38); assert.equal(fresh.settledMs, 3216); assert.equal(fresh.source, 'server'); assert.equal(fresh.revisionOk, true);
  // The legacy clock stopped at the blank frame (0.4 ms); settled-v2 never reports it.
  assert.notEqual(fresh.settledMs, settledSamples[0].at);
  const old = timeline({ responses: [reply({ stateRevision: 40 })] });
  assert.equal(old.outcome, 'stale-revision'); assert.equal(old.settledMs, null); assert.equal(old.revisionOk, false);
  assert.equal(timeline({ responses: [reply({ memberId: 'm2' })] }).outcome, 'wrong-member');
  assert.equal(timeline({ responses: [reply({ pickerOk: false })] }).outcome, 'wrong-picker');
  // A reply after the view settled is not what the view applied.
  assert.equal(timeline({ responses: [reply({ at: 3300 })] }).outcome, 'unverified-result');
  const timeout = settleTimeline({ tabId: 'tasks', samples: settledSamples.slice(0, 2), responses: [] });
  assert.equal(timeout.outcome, 'timeout'); assert.equal(timeout.settledMs, null); assert.equal(timeout.ackMs, 38);
  const failed = settleTimeline({ tabId: 'unlock', samples: [{ at: 20, state: 'loading' }, { at: 900, state: 'error' }], responses: [] });
  assert.equal(failed.outcome, 'error'); assert.equal(failed.settledMs, null);
  const stale = settleTimeline({ tabId: 'unlock', chunkId: '7', memberId: 'm1', samples: [{ at: 5, state: 'stale' }, { at: 700, state: 'settled' }],
    responses: [reply({ at: 690, route: '/api/predict', chunkId: '7', stateRevision: 9 })], expectedRevision: 9, paintedAt: 712, afterPaintState: 'settled' });
  assert.equal(stale.ackMs, 5); assert.equal(stale.settledMs, 712); assert.equal(stale.sawStale, true); assert.equal(stale.outcome, 'settled');
  // Without a target chunk or member the result cannot be verified.
  assert.equal(timeline({ chunkId: null }).outcome, 'unverified-chunk');
  assert.equal(timeline({ memberId: null }).outcome, 'unverified-member');
});

test('a reply for another chunk at an older revision is not a browser-memory settlement', () => {
  // Request for chunk 12; the only reply was for chunk 13 at an older revision.
  const result = settleTimeline({ tabId: 'tasks', chunkId: '12', memberId: 'm1', samples: [{ at: 4, state: 'loading' }, { at: 20, state: 'settled' }],
    responses: [reply({ at: 15, chunkId: '13', stateRevision: 40 })], expectedRevision: 41, paintedAt: 22, afterPaintState: 'settled' });
  assert.equal(result.outcome, 'unverified-result'); assert.equal(result.settledMs, null); assert.equal(result.source, null);
  assert.equal(result.requests, 0);
  // Positive evidence of a matching result this page already holds does count, as browser memory.
  const remembered = settleTimeline({ tabId: 'tasks', chunkId: '12', memberId: 'm1', samples: [{ at: 4, state: 'settled' }],
    responses: [], history: [reply({ at: -9000, chunkId: '12', stateRevision: 41 })], expectedRevision: 41, paintedAt: 20, afterPaintState: 'settled' });
  assert.deepEqual([remembered.outcome, remembered.source, remembered.settledMs], ['settled', 'browser-memory', 20]);
  // A remembered result from an older revision, or for another member, is not evidence.
  for (const [old, why] of [[reply({ chunkId: '12', stateRevision: 40 }), 'stale-revision'], [reply({ chunkId: '12', memberId: 'm2' }), 'wrong-member']]) {
    assert.equal(settleTimeline({ tabId: 'tasks', chunkId: '12', memberId: 'm1', samples: [{ at: 4, state: 'settled' }], history: [old], expectedRevision: 41, afterPaintState: 'settled' }).outcome, why);
  }
});

// Reviewer round 3, P1: a matching reply the page held from before the click,
// then a current reply for the same chunk but another member, then a settled
// frame. The painted result is the other member's, so nothing may vouch for it.
const wrongPaint = (tabId = 'tasks') => {
  const route = tabId === 'unlock' ? '/api/predict' : '/api/chunk-planning';
  return { tabId, chunkId: '12850', memberId: 'm1', alreadySelected: false, expectedRevision: 41, revisionAtPaint: 41, paintedAt: 33, afterPaintState: 'settled', waitedMs: 40,
    samples: [{ at: 2, state: 'loading' }, { at: 30, state: 'settled' }],
    history: [reply({ seq: 1, at: -5000, route, cache: 'computed' })],
    responses: [reply({ seq: 2, at: 25, route, memberId: 'm2', cache: 'cache' })] };
};

test('a matching earlier reply cannot validate a paint of another member\'s result', () => {
  const step = chunkTabResult(wrongPaint());
  assert.equal(step.outcome, 'wrong-member');
  assert.equal(step.clickToPaintMs, null);
  assert.notEqual(step.source, 'browser-memory');
  assert.equal(step.applied, null);
});

test('a full matrix of wrong-member paints cannot meet the goal', () => {
  const worker = { coldStart: false, restartsDelta: 0, lastStatus: 'ready' };
  const run = () => ({ fixture: { fixture: 'progressed' }, chunkTasks: { ...chunkTabResult(wrongPaint('tasks')), worker }, previewFirst: { ...chunkTabResult(wrongPaint('unlock')), worker } });
  const live = evaluateGoal(liveBenchEvidence([run(), run(), run()], { expectedRuns: 3 }));
  assert.notEqual(live.verdict, 'meets-goal');
  for (const row of live.rows) assert.equal(row.failures, 3, row.id);
  // The real-shape lane builds its samples the same way.
  const sample = step => clickSample({ ...step, worker }, { lifecycle: [], from: 0, to: 1 });
  const results = {};
  for (const fixture of ['progressed', 'zero-level']) {
    results[fixture] = {};
    for (const [metric, scenario] of SCENARIO_ROWS) {
      const entry = results[fixture][scenario] ??= {};
      entry[metric] = Array.from({ length: 3 }, () => metric === 'load' ? { ms: 33, attempt: 1, ok: true, cacheState: 'server-cache', workerState: 'ready' } : sample(chunkTabResult(wrongPaint(metric === 'preview' ? 'unlock' : 'tasks'))));
    }
  }
  assert.notEqual(evaluateGoal(realShapeEvidence(results)).verdict, 'meets-goal');
});

test('the cache label comes from the applied reply, not a later reply for the same chunk', () => {
  // The applied reply was computed; a later 2xx for the same route and chunk
  // (after the paint) was a cache hit. Step-wide Server-Timing lists both.
  const raw = { tabId: 'tasks', chunkId: '12850', memberId: 'm1', expectedRevision: 41, revisionAtPaint: 41, paintedAt: 3216, afterPaintState: 'settled', waitedMs: 3300,
    samples: settledSamples, history: [],
    responses: [reply({ seq: 7, cache: 'computed' }), reply({ seq: 8, at: 3290, cache: 'cache' })] };
  const step = { ...chunkTabResult(raw), serverTiming: [{ route: '/api/chunk-planning', chunkId: '12850', status: 200, desc: 'computed' }, { route: '/api/chunk-planning', chunkId: '12850', status: 200, desc: 'cache' }] };
  assert.equal(step.outcome, 'settled');
  assert.deepEqual([step.applied.seq, step.applied.cache], [7, 'computed']);
  assert.equal(stepCacheState(step), 'computed');
});

test('the applied reply must be current at paint time, and a later non-matching reply before the paint fails', () => {
  // The state moved on (revision 42) between the click and the paint; a reply for 41 is stale when painted.
  const atPaint = timeline({ revisionAtPaint: 42 });
  assert.deepEqual([atPaint.outcome, atPaint.revisionOk, atPaint.revisionAtPaint], ['stale-revision', false, 42]);
  // Between the settled frame (3200) and the paint (3216) another member's reply for the chunk arrived.
  const replaced = timeline({ responses: [reply(), reply({ at: 3205, memberId: 'm2' })] });
  assert.equal(replaced.outcome, 'replaced-before-paint');
  // A matching reply that arrived first does not vouch for a later one at the settled frame.
  assert.equal(timeline({ responses: [reply({ at: 3000 }), reply({ at: 3150, memberId: 'm2' })] }).outcome, 'wrong-member');
});

test('a matching 409 with no revision does not settle', () => {
  const result = timeline({ responses: [reply({ status: 409, stateRevision: null })] });
  assert.equal(result.outcome, 'error-response'); assert.equal(result.settledMs, null); assert.equal(result.responseStatus, 409);
  assert.equal(timeline({ responses: [reply({ stateRevision: null })] }).outcome, 'unverified-revision');
  // A superseded 409 followed by the matching reply still settles on the reply.
  assert.equal(timeline({ responses: [reply({ at: 900, status: 409, stateRevision: null }), reply()] }).outcome, 'settled');
});

test('a view that went back to loading before the paint is not settled', async () => {
  const doc = chunkInfo('tasks', planning(p(SETTLED_PLANNING_NOTE), taskRow('Cook a shrimp')));
  const panelView = doc.getElementById('chunk-tabpanel'), tabButton = doc.getElementById('chunk-info').children.find(node => node.dataset.tab === 'tasks');
  tabButton.click = () => {};
  const member = { value: 'm1' };
  const document = { getElementById: id => id === 'member' ? member : doc.getElementById(id) };
  const reloaded = () => { panelView.children = []; panelView.append(planning(p('Loading tasks for this chunk…', 'info-meta', { attrs: { role: 'status' } }))); };
  const bench = { responses: [], responseSeq: () => 0, latestRevision: () => 41,
    waitUntil: async predicate => predicate() ? performance.now() : null,
    afterPaint: async () => { reloaded(); bench.responses.push({ seq: 1, ...reply({ at: performance.now() }) }); return performance.now(); } };
  const previous = [globalThis.document, globalThis.__bench];
  globalThis.document = document; globalThis.__bench = bench;
  let raw;
  try {
    const { clickTabAndSettle } = await import('../scripts/perf/bench-settle.mjs');
    raw = await clickTabAndSettle('tasks', '12850', 1000, LOADING_TEXT_SOURCE, SETTLED_PLANNING_NOTE, snapshotTabView, classifyTabView);
  } finally { [globalThis.document, globalThis.__bench] = previous; }
  assert.equal(raw.afterPaintState, 'loading'); assert.equal(raw.memberId, 'm1');
  const step = chunkTabResult(raw);
  assert.equal(step.failed, 'regressed'); assert.equal(step.clickToPaintMs, null);
});

test('measureChunkTab step results never turn an unsettled click into a fast number', () => {
  const raw = { tabId: 'tasks', chunkId: '12850', memberId: 'm1', alreadySelected: false, expectedRevision: 3, paintedAt: null, timedOut: true, waitedMs: 45000.04,
    samples: [{ at: 0.3, state: 'blank' }, { at: 30, state: 'loading' }], responses: [] };
  const timeout = chunkTabResult(raw);
  assert.equal(timeout.clickToPaintMs, null); assert.equal(timeout.timeout, 'settled'); assert.equal(timeout.primaryMs, 45000); assert.equal(timeout.ackMs, 30);
  const error = chunkTabResult({ ...raw, samples: [...raw.samples, { at: 800, state: 'error' }] });
  assert.equal(error.failed, 'error'); assert.equal(error.clickToPaintMs, null); assert.equal(error.primaryMs, null);
  const ok = chunkTabResult({ ...raw, paintedAt: 2210, afterPaintState: 'settled', samples: [...raw.samples, { at: 2200, state: 'settled' }], responses: [reply({ at: 2190, stateRevision: 3 })] });
  assert.equal(ok.clickToPaintMs, 2210); assert.equal(ok.ackMs, 30); assert.equal(ok.predicate, 'settled-v2'); assert.equal(ok.source, 'server');
});

test('comparisons flag receipts measured with the legacy predicate', () => {
  const legacy = { label: 'rel66', chunkTasks: { clickToPaintMs: 11.8 } };
  const current = { label: 'now', chunkTasks: { clickToPaintMs: 3400, ackMs: 40, predicate: 'settled-v2' } };
  assert.equal(usesLegacyTabPredicate(legacy), true);
  assert.equal(usesLegacyTabPredicate(current), false);
  const markdown = formatComparisonMarkdown(legacy, current);
  assert.match(markdown, /Not comparable:\*\* the baseline Chunk Tasks/);
  // Neither the legacy value nor a delta is printed for any tab click metric.
  assert.match(markdown, /\| Chunk Tasks click → rows settled \(ms\) \| not comparable \| not comparable \| — \|/);
  assert.doesNotMatch(markdown, /11\.8|3400|\+3388/);
  assert.doesNotMatch(formatComparisonMarkdown(current, current), /Not comparable|not comparable/);
  // Second Preview and revisit are tab clicks too; a legacy value there blocks every tab delta.
  const legacyRevisit = { label: 'rel66', runs: [{ previewRevisit: { clickToPaintMs: 33 }, previewSecond: { clickToPaintMs: 5.8 } }] };
  const settledRevisit = { label: 'now', runs: [{ previewRevisit: { clickToPaintMs: 900, predicate: 'settled-v2' }, previewSecond: { clickToPaintMs: 800, predicate: 'settled-v2' } }] };
  assert.equal(usesLegacyTabPredicate(legacyRevisit), true);
  const rows = compareSummaries({ ...legacyRevisit, previewRevisit: { clickToPaintMs: 33 }, previewSecond: { clickToPaintMs: 5.8 } }, { ...settledRevisit, previewRevisit: { clickToPaintMs: 900 }, previewSecond: { clickToPaintMs: 800 } });
  for (const label of ['Preview #2 click (ms)', 'Preview #1 revisit (ms)']) {
    const row = rows.find(entry => entry.label === label);
    assert.deepEqual([row.before, row.after, row.delta, row.incomparable], [null, null, null, true], label);
  }
});

test('a receipt whose only legacy tab time is post-burst Chunk Tasks gives no tab deltas', () => {
  // Reviewer round 3, P3: only writes.postBurst carries a tab time, from the legacy predicate.
  const legacy = { label: 'old', writes: { postBurst: { chunkTasksMs: 12 } } };
  const current = { label: 'now', writes: { postBurst: { chunkTasksMs: 2400, predicate: 'settled-v2' } } };
  assert.equal(usesLegacyTabPredicate(legacy), true);
  assert.equal(usesLegacyTabPredicate(current), false);
  const row = compareSummaries(legacy, current).find(entry => entry.label === 'Post-burst: Chunk Tasks (ms)');
  assert.deepEqual([row.before, row.after, row.delta, row.incomparable], [null, null, null, true]);
  assert.doesNotMatch(formatComparisonMarkdown(legacy, current), /\b12\b|2400|\+2388/);
});
