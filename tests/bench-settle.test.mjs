import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LOADING_TEXT, LOADING_TEXT_SOURCE, SETTLED_PLANNING_NOTE, snapshotTabView, classifyTabView, legacyTabPredicate, settleTimeline, clickTabAndSettleExpression,
} from '../scripts/perf/bench-settle.mjs';
import { pageBenchRuntime, chunkTabResult, usesLegacyTabPredicate, formatComparisonMarkdown } from '../scripts/perf/live-site-bench.mjs';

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

test('settle timeline separates acknowledgement from settlement and rejects stale or failed endings', () => {
  const samples = [{ at: 0.4, state: 'blank' }, { at: 38, state: 'loading' }, { at: 3200, state: 'settled' }];
  const responses = [{ at: 3150, route: '/api/chunk-planning', chunkId: '12850', stateRevision: 41, status: 200 }];
  const fresh = settleTimeline({ tabId: 'tasks', chunkId: '12850', samples, responses, expectedRevision: 41, paintedAt: 3216 });
  assert.equal(fresh.outcome, 'settled'); assert.equal(fresh.ackMs, 38); assert.equal(fresh.settledMs, 3216); assert.equal(fresh.source, 'server'); assert.equal(fresh.revisionOk, true);
  // The legacy clock stopped at the blank frame (0.4 ms); settled-v2 never reports it.
  assert.notEqual(fresh.settledMs, samples[0].at);
  const old = settleTimeline({ tabId: 'tasks', chunkId: '12850', samples, responses: [{ ...responses[0], stateRevision: 40 }], expectedRevision: 41, paintedAt: 3216 });
  assert.equal(old.outcome, 'stale-revision'); assert.equal(old.settledMs, null);
  const other = settleTimeline({ tabId: 'tasks', chunkId: '12850', samples, responses: [{ ...responses[0], chunkId: '99' }], expectedRevision: 41 });
  assert.equal(other.source, 'browser-memory'); assert.equal(other.requests, 0);
  const timeout = settleTimeline({ tabId: 'tasks', samples: samples.slice(0, 2), responses: [] });
  assert.equal(timeout.outcome, 'timeout'); assert.equal(timeout.settledMs, null); assert.equal(timeout.ackMs, 38);
  const failed = settleTimeline({ tabId: 'unlock', samples: [{ at: 20, state: 'loading' }, { at: 900, state: 'error' }], responses: [] });
  assert.equal(failed.outcome, 'error'); assert.equal(failed.settledMs, null);
  const stale = settleTimeline({ tabId: 'unlock', samples: [{ at: 5, state: 'stale' }, { at: 700, state: 'settled' }], responses: [{ at: 690, route: '/api/predict', chunkId: null, stateRevision: 9 }], expectedRevision: 9, paintedAt: 712 });
  assert.equal(stale.ackMs, 5); assert.equal(stale.settledMs, 712); assert.equal(stale.sawStale, true);
});

test('measureChunkTab step results never turn an unsettled click into a fast number', () => {
  const raw = { tabId: 'tasks', chunkId: '12850', alreadySelected: false, expectedRevision: 3, paintedAt: null, timedOut: true, waitedMs: 45000.04,
    samples: [{ at: 0.3, state: 'blank' }, { at: 30, state: 'loading' }], responses: [] };
  const timeout = chunkTabResult(raw);
  assert.equal(timeout.clickToPaintMs, null); assert.equal(timeout.timeout, 'settled'); assert.equal(timeout.primaryMs, 45000); assert.equal(timeout.ackMs, 30);
  const error = chunkTabResult({ ...raw, samples: [...raw.samples, { at: 800, state: 'error' }] });
  assert.equal(error.failed, 'error'); assert.equal(error.clickToPaintMs, null); assert.equal(error.primaryMs, null);
  const ok = chunkTabResult({ ...raw, paintedAt: 2210, samples: [...raw.samples, { at: 2200, state: 'settled' }], responses: [{ at: 2190, route: '/api/chunk-planning', chunkId: '12850', stateRevision: 3 }] });
  assert.equal(ok.clickToPaintMs, 2210); assert.equal(ok.ackMs, 30); assert.equal(ok.predicate, 'settled-v2');
});

test('comparisons flag receipts measured with the legacy predicate', () => {
  const legacy = { label: 'rel66', chunkTasks: { clickToPaintMs: 11.8 } };
  const current = { label: 'now', chunkTasks: { clickToPaintMs: 3400, ackMs: 40, predicate: 'settled-v2' } };
  assert.equal(usesLegacyTabPredicate(legacy), true);
  assert.equal(usesLegacyTabPredicate(current), false);
  assert.match(formatComparisonMarkdown(legacy, current), /Not comparable:\*\* the baseline Chunk Tasks/);
  assert.doesNotMatch(formatComparisonMarkdown(current, current), /Not comparable/);
});
