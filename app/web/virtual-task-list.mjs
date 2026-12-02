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

const inactive = Object.freeze({ virtual: false, window() { throw new Error('This task list is not windowed.'); }, flush() {}, reveal() {}, mounted: () => 0, dispose() {} });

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
  let scrollers, frame = 0, disposed = false, settled = false;
  const later = view.requestAnimationFrame ? callback => view.requestAnimationFrame(callback) : callback => view.setTimeout(callback, 16);
  const cancel = id => { if (view.cancelAnimationFrame) view.cancelAnimationFrame(id); else view.clearTimeout?.(id); };
  const schedule = () => { if (!frame && !disposed) frame = later(() => { frame = 0; update(); }) || 1; };
  const resize = typeof view.ResizeObserver === 'function' ? new view.ResizeObserver(schedule) : undefined;
  const onScroll = () => schedule();
  // Scroll events do not bubble; a capturing window listener sees the
  // sidebar's own scrolling and the page's.
  view.addEventListener?.('scroll', onScroll, { capture: true, passive: true });
  view.addEventListener?.('resize', onScroll);
  host.addEventListener?.('focusin', onScroll);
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
    if (node.getClientRects) return node.getClientRects().length === 0;
    for (let item = node; item && item !== host; item = item.parentElement) if (item.hidden || (item.tagName === 'DETAILS' && !item.open)) return true;
    return false;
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
    for (const index of order) if (!win.rows.has(index)) {
      const row = win.render(win.items[index]); win.rows.set(index, row); fresh.push(row);
    }
    // Spacers stand for each unmounted run: before, between and after.
    const sequence = []; let gaps = 0, previous = -1;
    setHeight(win.top, order.length ? prefix[order[0]] : prefix[n]);
    for (const index of order) {
      if (previous >= 0 && index > previous + 1) {
        const gap = win.gaps[gaps] ??= spacer(); gaps++;
        setHeight(gap, prefix[index] - prefix[previous + 1]); sequence.push(gap);
      }
      sequence.push(win.rows.get(index)); previous = index;
    }
    for (const gap of win.gaps.splice(gaps)) gap.remove();
    setHeight(win.bottom, order.length ? prefix[n] - prefix[previous + 1] : 0);
    let next = win.bottom;
    for (let index = sequence.length - 1; index >= 0; index--) {
      const node = sequence[index];
      if (node.parentElement !== win.body || node.nextSibling !== next) win.body.insertBefore(node, next);
      next = node;
    }
    for (const row of fresh) { resize?.observe(row); onMount(row); }
    return fresh.length > 0;
  }

  // One visible row is the anchor: it stays mounted and keeps its place on
  // screen while spacers above it change, by scrolling back the difference.
  // Spacers never anchor native scrolling (task-ui.css), so the browser sees
  // no movement after this correction. A correction moves the viewport, so
  // the window is placed again from fresh positions.
  function update(force) {
    if (frame) { cancel(frame); frame = 0; }
    if (disposed) return;
    if (!settled && !live()) { dispose(); return; }
    const current = windows.filter(win => win.top.isConnected !== false && win.body.contains?.(win.top) !== false);
    if (!current.length && windows.length) { dispose(); return; }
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

  function dispose() {
    if (disposed) return;
    disposed = true;
    if (frame) cancel(frame);
    frame = 0;
    view.removeEventListener?.('scroll', onScroll, { capture: true });
    view.removeEventListener?.('resize', onScroll);
    host.removeEventListener?.('focusin', onScroll);
    resize?.disconnect?.();
  }

  return {
    virtual: true,
    /** A window inside `body`; rows are appended to it with add(). */
    window(body, { render, keyOf }) {
      const win = { body, render, keyOf, items: [], keys: [], rows: new Map(), gaps: [], top: spacer(), bottom: spacer(), prefix: undefined };
      body.append(win.top, win.bottom); windows.push(win);
      return {
        add(items) { for (const item of items) { win.items.push(item); win.keys.push(keyOf(item)); } win.prefix = undefined; schedule(); },
        get size() { return win.items.length; },
      };
    },
    /** Place rows now, for example after a page of rows was added. */
    flush: () => update(),
    /** The render finished: place rows now and keep the list alive from here on. */
    settle: () => { settled = true; update(); },
    /** Scroll a row into view, mount it and return it. */
    reveal(key) {
      for (const win of windows) {
        const index = win.keys.indexOf(key);
        if (index < 0) continue;
        if (disposed || hidden(win.top)) return undefined;
        for (let pass = 0; pass < 3; pass++) {
          const port = viewport(), prefix = offsets(win), rowTop = win.rows.get(index)?.getBoundingClientRect().top ?? win.top.getBoundingClientRect().top + prefix[index];
          const height = prefix[index + 1] - prefix[index], target = port.top + Math.max(0, (port.bottom - port.top - height) / 2);
          if (pass && Math.abs(rowTop - target) < 1) break;
          scrollBy(rowTop - target);
          update({ win, index });
        }
        return win.rows.get(index);
      }
      return undefined;
    },
    mounted: () => windows.reduce((total, win) => total + win.rows.size, 0),
    dispose,
  };
}
