import { interactionLabels } from './usage-catalogue.mjs';

export const PERF_HUD_STORAGE_KEY = 'rs3-perf-hud';
const MAX_EVENTS = 12;
const MAX_PENDING = 32;

const controls = new Map([
  ['dom:settings-open', 'settings'], ['tasks:row-name', 'details'],
  ['dom:history-open', 'tools'], ['dom:rules-open', 'tools'], ['dom:teleports-open', 'tools'],
  ['dom:center-map', 'map'], ['dom:zoom-in', 'map'], ['dom:zoom-out', 'map'],
  ...['task-filters-toggle', 'task-doable', 'task-pinned', 'task-sort', 'task-filters-clear',
    'task-hide-partner-claims', 'task-only-my-claims', 'show-blocked', 'show-all', 'hide-completed']
    .map(id => ['dom:' + id, 'filter']),
  ['tasks:skill-choice', 'filter'],
]);
const commandFamilies = new Map([
  ['roll', 'roll'], ['random-start', 'roll'], ['undo', 'undo'],
  ...['pick-for-me', 'unlock-selection', 'unlock-both', 'set-chunk'].map(type => [type, 'unlock']),
  ...['set-task-status', 'clear-backlog'].map(type => [type, 'check']),
  ...['set-rule', 'set-rule-review', 'set-task-rule', 'set-teleport', 'set-teleport-override',
    'set-transport-facts'].map(type => [type, 'rules']),
]);

const asyncTools = new Set(['dom:teleports-open', 'dom:history-open']);

// Only the fixed family and numeric/boolean measurements leave this closure.
// A render must still belong to the requested view when the browser paints.
export function createInteractionTracker(c, send, {
  now = () => performance.now(), frame = callback => requestAnimationFrame(callback),
} = {}) {
  const active = new Set();
  let lastPress = new WeakMap();
  let pendingDetail, pendingTool;
  const allowed = () => c.usage?.enabled && c.state && !c.sessionReadOnly && c.canWrite?.() !== false
    && !c.sandbox?.active && !c.panelContext?.pickerSession?.stopped
    && !globalThis.__rs3BenchReadOnly && !globalThis.__rs3PerfSilent;
  const group = () => !!c.duoEnabled?.();
  function begin(family, repeated = false, start = now()) {
    const action = 'client-ui-' + family;
    if (!Object.hasOwn(interactionLabels, action) || !allowed() || globalThis.document?.hidden) return;
    const member = c.memberId, duo = group();
    const current = () => member === c.memberId && duo === group() && op.revision === c.state?.revision;
    const op = {
      finish(outcome) {
        if (!active.delete(op)) return;
        clearTimeout(timer);
        if (allowed()) send({ action, durationMs: Math.min(300000, Math.max(0, now() - start)), outcome, repeated });
      },
      paint(valid = () => true, empty = false) {
        if (!active.has(op) || op.painting) return;
        op.painting = true;
        frame(() => frame(() => {
          if (active.has(op)) op.finish(!globalThis.document?.hidden && valid() ? empty ? 'empty' : 'shown' : 'interrupted');
        }));
      },
      waitForTasks(revision) {
        op.revision = revision;
        if (member !== c.memberId || duo !== group() || revision < c.state?.revision) op.finish('interrupted');
      },
      tasks(failed, valid) {
        if (op.revision === undefined) return;
        if (!current() || (valid && !valid())) op.finish('interrupted');
        else if (failed) op.finish('failed');
        else op.paint(valid ? () => current() && valid() : current);
      },
    };
    if (active.size >= MAX_PENDING) active.values().next().value.finish('interrupted');
    const timer = setTimeout(() => op.finish('interrupted'), 300000);
    timer.unref?.();
    active.add(op);
    return op;
  }
  return {
    begin,
    command(type) { return begin(commandFamilies.get(type) ?? 'save'); },
    control(id, element) {
      const family = controls.get(id);
      if (!family || !allowed() || globalThis.document?.hidden) return;
      // Repeated zoom steps and filter toggles are normal. Only compare presses
      // of the very same opening button, never adjacent tasks or button text.
      const repeatable = element && family !== 'map' && family !== 'filter';
      const time = now(), previous = repeatable ? lastPress.get(element) : undefined;
      if (repeatable) lastPress.set(element, time);
      const op = begin(family, previous !== undefined && time - previous <= 1500);
      if (family === 'details') {
        if (pendingDetail && pendingDetail !== op) pendingDetail.finish('interrupted');
        pendingDetail = op;
        return op;
      }
      if (asyncTools.has(id)) {
        if (pendingTool && pendingTool.op !== op) pendingTool.op.finish('interrupted');
        pendingTool = op ? { id, op } : undefined;
        return op;
      }
      if (family === 'tools' && pendingTool) {
        pendingTool.op.finish('interrupted');
        pendingTool = undefined;
      }
      op?.paint();
      return op;
    },
    claimDetails() {
      const op = pendingDetail;
      pendingDetail = undefined;
      return op ?? begin('details');
    },
    claimTool(id) {
      if (pendingTool?.id !== id) return undefined;
      const { op } = pendingTool;
      pendingTool = undefined;
      return op;
    },
    tasks(failed = false, valid) { for (const op of active) op.tasks(failed, valid); },
    interrupt() { pendingDetail = undefined; pendingTool = undefined; for (const op of active) op.finish('interrupted'); lastPress = new WeakMap(); },
  };
}

export function parseServerTiming(header) {
  if (typeof header !== 'string' || !header.trim()) return null;
  const result = { totalMs: null, desc: null, stages: {} };
  for (const rawPart of header.split(',')) {
    const part = rawPart.trim();
    if (!part) continue;
    const segments = part.split(';').map(s => s.trim()).filter(Boolean);
    const name = segments[0]?.toLowerCase();
    if (!name || !/^[a-z0-9_-]+$/.test(name)) continue;
    let dur = null, desc = null;
    for (const param of segments.slice(1)) {
      const eq = param.indexOf('=');
      if (eq < 0) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      const val = param.slice(eq + 1).trim().replace(/^"(.*)"$/, '$1');
      if (key === 'dur') {
        const parsed = Number(val);
        if (Number.isFinite(parsed) && parsed >= 0) dur = parsed;
      } else if (key === 'desc') desc = val;
    }
    if (name === 'total') {
      if (dur !== null) result.totalMs = dur;
      if (desc) result.desc = desc;
    } else if (dur !== null) {
      result.stages[name] = dur;
    }
  }
  return result.totalMs === null && !Object.keys(result.stages).length ? null : result;
}

function commandLabelFromBody(body) {
  if (typeof body !== 'string') return 'Command';
  try {
    const cmd = JSON.parse(body)?.command;
    const type = cmd?.type;
    if (type === 'complete-task' || type === 'tick-active-tasks') return 'Tick';
    if (type === 'set-task-status') {
      if (Object.hasOwn(cmd, 'challengeCompleted')) return 'Tick';
      if (Object.hasOwn(cmd, 'backlogged')) return 'Backlog';
      if (Object.hasOwn(cmd, 'note')) return 'Task note';
      return 'Task';
    }
    if (type === 'roll' || type === 'pick-for-me' || type === 'random-start') return 'Roll';
    if (type === 'unlock-selection' || type === 'unlock-both' || type === 'set-chunk' || type === 'choose-start') return 'Chunk';
    if (type === 'undo') return 'Undo';
    if (type === 'set-note' || type === 'set-journal') return 'Note';
  } catch {}
  return 'Command';
}

export function classifyApiRequest(input, method = 'GET', body = undefined) {
  try {
    const url = new URL(typeof input === 'string' ? input : input?.url ?? '', globalThis.location?.origin ?? 'http://localhost');
    const route = url.pathname.replace(/^\/api\/pickers\/[^/]+(?=\/)/, '/api');
    if (!route.startsWith('/api/')) return null;
    if (route === '/api/client-timings' || route === '/api/usage' || route === '/api/events') return null;
    if (route === '/api/tasks') {
      if (url.searchParams.get('lane') === 'duo-v1') return { label: 'Duo tasks' };
      if (url.searchParams.get('projection') === 'duo-sidebar-v1') return { label: 'Duo sidebar' };
      return { label: url.searchParams.get('view') ? 'Tasks' : 'Full tasks' };
    }
    if (route === '/api/predict') return { label: 'Preview' };
    if (route === '/api/chunk-planning') return { label: 'Chunk tasks' };
    if (route === '/api/command') return { label: commandLabelFromBody(body) };
    if (route === '/api/state') return { label: 'State' };
    if (route === '/api/session') return { label: 'Session' };
    if (route === '/api/task-how') return { label: 'How' };
    if (route === '/api/task-why') return { label: 'Why' };
    if (route === '/api/pool-ranking') return { label: 'Roll pool' };
    if (route === '/api/sandbox/evaluate') return { label: 'Sandbox' };
    return { label: `${String(method).toUpperCase()} ${route.slice(5)}` };
  } catch {
    return null;
  }
}

export function summarizeResources(entries = []) {
  let moduleCount = 0, transferBytes = 0, cachedCount = 0;
  for (const entry of entries) {
    if (!entry || typeof entry.name !== 'string') continue;
    const isModule = entry.initiatorType === 'script' || /\.mjs(?:$|\?)/.test(entry.name);
    if (isModule) moduleCount++;
    if (Number.isFinite(entry.transferSize)) {
      transferBytes += entry.transferSize;
      if (isModule && entry.transferSize === 0 && entry.decodedBodySize > 0) cachedCount++;
    }
  }
  return {
    moduleCount,
    transferKb: Math.round(transferBytes / 102.4) / 10,
    warmReload: moduleCount > 0 && cachedCount / moduleCount >= 0.5,
  };
}

function fmtMs(value) {
  if (!Number.isFinite(value)) return '—';
  return value >= 1000 ? `${(value / 1000).toFixed(2)}s` : `${Math.round(value)}ms`;
}

/**
 * Silent collection (`?perf=silent` or `globalThis.__rs3PerfSilent = true`)
 * records `__rs3Perf` marks and counters for benchmarks without mounting or
 * painting the HUD and without uploading anonymous browser timings.
 */
export function perfSilentRequested() {
  if (globalThis.__rs3PerfSilent === true) return true;
  try { return new URLSearchParams(globalThis.location?.search ?? '').get('perf') === 'silent'; } catch { return false; }
}

function readInitialHudFlag() {
  if (perfSilentRequested()) return false;
  try {
    const params = new URLSearchParams(globalThis.location?.search ?? '');
    if (params.get('perf') === '1') { globalThis.localStorage?.setItem(PERF_HUD_STORAGE_KEY, '1'); return true; }
    if (params.get('perf') === '0') { globalThis.localStorage?.removeItem(PERF_HUD_STORAGE_KEY); return false; }
    return globalThis.localStorage?.getItem(PERF_HUD_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function createScreenPerfHud(c) {
  const isGuest = Boolean(globalThis.location?.pathname?.startsWith('/guest/'));
  const isGallery = Boolean(globalThis.location?.pathname?.startsWith('/gallery'));
  if (isGuest || isGallery || typeof globalThis.document === 'undefined') {
    c.perfHud = { setOpen() {}, isOpen: () => false, snapshot: () => null, flush: async () => {} };
    return c.perfHud;
  }

  const silent = perfSilentRequested();
  if (silent) {
    globalThis.__rs3PerfSilent = true;
    // Marks and work counters still record; only the HUD stays unpainted.
    if (!globalThis.__rs3Perf) globalThis.__rs3Perf = { enabled: true, events: [] };
  }
  const pending = [];
  const recent = [];
  const load = { shellMs: null, tasksMs: null, duoMs: null, lcpMs: null, maxInteractionMs: 0, moduleCount: 0, transferKb: 0, warmReload: false };
  let open = readInitialHudFlag();
  let collapsed = false;
  let hudEl = null, fpsEl = null, loadEl = null, listEl = null;
  let rafId = 0, lastFrame = 0, frameSamples = [];
  let sending = false;
  const sentLoad = new Set();
  const interactions = createInteractionTracker(c, sample => {
    if (pending.length < MAX_PENDING) pending.push(sample);
    if (pending.length >= 24 && !globalThis.document.hidden) void flush();
  });
  function discardInteractions() {
    interactions.interrupt();
    for (let index = pending.length - 1; index >= 0; index--) {
      if (Object.hasOwn(interactionLabels, pending[index].action)) pending.splice(index, 1);
    }
  }

  function enqueue(action, durationMs, { cached = false, stages = {} } = {}) {
    if (globalThis.__rs3BenchReadOnly || globalThis.__rs3PerfSilent === true || !Number.isFinite(durationMs) || durationMs < 0) return;
    if (pending.length >= MAX_PENDING) {
      const lowPriority = pending.findIndex(item => item.action === 'client-long-task' || item.outcome);
      if (lowPriority < 0) return;
      pending.splice(lowPriority, 1);
    }
    pending.push({
      action,
      durationMs: Math.round(durationMs * 10) / 10,
      ...(cached ? { cached: true } : {}),
      ...(Object.keys(stages).length ? { stages } : {}),
    });
  }

  function pushEvent(entry) {
    recent.unshift(entry);
    if (recent.length > MAX_EVENTS) recent.length = MAX_EVENTS;
    if (open && !collapsed) renderHud();
  }

  async function flush(onHide = false) {
    if (globalThis.__rs3BenchReadOnly || globalThis.__rs3PerfSilent || c.panelContext?.pickerSession?.stopped
      || c.sessionReadOnly || c.canWrite?.() === false || !pending.length || (!onHide && sending) || !c.state) return;
    c.usage?.refreshPreference?.();
    if (!c.usage?.enabled) discardInteractions();
    if (!pending.length) return;
    const samples = pending.splice(0, MAX_PENDING);
    const body = JSON.stringify({ samples });
    const useScoped = Boolean(c.panelContext?.pickerSession?.enabled);
    if (onHide && !useScoped && typeof globalThis.navigator?.sendBeacon === 'function') {
      try {
        if (globalThis.navigator.sendBeacon('/api/client-timings', new Blob([body], { type: 'application/json' }))) return;
      } catch {}
    }
    sending = true;
    try {
      const fetcher = useScoped ? c.panelContext.pickerSession.fetch : globalThis.fetch;
      if (typeof fetcher === 'function') {
        await fetcher('/api/client-timings', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' }, body, keepalive: true });
      }
    } catch {}
    finally { sending = false; }
  }

  function refreshResources() {
    const res = summarizeResources(globalThis.performance?.getEntriesByType?.('resource') ?? []);
    if (res.moduleCount || res.transferKb) {
      load.moduleCount = res.moduleCount;
      load.transferKb = res.transferKb;
      load.warmReload = res.warmReload;
    }
    return res;
  }

  function snapshot() {
    refreshResources();
    return {
      capturedAt: new Date().toISOString(),
      load: { ...load },
      recent: recent.map(item => ({ ...item })),
    };
  }

  function renderHud() {
    if (!hudEl || !open) return;
    refreshResources();
    if (loadEl) {
      const parts = [
        load.warmReload ? 'Warm' : 'Cold',
        load.moduleCount ? `${load.moduleCount} mods (${load.transferKb} KB)` : null,
        load.shellMs !== null ? `Shell ${fmtMs(load.shellMs)}` : null,
        load.tasksMs !== null ? `Tasks ${fmtMs(load.tasksMs)}` : null,
        load.duoMs !== null ? `Duo ${fmtMs(load.duoMs)}` : null,
        load.lcpMs !== null ? `LCP ${fmtMs(load.lcpMs)}` : null,
        load.maxInteractionMs > 0 ? `Max interact ${fmtMs(load.maxInteractionMs)}` : null,
      ].filter(Boolean);
      loadEl.textContent = parts.join(' · ') || 'Measuring…';
    }
    if (listEl) {
      listEl.replaceChildren();
      if (!recent.length) {
        listEl.append(c.el('div', 'Click around to see live timings.', 'perf-hud-empty'));
      } else {
        for (const item of recent.slice(0, 8)) {
          const row = c.el('div', undefined, 'perf-hud-row');
          const detail = [];
          if (item.status && item.status >= 400) detail.push(`HTTP ${item.status}`);
          if (Number.isFinite(item.networkMs)) detail.push(`net ${fmtMs(item.networkMs)}`);
          if (Number.isFinite(item.serverMs)) detail.push(`srv ${fmtMs(item.serverMs)}${item.desc ? ` ${item.desc}` : ''}`);
          if (item.topStage) detail.push(item.topStage);
          const left = c.el('span', item.label, 'perf-hud-label');
          const total = c.el('strong', fmtMs(item.httpMs), item.httpMs >= 1000 ? 'perf-hud-slow' : item.httpMs >= 300 ? 'perf-hud-mid' : 'perf-hud-fast');
          const meta = c.el('span', detail.length ? `(${detail.join(' · ')})` : '', 'perf-hud-meta');
          row.append(left, total, meta);
          listEl.append(row);
        }
      }
    }
  }

  function stopFps() {
    if (rafId && typeof globalThis.cancelAnimationFrame === 'function') globalThis.cancelAnimationFrame(rafId);
    rafId = 0; lastFrame = 0; frameSamples = [];
  }

  function startFps() {
    stopFps();
    if (!open || typeof globalThis.requestAnimationFrame !== 'function') return;
    let lastPaint = 0;
    const tick = now => {
      if (!open) { stopFps(); return; }
      if (lastFrame > 0) {
        const dt = now - lastFrame;
        if (dt > 0 && dt < 2000) frameSamples.push(dt);
        if (frameSamples.length > 60) frameSamples.shift();
      }
      lastFrame = now;
      if (fpsEl && now - lastPaint >= 400 && frameSamples.length >= 5) {
        lastPaint = now;
        const sorted = [...frameSamples].sort((a, b) => a - b);
        const avg = sorted.reduce((s, v) => s + v, 0) / sorted.length;
        const p95 = sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * 0.95))];
        const fps = Math.min(240, Math.round(1000 / Math.max(1, avg)));
        fpsEl.textContent = `${fps} fps · p95 ${p95.toFixed(1)}ms`;
      }
      rafId = globalThis.requestAnimationFrame(tick);
    };
    rafId = globalThis.requestAnimationFrame(tick);
  }

  function mountHud() {
    if (hudEl || !globalThis.document.body) return;
    hudEl = c.el('aside', undefined, 'perf-hud');
    hudEl.id = 'perf-hud';
    hudEl.setAttribute('aria-label', 'Performance timings');
    const head = c.el('div', undefined, 'perf-hud-head');
    const title = c.el('strong', 'Perf HUD');
    fpsEl = c.el('span', '— fps', 'perf-hud-fps');
    const controls = c.el('div', undefined, 'perf-hud-controls');
    const copyBtn = c.el('button', 'Copy', 'perf-hud-btn');
    copyBtn.type = 'button';
    copyBtn.addEventListener('click', async () => {
      try {
        await globalThis.navigator?.clipboard?.writeText(JSON.stringify(snapshot(), null, 2));
        copyBtn.textContent = 'Copied';
        setTimeout(() => { copyBtn.textContent = 'Copy'; }, 1200);
      } catch {}
    });
    const foldBtn = c.el('button', '−', 'perf-hud-btn');
    foldBtn.type = 'button';
    foldBtn.title = 'Collapse or expand';
    foldBtn.addEventListener('click', () => {
      collapsed = !collapsed;
      hudEl.classList.toggle('perf-hud-collapsed', collapsed);
      foldBtn.textContent = collapsed ? '+' : '−';
      if (!collapsed) renderHud();
    });
    const closeBtn = c.el('button', '×', 'perf-hud-btn');
    closeBtn.type = 'button';
    closeBtn.title = 'Close Perf HUD (Alt+Shift+P)';
    closeBtn.addEventListener('click', () => setOpen(false));
    controls.append(copyBtn, foldBtn, closeBtn);
    head.append(title, fpsEl, controls);
    loadEl = c.el('div', 'Measuring…', 'perf-hud-load');
    listEl = c.el('div', undefined, 'perf-hud-list');
    hudEl.append(head, loadEl, listEl);
    globalThis.document.body.append(hudEl);
  }

  function setOpen(next) {
    open = Boolean(next);
    try {
      if (open) globalThis.localStorage?.setItem(PERF_HUD_STORAGE_KEY, '1');
      else globalThis.localStorage?.removeItem(PERF_HUD_STORAGE_KEY);
    } catch {}
    const button = c.$?.('perf-hud-open');
    if (button) button.setAttribute('aria-pressed', String(open));
    if (open) {
      mountHud();
      if (hudEl) hudEl.hidden = false;
      renderHud();
      startFps();
    } else {
      stopFps();
      if (hudEl) hudEl.hidden = true;
    }
  }

  function onMark(name, time, detail = {}) {
    if (name === 'cached-shell-shown' && !sentLoad.has(name)) {
      sentLoad.add(name); load.shellMs = time;
      enqueue('client-load-shell', time, { cached: true });
    } else if (name === 'tasks-shown' && !sentLoad.has(name)) {
      sentLoad.add(name); load.tasksMs = time;
      const res = refreshResources();
      enqueue('client-load-tasks', time, { cached: res.warmReload || detail.cached === true, stages: { moduleCount: res.moduleCount, transferKb: res.transferKb } });
    } else if (name === 'duo-tasks-shown' && !sentLoad.has(name)) {
      sentLoad.add(name); load.duoMs = time;
      refreshResources();
      enqueue('client-load-duo', time, { cached: load.warmReload || detail.cached === true });
    }
    if (open && !collapsed) renderHud();
  }

  function installFetchObserver() {
    if (typeof globalThis.fetch !== 'function' || globalThis.fetch.__rs3PerfWrapped) return;
    const baseFetch = globalThis.fetch;
    const wrapped = async function (input, init) {
      const info = classifyApiRequest(input, init?.method ?? input?.method ?? 'GET', init?.body);
      if (!info) return baseFetch.call(this, input, init);
      const started = globalThis.performance?.now?.() ?? Date.now();
      const response = await baseFetch.call(this, input, init);
      const received = globalThis.performance?.now?.() ?? Date.now();
      const httpMs = Math.max(0, received - started);
      const serverTiming = parseServerTiming(response?.headers?.get?.('server-timing'));
      const serverMs = serverTiming?.totalMs ?? null;
      const networkMs = serverMs !== null ? Math.max(0, httpMs - serverMs) : null;
      const topStageEntry = serverTiming ? Object.entries(serverTiming.stages).sort((a, b) => b[1] - a[1])[0] : null;
      const topStage = topStageEntry ? `${topStageEntry[0]} ${fmtMs(topStageEntry[1])}` : null;
      pushEvent({ label: info.label, status: response?.status ?? 0, httpMs, networkMs, serverMs, desc: serverTiming?.desc ?? null, topStage });
      return response;
    };
    wrapped.__rs3PerfWrapped = true;
    globalThis.fetch = wrapped;
  }

  function installObservers() {
    if (typeof globalThis.PerformanceObserver !== 'function') return;
    try {
      const lcpObs = new globalThis.PerformanceObserver(list => {
        const last = list.getEntries().at(-1);
        if (last && Number.isFinite(last.startTime)) load.lcpMs = last.startTime;
      });
      lcpObs.observe({ type: 'largest-contentful-paint', buffered: true });
    } catch {}
    try {
      const ltObs = new globalThis.PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          if (entry.duration >= 50) enqueue('client-long-task', entry.duration);
        }
      });
      ltObs.observe({ type: 'longtask', buffered: true });
    } catch {}
    try {
      const eventObs = new globalThis.PerformanceObserver(list => {
        for (const entry of list.getEntries()) {
          if (entry.interactionId && entry.duration > load.maxInteractionMs) load.maxInteractionMs = entry.duration;
        }
      });
      eventObs.observe({ type: 'event', durationThreshold: 40, buffered: true });
    } catch {}
  }

  c.onPerfMark?.(onMark);
  installFetchObserver();
  installObservers();
  globalThis.setInterval(() => { void flush(false); }, 30000);
  globalThis.document.addEventListener('visibilitychange', () => {
    if (globalThis.document.visibilityState === 'hidden') {
      interactions.interrupt();
      if (load.lcpMs !== null && !sentLoad.has('lcp')) {
        refreshResources();
        sentLoad.add('lcp');
        enqueue('client-lcp', load.lcpMs, { cached: load.warmReload });
      }
      if (load.maxInteractionMs > 0) { enqueue('client-interaction-max', load.maxInteractionMs); load.maxInteractionMs = 0; }
      void flush(true);
    }
  });
  const button = c.$?.('perf-hud-open');
  if (button) {
    button.setAttribute('aria-pressed', String(open));
    button.addEventListener('click', () => {
      setOpen(!open);
      const menu = button.closest('details');
      if (menu) menu.open = false;
    });
  }
  globalThis.document.addEventListener('keydown', event => {
    if (event.altKey && event.shiftKey && event.code === 'KeyP') {
      event.preventDefault();
      setOpen(!open);
    }
  });
  if (open) setOpen(true);

  c.perfHud = { setOpen, isOpen: () => open, snapshot, flush, interactions, discardInteractions };
  return c.perfHud;
}
