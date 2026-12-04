// Windowed rendering for long task lists.
//
// A list keeps its existing sections, headings and Show more pages. Inside each
// section body, a window mounts only the rows near the visible part of the
// scrolling sidebar; two spacers stand in for the rows above and below it.
// Unmounted rows keep their last measured height (an average until then), so
// the scroll height stays close to the full list's. Rows are rebuilt by the
// normal row renderer when they scroll back in.
//
// Without layout (no getBoundingClientRect, as in the fake DOM tests) or for
// small lists, `virtual` is false and callers keep appending every row.

const SPACER = 'virtual-task-spacer';
const SCROLLS = /(auto|scroll|overlay)/;

/** Measured row heights, shared by the windows of one list across redraws. */
export function createRowHeights() {
  return { byKey: new Map(), sum: 0, count: 0 };
}

const inactive = Object.freeze({ virtual: false, settled: true, window() { throw new Error('This task list is not windowed.'); }, flush() {}, settle() {}, cancel() {}, reveal() {}, mounted: () => 0, dispose() {} });

/** Whether a DOM element is natively or explicitly keyboard-focusable. */
function isFocusable(child) {
  const tag = child.tagName;
  if (tag === 'INPUT' && child.type === 'hidden') return false;
  const tabIndex = child.getAttribute?.('tabindex');
  const nativeFocusable = tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA' || tag === 'SUMMARY'
    || (tag === 'A' && child.getAttribute?.('href') !== null && child.getAttribute?.('href') !== undefined);
  return (nativeFocusable && tabIndex !== '-1') || (tabIndex !== null && tabIndex !== undefined && Number(tabIndex) >= 0);
}

/** Visible, enabled focusable descendants of `root`, in document order. */
function focusableControls(root, view) {
  if (!root) return [];
  const list = [];
  const walk = node => {
    for (const child of node.children ?? []) {
      if (typeof child !== 'object' || !child) continue;
      if (child.hidden || child.disabled || child.getAttribute?.('aria-hidden') === 'true') continue;
      const style = view?.getComputedStyle?.(child);
      if (style?.display === 'none' || style?.visibility === 'hidden') continue;
      if (isFocusable(child)) list.push(child);
      walk(child);
    }
  };
  walk(root);
  return list;
}

/**
 * @param {object} options
 * @param {Element} options.host The list element (#active-tasks and friends).
 * @param {boolean} [options.enabled] False keeps the plain, fully mounted list.
 * @param {(item:any)=>string} [options.keyOf] default key for windows
 * @param {()=>string|undefined} [options.pinKey] a row key that must stay mounted (pending focus restore)
 * @param {(row:Element)=>void} [options.onMount] called after a new row is in the document
 * @param {()=>boolean} [options.live] false once the render that builds the list was superseded;
 *   until settle() the list then stops, so a cancelled render mounts no further rows
 */
export function createVirtualTaskList({ host, document = globalThis.document, view = globalThis, enabled = true, estimate = 44, overscan = 600, maxRows = 240,
  heights = createRowHeights(), keep, pinKey = () => undefined, onMount = () => {}, live = () => true } = {}) {
  if (!enabled || typeof host?.getBoundingClientRect !== 'function' || typeof view?.getComputedStyle !== 'function') return inactive;
  const busy = keep ?? (row => {
    const active = document.activeElement;
    if (active && active !== document.body && row.contains?.(active)) return true;
    // An open Why/How panel, a player chooser or another inline form.
    return !!row.querySelector?.('[aria-expanded="true"], form');
  });
  const windows = [];
  const spacerRange = new WeakMap();
  let scrollers, frame = 0, disposed = false, settled = false;
  const later = view.requestAnimationFrame ? callback => view.requestAnimationFrame(callback) : callback => view.setTimeout(callback, 16);
  const cancelFrame = id => { if (view.cancelAnimationFrame) view.cancelAnimationFrame(id); else view.clearTimeout?.(id); };
  const schedule = () => { if (!frame && !disposed) frame = later(() => { frame = 0; update(); }) || 1; };
  const resize = typeof view.ResizeObserver === 'function' ? new view.ResizeObserver(schedule) : undefined;
  const onScroll = () => schedule();
  const onToggle = () => schedule();
  const onKeyDown = event => {
    if (disposed || event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey) return;
    const active = document.activeElement;
    if (!active || active === document.body || !host.contains?.(active)) return;
    const entries = [];
    const walk = node => {
      for (const child of node.children ?? []) {
        if (typeof child !== 'object' || !child) continue;
        const range = spacerRange.get(child);
        if (range) {
          if (range.win.items.length && !hidden(range.win.top)) entries.push({ sentinel: range });
          continue;
        }
        if (child.hidden || child.disabled || child.getAttribute?.('aria-hidden') === 'true') continue;
        const style = view?.getComputedStyle?.(child);
        if (style?.display === 'none' || style?.visibility === 'hidden') continue;
        if (isFocusable(child)) entries.push({ control: child });
        if (child.tagName === 'DETAILS' && !child.open) {
          for (const inner of child.children ?? []) {
            if (typeof inner === 'object' && inner?.tagName === 'SUMMARY' && !inner.hidden) {
              if (isFocusable(inner)) entries.push({ control: inner });
              walk(inner);
            }
          }
          continue;
        }
        walk(child);
      }
    };
    walk(host);
    const pos = entries.findIndex(entry => entry.control === active);
    if (pos < 0) return;
    const step = event.shiftKey ? -1 : 1;
    const neighbor = entries[pos + step];
    if (!neighbor?.sentinel) return;
    const { win, first, last } = neighbor.sentinel;
    const targetIndex = step > 0 ? first : last;
    if (targetIndex < 0 || targetIndex >= win.items.length || win.rows.has(targetIndex)) return;
    event.preventDefault?.();
    const targetRow = revealIndex(win, targetIndex);
    const nextControls = focusableControls(targetRow, view);
    const focusTarget = event.shiftKey ? nextControls[nextControls.length - 1] : nextControls[0];
    focusTarget?.focus?.({ preventScroll: true });
  };
  // Scroll events do not bubble; a capturing window listener sees the
  // sidebar's own scrolling and the page's.
  view.addEventListener?.('scroll', onScroll, { capture: true, passive: true });
  view.addEventListener?.('resize', onScroll);
  host.addEventListener?.('focusin', onScroll);
  host.addEventListener?.('keydown', onKeyDown);
  host.addEventListener?.('toggle', onToggle, { capture: true });
  // The list's own height changes when a section folds or a page is added.
  resize?.observe(host);

  const spacer = () => {
    const node = document.createElement('div'); node.className = SPACER;
    node.setAttribute('aria-hidden', 'true'); node.style.height = '0px'; return node;
  };
  const setHeight = (node, value) => { const text = `${Math.max(0, Math.round(value))}px`; if (node.style.height !== text) node.style.height = text; };
  // Half-pixel steps keep a new measurement from resizing every spacer.
  const average = () => heights.count ? Math.round(heights.sum / heights.count * 2) / 2 : estimate;
  function record(win, index, height) {
    const key = win.keys[index], previous = heights.byKey.get(key);
    if (previous === undefined) { heights.sum += height; heights.count++; } else heights.sum += height - previous;
    heights.byKey.set(key, height); win.prefix = undefined;
  }
  function offsets(win) {
    const fallback = average();
    // Unmeasured rows take the average, so a new average moves them too.
    if (win.prefix && win.estimate === fallback) return win.prefix;
    const n = win.items.length, prefix = new Float64Array(n + 1);
    for (let index = 0; index < n; index++) prefix[index + 1] = prefix[index] + (heights.byKey.get(win.keys[index]) ?? fallback);
    win.prefix = prefix; win.estimate = fallback; return prefix;
  }
  // The last index whose row starts at or before `offset`.
  function indexAt(prefix, offset) {
    let low = 0, high = prefix.length - 2;
    while (low < high) { const middle = (low + high + 1) >> 1; if (prefix[middle] <= offset) low = middle; else high = middle - 1; }
    return low;
  }
  function hidden(node) {
    for (let item = node, child; item; child = item, item = item.parentElement) {
      if (item.hidden) return true;
      if (item.tagName === 'DETAILS' && !item.open && child?.tagName !== 'SUMMARY') return true;
    }
    // A spacer has a box exactly when it has client rects (the app sets no
    // content-visibility). checkVisibility needs only style, not layout, so
    // adding each category after the previous one resized a spacer no longer
    // forces a full synchronous layout.
    if (node.checkVisibility) return !node.checkVisibility();
    if (node.getClientRects) return node.getClientRects().length === 0;
    return false;
  }
  // A new, unplaced window reserves its estimated height on its top spacer at
  // once, so the list keeps its scroll height before rows are placed (a scroll
  // position restored straight after a render still fits). Visibility is
  // checked afterwards, once for every window added in one synchronous run:
  // checking it after each category's spacer changed made the browser
  // recompute style once per category. A window found hidden gets its earlier
  // spacer height and range back; a hidden spacer has no box, so its interim
  // height never showed. Reads of positions (update, reveal) check first.
  let reserved;
  function reserve(win) {
    if (!reserved) {
      reserved = new Map();
      if (typeof queueMicrotask === 'function') queueMicrotask(checkReserved); else Promise.resolve().then(checkReserved);
    }
    if (!reserved.has(win)) reserved.set(win, { height: win.top.style.height, range: spacerRange.get(win.top) });
    setHeight(win.top, offsets(win)[win.items.length]);
    spacerRange.set(win.top, { win, first: 0, last: win.items.length - 1 });
  }
  function checkReserved() {
    if (!reserved) return;
    const pending = reserved; reserved = undefined;
    // Every check before any restore, so the checks share one style pass.
    const restore = [...pending].filter(([win]) => hidden(win.top));
    for (const [win, previous] of restore) {
      win.top.style.height = previous.height;
      if (previous.range) spacerRange.set(win.top, previous.range); else spacerRange.delete(win.top);
    }
  }
  function clearWindow(win) {
    for (const [index, row] of win.rows) { row.remove(); win.rows.delete(index); resize?.unobserve?.(row); }
    for (const gap of win.gaps.splice(0)) { spacerRange.delete(gap); gap.remove(); }
    spacerRange.delete(win.top); spacerRange.delete(win.bottom);
    setHeight(win.top, 0); setHeight(win.bottom, 0);
    win.placed = false;
  }
  function scrollParents() {
    if (scrollers) return scrollers;
    scrollers = [];
    for (let node = host.parentElement; node && node !== document.body && node !== document.documentElement; node = node.parentElement) {
      const style = view.getComputedStyle(node);
      if (SCROLLS.test(`${style?.overflowY ?? ''} ${style?.overflow ?? ''}`)) { scrollers.push(node); resize?.observe(node); }
    }
    return scrollers;
  }
  // The part of the screen where the list can be seen: every scrolling
  // ancestor's box, clipped to the window.
  function viewport() {
    let top = 0, bottom = view.innerHeight || document.documentElement?.clientHeight || 0;
    for (const node of scrollParents()) { const rect = node.getBoundingClientRect(); top = Math.max(top, rect.top); bottom = Math.min(bottom, rect.bottom); }
    return { top, bottom };
  }
  function scrollBy(delta) {
    if (!delta) return;
    const [inner] = scrollParents();
    if (inner) inner.scrollTop += delta; else view.scrollBy?.(0, delta);
  }

  function place(win, from, to, keepIndexes) {
    const n = win.items.length, prefix = offsets(win), wanted = new Set();
    if (n && to > 0 && from < prefix[n]) {
      const start = indexAt(prefix, Math.max(0, from)), end = Math.min(n, indexAt(prefix, to) + 1, start + maxRows);
      for (let index = start; index < end; index++) wanted.add(index);
    }
    for (const [index, row] of win.rows) if (busy(row)) wanted.add(index);
    const pin = pinKey();
    if (pin !== undefined) {
      if (win.pin?.key !== pin || win.pin.size !== n) win.pin = { key: pin, size: n, index: win.keys.indexOf(pin) };
      if (win.pin.index >= 0) wanted.add(win.pin.index);
    }
    for (const index of keepIndexes) wanted.add(index);
    const order = [...wanted].sort((a, b) => a - b), fresh = [];
    for (const [index, row] of win.rows) if (!wanted.has(index)) { row.remove(); win.rows.delete(index); resize?.unobserve?.(row); }
    // Existing connected rows remain in strictly increasing index order; never
    // re-insert them so browser focus inside a retained row is never dropped.
    const retained = new Set(win.rows.values());
    const sizeText = String(n);
    for (const index of order) {
      let row = win.rows.get(index);
      if (!row) {
        row = win.render(win.items[index]);
        if (!row.getAttribute?.('role')) row.setAttribute?.('role', 'listitem');
        win.rows.set(index, row); fresh.push(row);
      }
      if (row.getAttribute?.('aria-setsize') !== sizeText) row.setAttribute?.('aria-setsize', sizeText);
      const posText = String(index + 1);
      if (row.getAttribute?.('aria-posinset') !== posText) row.setAttribute?.('aria-posinset', posText);
    }
    // Detach old gap spacers before splicing new ones around retained rows.
    for (const gap of win.gaps) { spacerRange.delete(gap); gap.remove(); }
    // Spacers stand for each unmounted run: before, between and after.
    const sequence = []; let gaps = 0, previous = -1;
    setHeight(win.top, order.length ? prefix[order[0]] : prefix[n]);
    const topEnd = order.length ? order[0] - 1 : n - 1;
    if (n && topEnd >= 0) spacerRange.set(win.top, { win, first: 0, last: topEnd }); else spacerRange.delete(win.top);
    for (const index of order) {
      if (previous >= 0 && index > previous + 1) {
        const gap = win.gaps[gaps] ??= spacer(); gaps++;
        setHeight(gap, prefix[index] - prefix[previous + 1]);
        spacerRange.set(gap, { win, first: previous + 1, last: index - 1 });
        sequence.push(gap);
      }
      sequence.push(win.rows.get(index)); previous = index;
    }
    for (const unused of win.gaps.splice(gaps)) spacerRange.delete(unused);
    setHeight(win.bottom, order.length ? prefix[n] - prefix[previous + 1] : 0);
    if (order.length && previous < n - 1) spacerRange.set(win.bottom, { win, first: previous + 1, last: n - 1 }); else spacerRange.delete(win.bottom);
    let next = win.bottom;
    for (let index = sequence.length - 1; index >= 0; index--) {
      const node = sequence[index];
      if (!(retained.has(node) && node.parentElement === win.body)) {
        if (node.parentElement !== win.body || node.nextSibling !== next) win.body.insertBefore(node, next);
      }
      next = node;
    }
    win.placed = true;
    for (const row of fresh) { resize?.observe(row); onMount(row); }
    return fresh.length > 0;
  }

  // One visible row is the anchor: it stays mounted and keeps its place on
  // screen while spacers above it change, by scrolling back the difference.
  // Spacers never anchor native scrolling (task-ui.css), so the browser sees
  // no movement after this correction. A correction moves the viewport, so
  // the window is placed again from fresh positions.
  function update(force) {
    if (frame) { cancelFrame(frame); frame = 0; }
    if (disposed) return;
    if (!settled && !live()) { cancelRender(); return; }
    checkReserved();
    const current = windows.filter(win => win.top.isConnected !== false && win.body.contains?.(win.top) !== false);
    if (!current.length && windows.length) { dispose(); return; }
    // Reserve estimated heights on unplaced open windows before reading
    // positions, so offscreen categories below never look onscreen on pass 0.
    for (const win of current) {
      if (!win.items.length) continue;
      if (hidden(win.top)) {
        if (win.rows.size || win.gaps.length || win.placed) clearWindow(win);
        continue;
      }
      if (!win.placed && !win.rows.size) {
        setHeight(win.top, offsets(win)[win.items.length]);
        spacerRange.set(win.top, { win, first: 0, last: win.items.length - 1 });
      }
    }
    let created = false;
    for (let pass = 0; pass < 3; pass++) {
      // Read every height and position before changing the document.
      const port = viewport(), plans = [];
      let anchor;
      for (const win of current) {
        if (!win.items.length || hidden(win.top)) continue;
        for (const [index, row] of win.rows) {
          const rect = row.getBoundingClientRect();
          if (rect.height > 0 && Math.abs(rect.height - (heights.byKey.get(win.keys[index]) ?? -1)) >= 0.5) record(win, index, rect.height);
          if (!anchor && rect.height > 0 && rect.bottom > port.top && rect.top < port.bottom) anchor = { win, index, row, top: rect.top };
        }
        plans.push({ win, top: win.top.getBoundingClientRect().top });
      }
      for (const { win, top } of plans) {
        const keepIndexes = [];
        if (force?.win === win) keepIndexes.push(force.index);
        if (anchor?.win === win) keepIndexes.push(anchor.index);
        created = place(win, port.top - top - overscan, port.bottom - top + overscan, keepIndexes) || created;
      }
      const shift = anchor?.row.isConnected ? anchor.row.getBoundingClientRect().top - anchor.top : 0;
      if (Math.abs(shift) < 0.5) break;
      scrollBy(shift);
    }
    // New rows were placed at estimated heights; measure them next frame.
    if (created) schedule();
  }

  function revealIndex(win, index) {
    checkReserved();
    if (disposed || hidden(win.top) || index < 0 || index >= win.items.length) return undefined;
    for (let pass = 0; pass < 3; pass++) {
      const port = viewport(), prefix = offsets(win), rowTop = win.rows.get(index)?.getBoundingClientRect().top ?? win.top.getBoundingClientRect().top + prefix[index];
      const height = prefix[index + 1] - prefix[index], target = port.top + Math.max(0, (port.bottom - port.top - height) / 2);
      if (pass && Math.abs(rowTop - target) < 1) break;
      scrollBy(rowTop - target);
      update({ win, index });
    }
    return win.rows.get(index);
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (frame) cancelFrame(frame);
    frame = 0;
    view.removeEventListener?.('scroll', onScroll, { capture: true });
    view.removeEventListener?.('resize', onScroll);
    host.removeEventListener?.('focusin', onScroll);
    host.removeEventListener?.('keydown', onKeyDown);
    host.removeEventListener?.('toggle', onToggle, { capture: true });
    resize?.disconnect?.();
  }

  function cancelRender() {
    dispose();
  }

  return {
    virtual: true,
    get settled() { return settled; },
    /** A window inside `body`; rows are appended to it with add(). */
    window(body, { render, keyOf }) {
      if (!body.getAttribute?.('role')) body.setAttribute?.('role', 'list');
      const win = { body, render, keyOf, items: [], keys: [], rows: new Map(), gaps: [], top: spacer(), bottom: spacer(), prefix: undefined, placed: false };
      body.append(win.top, win.bottom); windows.push(win);
      return {
        add(items) {
          for (const item of items) { win.items.push(item); win.keys.push(keyOf(item)); }
          win.prefix = undefined;
          if (!win.placed && !win.rows.size && win.items.length) reserve(win);
          schedule();
        },
        get size() { return win.items.length; },
      };
    },
    /** Place rows now, for example after a page of rows was added. */
    flush: () => update(),
    /** The render finished: place rows now and keep the list alive from here on. */
    settle: () => { if (disposed || !live()) { cancelRender(); return; } settled = true; update(); },
    /** Discard an unfinished render: clear spacers and listeners. */
    cancel: cancelRender,
    /** Scroll a row into view, mount it and return it. */
    reveal(key) {
      for (const win of windows) {
        const index = win.keys.indexOf(key);
        if (index < 0) continue;
        return revealIndex(win, index);
      }
      return undefined;
    },
    mounted: () => windows.reduce((total, win) => total + win.rows.size, 0),
    dispose,
  };
}
