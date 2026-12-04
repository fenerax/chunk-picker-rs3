import assert from 'node:assert/strict';
import test from 'node:test';
import { createRowHeights, createVirtualTaskList } from '../app/web/virtual-task-list.mjs';
import { installLayout } from './helpers/virtual-layout.mjs';

// A minimal document: enough tree, focus and listener behaviour for the
// windowed list, with block layout from the shared helper.
function fakeDocument() {
  const listeners = new Map();
  let connectedMoves = [];
  class Element {
    constructor(tagName) { Object.assign(this, { tagName: tagName.toUpperCase(), children: [], parent: undefined, className: '', style: {}, dataset: {}, attributes: {}, hidden: false }); }
    get parentElement() { return this.parent; }
    get isConnected() { let node = this; while (node.parent) node = node.parent; return node === document.documentElement; }
    get nextSibling() { const siblings = this.parent?.children; return siblings ? siblings[siblings.indexOf(this) + 1] ?? null : null; }
    append(...nodes) { for (const node of nodes) { node.remove(); node.parent = this; this.children.push(node); } }
    insertBefore(node, next) {
      if (node.isConnected) connectedMoves.push(node);
      node.remove(); node.parent = this;
      const at = next ? this.children.indexOf(next) : -1;
      if (at < 0) this.children.push(node); else this.children.splice(at, 0, node);
      return node;
    }
    remove() {
      if (!this.parent) return;
      if (document.activeElement && document.activeElement !== document.body && this.contains(document.activeElement)) {
        document.activeElement = document.body;
      }
      this.parent.children.splice(this.parent.children.indexOf(this), 1);
      this.parent = undefined;
    }
    contains(node) { for (let item = node; item; item = item.parent) if (item === this) return true; return false; }
    setAttribute(name, value) { this.attributes[name] = String(value); }
    getAttribute(name) { return this.attributes[name] ?? null; }
    querySelector(selector) {
      assert.equal(selector, '[aria-expanded="true"], form');
      for (const child of this.children) {
        if (child.attributes['aria-expanded'] === 'true' || child.tagName === 'FORM') return child;
        const found = child.querySelector(selector); if (found) return found;
      }
      return null;
    }
    focus() { document.activeElement = this; }
    addEventListener(type, listener) { if (!listeners.has(this)) listeners.set(this, new Map()); const map = listeners.get(this); if (!map.has(type)) map.set(type, new Set()); map.get(type).add(listener); }
    removeEventListener(type, listener) { listeners.get(this)?.get(type)?.delete(listener); }
    dispatch(type, event = {}) { for (const listener of [...(listeners.get(this)?.get(type) ?? [])]) listener(event); }
  }
  const document = { createElement: tag => new Element(tag) };
  document.documentElement = new Element('html');
  document.body = new Element('body');
  document.documentElement.append(document.body);
  document.activeElement = document.body;
  return {
    document, Element,
    listenerCount: (node, type) => listeners.get(node)?.get(type)?.size ?? 0,
    connectedMoves: () => connectedMoves,
    resetConnectedMoves: () => { connectedMoves = []; },
  };
}

function fixture({ count = 5000, viewportHeight = 600, rowHeight = 40, heightOf, ...options } = {}) {
  const { document, Element, listenerCount, connectedMoves, resetConnectedMoves } = fakeDocument();
  const frames = new Map();
  let nextFrame = 0;
  const view = {
    requestAnimationFrame: callback => { frames.set(++nextFrame, callback); return nextFrame; },
    cancelAnimationFrame: id => frames.delete(id),
  };
  const observed = new Set();
  view.ResizeObserver = class { observe(node) { observed.add(node); } unobserve(node) { observed.delete(node); } disconnect() { observed.clear(); } };
  const sidebar = document.createElement('aside'), host = document.createElement('div'), body = document.createElement('div');
  document.body.append(sidebar); sidebar.append(host); host.append(body);
  const layout = installLayout({ proto: Element.prototype, view, scroller: sidebar, rowHeight, viewportHeight });
  const items = Array.from({ length: count }, (_, index) => ({ id: `task-${index}`, index }));
  let renders = 0;
  const mounted = [];
  const render = item => {
    renders++;
    const row = document.createElement('div');
    row.className = 'task-row'; row.dataset.focusTask = item.id; row.dataset.index = String(item.index);
    const height = heightOf?.(item.index);
    if (height !== undefined) row.layoutHeight = height;
    const button = document.createElement('button'); row.append(button);
    return row;
  };
  const list = createVirtualTaskList({ host, document, view, onMount: row => mounted.push(row), ...options });
  return {
    document, view, sidebar, host, body, items, list, layout, observed, mounted, listenerCount, connectedMoves, resetConnectedMoves,
    renders: () => renders,
    /** Run every queued animation frame, including frames they queue, up to a limit. */
    frames() { for (let round = 0; round < 20 && frames.size; round++) { const queued = [...frames.values()]; frames.clear(); for (const callback of queued) callback(); } return frames.size; },
    pending: () => frames.size,
    rows: () => body.children.filter(node => node.className === 'task-row'),
    indexes() { return this.rows().map(row => Number(row.dataset.index)); },
    visible() {
      return this.rows().filter(row => { const rect = row.getBoundingClientRect(); return rect.bottom > 0 && rect.top < viewportHeight; }).map(row => Number(row.dataset.index));
    },
    window(rest = {}) { return list.window(body, { render, keyOf: item => item.id, ...rest }); },
  };
}

const bound = ({ viewportHeight = 600, overscan = 600, rowHeight = 40 } = {}) => Math.ceil((viewportHeight + 2 * overscan) / rowHeight) + 2;

test('a list without layout or below the threshold stays fully mounted', () => {
  assert.equal(createVirtualTaskList({ host: {}, view: { getComputedStyle() {} } }).virtual, false);
  assert.equal(createVirtualTaskList({ host: { getBoundingClientRect() {} }, view: {} }).virtual, false);
  const { list } = fixture({ enabled: false });
  assert.equal(list.virtual, false);
  assert.equal(list.mounted(), 0);
  assert.throws(() => list.window(), /not windowed/);
});

test('a 5,000-row list mounts only the rows near the viewport and keeps the full scroll height', t => {
  const f = fixture();
  const win = f.window();
  f.items.reduce((slices, item, index) => { if (index % 70 === 0) slices.push([]); slices.at(-1).push(item); return slices; }, []).forEach(slice => win.add(slice));
  assert.equal(win.size, 5000);
  assert.equal(f.rows().length, 0, 'adding rows schedules placement instead of rendering');
  f.list.flush();
  assert.ok(f.rows().length > 0 && f.rows().length <= bound(), `mounted ${f.rows().length} rows`);
  assert.equal(f.frames(), 0);
  t.diagnostic(`mounted ${f.list.mounted()} of 5000 rows, ${f.renders()} renders`);
  assert.ok(f.list.mounted() <= bound());
  assert.deepEqual(f.visible(), Array.from({ length: 15 }, (_, index) => index));
  // Every row is accounted for at its measured height: spacers plus mounted rows.
  assert.equal(f.layout.height(f.body), 5000 * 40);
  assert.equal(f.mounted.length, f.renders(), 'onMount runs once per rendered row');
  assert.ok(f.mounted.every(row => row.isConnected));
  assert.ok(f.renders() < 100);
});

test('scrolling replaces the mounted rows and keeps the count bounded', () => {
  const f = fixture();
  f.window().add(f.items);
  f.list.flush(); f.frames();
  f.layout.scrollTo(100000);
  assert.equal(f.pending(), 1, 'a scroll schedules one frame');
  f.layout.scrollTo(100040);
  assert.equal(f.pending(), 1, 'scroll events in one frame share it');
  f.frames();
  const visible = f.visible();
  assert.equal(visible[0], 2501);
  assert.equal(visible.length, 15);
  assert.ok(f.rows().length <= bound());
  assert.ok(!f.indexes().includes(0), 'rows far above the viewport are removed');
  assert.deepEqual(f.indexes(), [...f.indexes()].sort((a, b) => a - b), 'rows stay in list order');
  assert.equal(f.layout.height(f.body), 5000 * 40);
  f.layout.scrollTo(0); f.frames();
  assert.deepEqual(f.visible(), Array.from({ length: 15 }, (_, index) => index));
});

test('reveal scrolls to row 4,500, mounts it and centres it', () => {
  const f = fixture();
  f.window().add(f.items);
  f.list.flush(); f.frames();
  const row = f.list.reveal('task-4500');
  assert.equal(row?.dataset.focusTask, 'task-4500');
  assert.ok(row.isConnected);
  const rect = row.getBoundingClientRect();
  assert.ok(rect.top >= 0 && rect.bottom <= 600, `row at ${rect.top}`);
  assert.ok(Math.abs(rect.top - 280) <= 1, `centred, at ${rect.top}`);
  assert.ok(f.rows().length <= bound());
  f.frames();
  assert.ok(row.isConnected, 'the revealed row stays put after measurement');
  assert.equal(f.list.reveal('missing'), undefined);
});

test('reveal works before any row height was measured, with rows taller than the estimate', () => {
  const f = fixture({ rowHeight: 64 });
  f.window().add(f.items);
  const row = f.list.reveal('task-4500');
  const rect = row.getBoundingClientRect();
  assert.ok(rect.top >= 0 && rect.bottom <= 600, `row at ${rect.top}`);
});

test('variable heights are measured, cached by key and kept across redraws', () => {
  const heightOf = index => index % 10 === 0 ? 120 : 40;
  const heights = createRowHeights();
  const f = fixture({ heightOf, heights });
  f.window().add(f.items);
  f.list.flush(); f.frames();
  assert.equal(heights.byKey.get('task-0'), 120);
  assert.equal(heights.byKey.get('task-1'), 40);
  for (const top of [20000, 90000, 150000]) {
    f.layout.scrollTo(top); f.frames();
    const visible = f.visible();
    assert.ok(visible.length >= 600 / 120 && visible.length <= 16, `visible ${visible.length}`);
    assert.deepEqual(visible, Array.from({ length: visible.length }, (_, index) => visible[0] + index), 'no hole in the viewport');
  }
  // A redraw that shares the cache starts from the measured heights.
  const again = fixture({ heightOf, heights });
  again.window().add(again.items);
  again.list.flush();
  // Spacers round to whole pixels, so allow a pixel or two; the 44 px estimate would be off by thousands.
  assert.ok(Math.abs(again.layout.height(again.body) - f.layout.height(f.body)) <= 2);
});

test('the row on screen keeps its place while estimated spacers are corrected', () => {
  const f = fixture({ estimate: 64 });
  f.window().add(f.items);
  f.layout.scrollTo(150000);
  assert.ok(f.sidebar.scrollTop > 100000, `expected deep scroll before flush, got ${f.sidebar.scrollTop}`);
  f.list.flush();
  const [first] = f.visible(), row = f.rows().find(node => Number(node.dataset.index) === first), before = row.getBoundingClientRect().top;
  assert.ok(first > 1000, `expected anchor far down the list, got ${first}`);
  // The next frame measures 40 px rows: the spacer above shrinks by thousands of pixels.
  f.frames();
  assert.ok(row.isConnected, 'the anchor row stays mounted');
  assert.equal(row.getBoundingClientRect().top, before);
  assert.equal(f.visible()[0], first);
  assert.equal(f.layout.height(f.body), 5000 * 40);
});

test('focused rows, open panels and the pending focus row stay mounted while scrolled away', () => {
  let pin = 'task-4000';
  const f = fixture({ pinKey: () => pin });
  f.window().add(f.items);
  f.list.flush(); f.frames();
  assert.ok(f.indexes().includes(4000), 'the pending focus row is mounted before it is reached');
  assert.ok(f.mounted.some(row => row.dataset.focusTask === 'task-4000'), 'and offered to task focus');
  pin = undefined;
  const focused = f.rows()[3], focusedButton = focused.children[0];
  focusedButton.focus();
  const open = f.rows()[5];
  open.children[0].setAttribute('aria-expanded', 'true');
  f.layout.scrollTo(100000); f.frames();
  assert.ok(focused.isConnected && open.isConnected);
  assert.equal(f.document.activeElement, focusedButton);
  assert.ok(!f.indexes().includes(4000), 'an offered pin is no longer kept');
  assert.ok(f.rows().length <= bound() + 2);
  // Spacers between the kept rows keep the list's height.
  assert.equal(f.layout.height(f.body), 5000 * 40);
  f.document.activeElement = f.document.body;
  open.children[0].setAttribute('aria-expanded', 'false');
  f.layout.scrollTo(100040); f.frames();
  assert.ok(!focused.isConnected && !open.isConnected);
});

test('a collapsed section mounts nothing until it opens', () => {
  const f = fixture();
  const details = f.document.createElement('details'), summary = f.document.createElement('summary'), body = f.document.createElement('div');
  details.append(summary, body); f.host.append(details);
  const rows = f.list.window(body, { render: item => { const row = f.document.createElement('div'); row.className = 'task-row'; row.dataset.index = String(item.index); return row; }, keyOf: item => item.id });
  rows.add(f.items.slice(0, 3000));
  f.list.flush(); f.frames();
  assert.equal(body.children.filter(node => node.className === 'task-row').length, 0);
  details.open = true;
  f.list.flush(); f.frames();
  const mounted = body.children.filter(node => node.className === 'task-row').length;
  assert.ok(mounted > 0 && mounted <= bound(), `mounted ${mounted}`);
});

test('dispose removes every listener and observer, and a detached list disposes itself', () => {
  const f = fixture();
  assert.equal(f.layout.listeners('scroll'), 1);
  assert.equal(f.layout.listeners('resize'), 1);
  assert.equal(f.listenerCount(f.host, 'focusin'), 1);
  f.window().add(f.items);
  f.list.flush(); f.frames();
  assert.ok(f.observed.size > 1, 'rows and the sidebar are observed');
  f.layout.scrollTo(100000); f.frames();
  assert.ok(f.observed.size <= bound() + 1, 'removed rows are no longer observed');
  f.list.dispose();
  assert.equal(f.layout.listeners('scroll'), 0);
  assert.equal(f.layout.listeners('resize'), 0);
  assert.equal(f.listenerCount(f.host, 'focusin'), 0);
  assert.equal(f.observed.size, 0);
  f.layout.scrollTo(0);
  assert.equal(f.pending(), 0);

  const g = fixture();
  g.window().add(g.items);
  g.list.flush(); g.frames();
  g.body.remove();
  g.layout.scrollTo(400); g.frames();
  assert.equal(g.layout.listeners('scroll'), 0, 'a list that left the document stops listening');
});

test('several windows in one list each mount only their visible part', () => {
  const f = fixture();
  const bodies = Array.from({ length: 50 }, () => { const body = f.document.createElement('div'); f.host.append(body); return body; });
  bodies.forEach((body, group) => f.list.window(body, { render: item => { const row = f.document.createElement('div'); row.className = 'task-row'; row.dataset.index = String(item.index); return row; }, keyOf: item => item.id })
    .add(f.items.slice(group * 100, group * 100 + 100)));
  f.list.flush(); f.frames();
  assert.ok(f.list.mounted() <= bound(), `mounted ${f.list.mounted()}`);
  f.layout.scrollTo(150000); f.frames();
  assert.ok(f.list.mounted() <= bound() + 2, `mounted ${f.list.mounted()}`);
  const row = f.list.reveal('task-4500');
  assert.equal(row?.dataset.index, '4500');
  assert.ok(row.getBoundingClientRect().top >= 0 && row.getBoundingClientRect().bottom <= 600);
});

test('windows reserve estimated heights as they are added and check visibility together afterwards', async () => {
  const f = fixture(), proto = Object.getPrototypeOf(f.body), rects = proto.getClientRects;
  let checks = 0;
  proto.getClientRects = function () { checks++; return rects.call(this); };
  const render = item => { const row = f.document.createElement('div'); row.className = 'task-row'; row.dataset.index = String(item.index); return row; };
  const details = f.document.createElement('details'), closed = f.document.createElement('div');
  details.append(f.document.createElement('summary'), closed);
  const bodies = Array.from({ length: 40 }, () => { const body = f.document.createElement('div'); f.host.append(body); return body; });
  f.host.append(details);
  bodies.forEach((body, group) => f.list.window(body, { render, keyOf: item => item.id }).add(f.items.slice(group * 100, group * 100 + 100)));
  f.list.window(closed, { render, keyOf: item => item.id }).add(f.items.slice(4000, 4100));
  // Adding a category reserves its height at once, so a scroll position
  // restored straight away still fits, but renders no row and checks no
  // visibility: each check after a resized spacer costs the browser a style pass.
  assert.equal(checks, 0); assert.equal(f.rows().length, 0);
  assert.ok(bodies.every(body => f.layout.height(body) === 100 * 44));
  f.sidebar.scrollTop = 100000; assert.equal(f.sidebar.scrollTop, 100000);
  await Promise.resolve();
  assert.equal(checks, 40, 'One batch checks each open window once.');
  assert.ok(bodies.every(body => f.layout.height(body) === 100 * 44), 'Open windows keep their estimated height.');
  assert.equal(closed.children[0].style.height, '0px', 'A collapsed window keeps its earlier spacer.');
  // A reveal straight after adding sees every reserved spacer.
  const g = fixture();
  const gBodies = Array.from({ length: 50 }, () => { const body = g.document.createElement('div'); g.host.append(body); return body; });
  gBodies.forEach((body, group) => g.list.window(body, { render: item => { const row = g.document.createElement('div'); row.className = 'task-row'; row.dataset.index = String(item.index); return row; }, keyOf: item => item.id })
    .add(g.items.slice(group * 100, group * 100 + 100)));
  const row = g.list.reveal('task-4500');
  assert.equal(row?.dataset.index, '4500');
  assert.ok(row.getBoundingClientRect().top >= 0 && row.getBoundingClientRect().bottom <= 600);
  proto.getClientRects = rects;
});

test('a render superseded before it settles mounts no further rows; a settled list keeps scrolling', () => {
  let current = true;
  const f = fixture({ live: () => current });
  const win = f.window();
  win.add(f.items.slice(0, 2000));
  f.list.flush();
  const before = f.indexes();
  current = false;
  win.add(f.items.slice(2000));
  f.layout.scrollTo(40000); f.frames();
  assert.deepEqual(f.indexes(), before);
  assert.equal(f.layout.listeners('scroll'), 0, 'the cancelled list stopped listening');

  current = true;
  const g = fixture({ live: () => current });
  g.window().add(g.items);
  g.list.settle();
  current = false;
  g.layout.scrollTo(40000); g.frames();
  assert.equal(g.visible()[0], 1000);
});

test('first flush across 100 categories constructs only near-viewport rows', () => {
  const f = fixture();
  let created = 0;
  const bodies = Array.from({ length: 100 }, () => { const body = f.document.createElement('div'); f.host.append(body); return body; });
  bodies.forEach((body, group) => f.list.window(body, {
    render: item => {
      created++;
      const row = f.document.createElement('div');
      row.className = 'task-row'; row.dataset.index = String(item.index);
      return row;
    },
    keyOf: item => item.id,
  }).add(f.items.slice(group * 50, group * 50 + 50)));
  f.list.flush();
  assert.ok(created <= bound(), `first flush constructed ${created} rows, expected <= ${bound()}`);
  f.frames();
  assert.ok(f.list.mounted() <= bound(), `settled at ${f.list.mounted()} rows`);
  assert.ok(created <= bound() + 5, `total constructed ${created} rows`);
});

test('gap reconciliation never moves a connected focused row across scroll reversals', () => {
  const f = fixture();
  f.window().add(f.items);
  f.list.flush(); f.frames();
  const focused = f.list.reveal('task-100');
  const focusedButton = focused.children[0];
  focusedButton.focus();
  f.frames();
  f.resetConnectedMoves();

  // Scroll well below row 100 (gap sits between row 100 and the viewport), then back to top (gap moves below the viewport).
  f.layout.scrollTo(120000); f.frames();
  assert.ok(focused.isConnected, 'focused row stays connected while scrolled far below');
  assert.equal(f.document.activeElement, focusedButton, 'focus survives scrolling far below');
  f.layout.scrollTo(0); f.frames();
  assert.ok(focused.isConnected, 'focused row stays connected after scrolling back to top');
  assert.equal(f.document.activeElement, focusedButton, 'focus survives scrolling back to top');
  assert.equal(f.connectedMoves().filter(node => node === focused).length, 0, 'connected focused row must never be re-inserted');
});

test('closing a populated section releases its mounted rows and ResizeObserver entries', () => {
  const f = fixture();
  const details = f.document.createElement('details'), summary = f.document.createElement('summary'), body = f.document.createElement('div');
  details.open = true;
  details.append(summary, body); f.host.append(details);
  const rows = f.list.window(body, { render: item => { const row = f.document.createElement('div'); row.className = 'task-row'; row.dataset.index = String(item.index); return row; }, keyOf: item => item.id });
  rows.add(f.items.slice(0, 1000));
  f.list.flush(); f.frames();
  assert.ok(f.list.mounted() > 0);
  const baseObserved = 2; // host + sidebar
  assert.equal(f.observed.size, baseObserved + f.list.mounted());

  // Simulate Chromium returning a stale client rect for a spacer inside a closed <details>.
  const topSpacer = body.children[0];
  topSpacer.getClientRects = () => [{ top: 0, bottom: 0, height: 0, width: 0 }];
  details.open = false;
  f.list.flush(); f.frames();
  assert.equal(f.list.mounted(), 0, 'closing section unmounts its rows even with a non-empty client rect');
  assert.equal(f.observed.size, baseObserved, 'closed rows are unobserved');
});

test('Tab and Shift+Tab cross unmounted row boundaries and rows expose ARIA list position', () => {
  const f = fixture();
  const win = f.window();
  win.add(f.items.slice(0, 200));
  f.list.flush(); f.frames();
  assert.equal(f.body.getAttribute('role'), 'list');
  const firstRow = f.rows()[0];
  assert.equal(firstRow.getAttribute('role'), 'listitem');
  assert.equal(firstRow.getAttribute('aria-setsize'), '200');
  assert.equal(firstRow.getAttribute('aria-posinset'), '1');

  // Appending another Show more page updates aria-setsize on already-mounted retained rows.
  win.add(f.items.slice(200, 270));
  f.list.flush(); f.frames();
  assert.equal(firstRow.getAttribute('aria-setsize'), '270');

  win.add(f.items.slice(270));
  f.list.flush(); f.frames();
  assert.equal(firstRow.getAttribute('aria-setsize'), '5000');

  // Focus row 100, then scroll far away so rows 99 and 101 are unmounted.
  const row100 = f.list.reveal('task-100');
  row100.children[0].focus();
  f.layout.scrollTo(120000); f.frames();
  assert.ok(!f.indexes().includes(99) && !f.indexes().includes(101));

  let prevented = false;
  f.host.dispatch('keydown', { key: 'Tab', shiftKey: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Tab at an unmounted boundary intercepts default');
  assert.equal(f.document.activeElement.parentElement.dataset.focusTask, 'task-101');
  assert.equal(f.document.activeElement.parentElement.getAttribute('aria-posinset'), '102');

  // Scroll far away again so row 100 unmounts while row 101 stays focused, then Shift+Tab back.
  f.layout.scrollTo(160000); f.frames();
  assert.ok(!f.indexes().includes(100));
  prevented = false;
  f.host.dispatch('keydown', { key: 'Tab', shiftKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Shift+Tab at an unmounted boundary intercepts default');
  assert.equal(f.document.activeElement.parentElement.dataset.focusTask, 'task-100');
});

test('Tab and Shift+Tab cross adjacent category windows while preserving intervening controls', () => {
  const f = fixture({ count: 300 });
  const render = item => {
    const row = f.document.createElement('div');
    row.className = 'task-row'; row.dataset.focusTask = item.id; row.dataset.index = String(item.index);
    const btn = f.document.createElement('button'); row.append(btn);
    return row;
  };
  const makeSection = (items, { toggle = false } = {}) => {
    const section = f.document.createElement('section');
    const heading = f.document.createElement('h3');
    let toggleButton;
    if (toggle) { toggleButton = f.document.createElement('button'); heading.append(toggleButton); }
    const body = f.document.createElement('div');
    section.append(heading, body); f.host.append(section);
    f.list.window(body, { render, keyOf: item => item.id }).add(items);
    return { section, heading, toggleButton, body };
  };
  makeSection(f.items.slice(0, 70));
  makeSection(f.items.slice(70, 140));
  const catC = makeSection(f.items.slice(140, 210), { toggle: true });
  f.list.flush(); f.frames();

  // Focus last row of Category A (task-69), scroll far below so task-70 unmounts, then Tab -> task-70.
  const row69 = f.list.reveal('task-69');
  row69.children[0].focus();
  f.layout.scrollTo(8000); f.frames();
  let prevented = false;
  f.host.dispatch('keydown', { key: 'Tab', shiftKey: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Tab crosses directly into adjacent category window');
  assert.equal(f.document.activeElement.parentElement.dataset.focusTask, 'task-70');

  // Scroll back to top so task-69 unmounts while task-70 stays focused, then Shift+Tab -> task-69.
  f.layout.scrollTo(0); f.frames();
  prevented = false;
  f.host.dispatch('keydown', { key: 'Tab', shiftKey: true, preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Shift+Tab crosses back into previous category window');
  assert.equal(f.document.activeElement.parentElement.dataset.focusTask, 'task-69');

  // With an intervening toggle button before Category C, Tab from task-139 does NOT skip the button.
  const row139 = f.list.reveal('task-139');
  row139.children[0].focus();
  f.layout.scrollTo(0); f.frames();
  prevented = false;
  f.host.dispatch('keydown', { key: 'Tab', shiftKey: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, false, 'Tab lets browser move to intervening category toggle button');

  // Tab from the intervening toggle button mounts and focuses Category C's first unmounted row (task-140).
  catC.toggleButton.focus();
  prevented = false;
  f.host.dispatch('keydown', { key: 'Tab', shiftKey: false, preventDefault() { prevented = true; } });
  assert.equal(prevented, true, 'Tab from toggle button crosses into unmounted first row of Category C');
  assert.equal(f.document.activeElement.parentElement.dataset.focusTask, 'task-140');
});
