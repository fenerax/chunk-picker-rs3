// A small block layout for fake DOM nodes: every element stacks its children
// vertically, so a windowed task list can read real-looking geometry. Rows are
// `rowHeight` tall unless a node sets `layoutHeight`. One node is the scrolling
// sidebar: `viewportHeight` tall at the top of the window, with a clamped
// `scrollTop`. Nodes need `children` and `parent` (or `parentElement`).

const classes = node => String(node.className ?? '').split(' ');
const parentOf = node => node.parent ?? node.parentElement;
const objects = node => (node.children ?? []).filter(child => typeof child === 'object');

export function installLayout({ proto, view, scroller, rowHeight = 40, viewportHeight = 600, observeResize = false }) {
  const fixed = { H3: 24, P: 20, SUMMARY: 28, BUTTON: 32 };
  function height(node) {
    if (node.hidden) return 0;
    if (classes(node).includes('virtual-task-spacer')) return Number.parseFloat(node.style?.height) || 0;
    if (node.layoutHeight !== undefined) return node.layoutHeight;
    if (classes(node).includes('task-row')) return rowHeight;
    if (fixed[node.tagName] !== undefined) return fixed[node.tagName];
    const children = node.tagName === 'DETAILS' && !node.open ? objects(node).filter(child => child.tagName === 'SUMMARY') : objects(node);
    return children.reduce((total, child) => total + height(child), 0);
  }
  function top(node) {
    if (node === scroller) return 0;
    const parent = parentOf(node);
    if (!parent) return 0;
    let y = top(parent) - (parent === scroller ? scroller.scrollTop : 0);
    for (const sibling of objects(parent)) { if (sibling === node) break; y += height(sibling); }
    return y;
  }
  function shown(node) {
    for (let item = node, child; item; child = item, item = parentOf(item)) {
      if (item.hidden) return false;
      if (item.tagName === 'DETAILS' && !item.open && child && child.tagName !== 'SUMMARY') return false;
    }
    return true;
  }
  let scrollTop = 0;
  const contentHeight = () => objects(scroller).reduce((total, child) => total + height(child), 0);
  Object.defineProperty(scroller, 'scrollTop', { configurable: true,
    get: () => scrollTop, set: value => { scrollTop = Math.max(0, Math.min(Number(value) || 0, contentHeight() - viewportHeight)); } });
  proto.getBoundingClientRect = function () {
    if (this === scroller) return { top: 0, bottom: viewportHeight, height: viewportHeight, left: 0, right: 320, width: 320 };
    if (!shown(this)) return { top: 0, bottom: 0, height: 0, left: 0, right: 0, width: 0 };
    const y = top(this), h = height(this);
    return { top: y, bottom: y + h, height: h, left: 0, right: 320, width: 320 };
  };
  proto.getClientRects = function () { return shown(this) ? [this.getBoundingClientRect()] : []; };
  const listeners = new Map();
  view.getComputedStyle = node => ({ overflowY: node === scroller ? 'auto' : 'visible' });
  view.innerHeight = 100000;
  view.addEventListener = (type, listener) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(listener); };
  view.removeEventListener = (type, listener) => listeners.get(type)?.delete(listener);
  // Optional: observers the test notifies by hand when a box changes size.
  const observers = new Set();
  if (observeResize) view.ResizeObserver = class { constructor(callback) { this.callback = callback; this.nodes = new Set(); observers.add(this); } observe(node) { this.nodes.add(node); } unobserve(node) { this.nodes.delete(node); } disconnect() { this.nodes.clear(); observers.delete(this); } };
  return {
    height, contentHeight,
    listeners: type => listeners.get(type)?.size ?? 0,
    observed: () => [...observers].reduce((total, observer) => total + observer.nodes.size, 0),
    /** Report that observed boxes changed size, as a browser would after a section folds. */
    resized() { for (const observer of [...observers]) if (observer.nodes.size) observer.callback([...observer.nodes].map(target => ({ target }))); },
    /** Scroll the sidebar and deliver its scroll event. */
    scrollTo(value) { scroller.scrollTop = value; for (const listener of [...(listeners.get('scroll') ?? [])]) listener({ target: scroller }); },
  };
}
