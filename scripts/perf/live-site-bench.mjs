#!/usr/bin/env node
// Real-browser (Chromium/CDP) speed-test runner for the live website or a local server.
// Default mode is strictly read-only (non-GET /api/* requests are aborted at the browser
// CDP Fetch boundary). Write benchmarks (tick, burst, roll) require explicit CLI flags
// --mode full --allow-writes --expect-picker <id> AND a matching active /api/session.
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { openChrome, sleep, until } from './cdp.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_OUT = path.join(ROOT, '.local/perf/live-runs');

const USAGE = `Usage: node scripts/perf/live-site-bench.mjs [options]
  --config PATH            Private JSON config ({ url, joinUrl, cookie, chrome })
  --url URL                Target picker URL (e.g. https://example.invalid/ or http://127.0.0.1:PORT/)
  --mode readonly|full     Benchmark mode (default: readonly)
  --allow-writes           Explicit CLI opt-in required for --mode full
  --expect-picker ID       Required CLI flag with --allow-writes; must match /api/session pickerId
  --expect-character ID    Optional CLI flag; if set, must match /api/session memberId
  --runs N                 Number of iterations (1-10, default 1)
  --label NAME             Run label (e.g. rel64, rel65; default: live)
  --out-dir PATH           Output directory (default: .local/perf/live-runs)
  --compare PATH           Compare this run against a saved baseline JSON file
  --chrome PATH            Chrome/Edge executable path (or CHROME_PATH env var)
  --timeout MS             Per-step timeout in ms (default: 45000)
  --help                   Show this help
`;

export function parseServerTimingHeader(header) {
  if (typeof header !== 'string' || !header.trim()) return null;
  const out = { totalMs: null, desc: null, stages: {} };
  for (const part of header.split(',')) {
    const tokens = part.trim().split(';').map(s => s.trim()).filter(Boolean);
    const name = tokens[0]?.toLowerCase();
    if (!name) continue;
    let dur = null, desc = null;
    for (const param of tokens.slice(1)) {
      const idx = param.indexOf('=');
      if (idx < 0) continue;
      const key = param.slice(0, idx).trim().toLowerCase();
      const val = param.slice(idx + 1).trim().replace(/^"(.*)"$/, '$1');
      if (key === 'dur' && Number.isFinite(Number(val))) dur = Number(val);
      if (key === 'desc') desc = val;
    }
    if (name === 'total') { out.totalMs = dur; out.desc = desc; }
    else if (dur !== null) out.stages[name] = dur;
  }
  return out.totalMs === null && !Object.keys(out.stages).length ? null : out;
}

export function summarizeFrameTimes(deltas = []) {
  const clean = deltas.filter(v => Number.isFinite(v) && v > 0 && v < 5000).sort((a, b) => a - b);
  if (!clean.length) return { frames: 0, p50Ms: 0, p95Ms: 0, maxMs: 0, droppedOver16ms: 0, droppedOver33ms: 0 };
  const pct = p => clean[Math.min(clean.length - 1, Math.floor(clean.length * p))];
  return {
    frames: clean.length,
    p50Ms: Math.round(pct(0.5) * 10) / 10,
    p95Ms: Math.round(pct(0.95) * 10) / 10,
    maxMs: Math.round(clean.at(-1) * 10) / 10,
    droppedOver16ms: clean.filter(v => v > 20).length,
    droppedOver33ms: clean.filter(v => v > 34).length,
  };
}

export function assertWriteCliFlags({ mode, allowWrites, expectPicker }) {
  if (mode !== 'full') return;
  if (!allowWrites) throw new Error('Write benchmarks require explicit --allow-writes on the command line.');
  if (!expectPicker || typeof expectPicker !== 'string') throw new Error('Write benchmarks require explicit --expect-picker <id> on the command line.');
}

export function assertWriteSafety({ mode, allowWrites, expectPicker, actualPickerId, expectCharacter, actualCharacterId }) {
  assertWriteCliFlags({ mode, allowWrites, expectPicker });
  if (mode !== 'full') return;
  if (!actualPickerId || actualPickerId !== expectPicker) {
    throw new Error(`Refusing write benchmark: active picker (${actualPickerId ?? 'none'}) does not match --expect-picker (${expectPicker}).`);
  }
  if (expectCharacter && actualCharacterId !== expectCharacter) {
    throw new Error(`Refusing write benchmark: active character (${actualCharacterId ?? 'none'}) does not match --expect-character (${expectCharacter}).`);
  }
}

export function median(values) {
  const clean = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!clean.length) return null;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 ? clean[mid] : Math.round(((clean[mid - 1] + clean[mid]) / 2) * 10) / 10;
}

const COMPARE_METRICS = [
  ['Cold: TTFB (ms)', r => r.cold?.ttfbMs],
  ['Cold: Shell shown (ms)', r => r.cold?.shellShownMs],
  ['Cold: Tasks shown (ms)', r => r.cold?.tasksShownMs],
  ['Cold: Duo tasks (ms)', r => r.cold?.duoTasksShownMs],
  ['Cold: JS modules', r => r.cold?.network?.jsModules],
  ['Cold: Transfer (KB)', r => r.cold?.network?.transferKb],
  ['Cold: /api/session calls', r => r.cold?.network?.sessionCalls],
  ['Warm: Tasks shown (ms)', r => r.warm?.tasksShownMs],
  ['Warm: 304 revalidations', r => r.warm?.network?.http304],
  ['Warm: Disk cache hits', r => r.warm?.network?.fromDiskCache],
  ['Warm: Transfer (KB)', r => r.warm?.network?.transferKb],
  ['Map sweep: Frame p95 (ms)', r => r.mapSweep?.p95Ms],
  ['Map sweep: Frame max (ms)', r => r.mapSweep?.maxMs],
  ['Map sweep: Layouts', r => r.mapSweep?.layoutDelta],
  ['Map sweep: Style recalcs', r => r.mapSweep?.recalcStyleDelta],
  ['Chunk Tasks click (ms)', r => r.chunkTasks?.clickToPaintMs],
  ['Preview #1 click (ms)', r => r.previewFirst?.clickToPaintMs],
  ['Preview #2 click (ms)', r => r.previewSecond?.clickToPaintMs],
  ['Preview #1 revisit (ms)', r => r.previewRevisit?.clickToPaintMs],
  ['Search filter (ms)', r => r.search?.inputToPaintMs],
  ['Tick: optimistic (ms)', r => r.writes?.singleTick?.optimisticMs],
  ['Tick: settled (ms)', r => r.writes?.singleTick?.settledMs],
  ['Burst 5 ticks (ms)', r => r.writes?.burst5?.totalMs],
  ['Roll: revealed (ms)', r => r.writes?.roll?.revealMs],
  ['Roll: settled (ms)', r => r.writes?.roll?.settledMs],
];

export function compareSummaries(baseline, current) {
  const rows = [];
  for (const [label, getter] of COMPARE_METRICS) {
    const before = getter(baseline);
    const after = getter(current);
    if (before == null && after == null) continue;
    const delta = typeof before === 'number' && typeof after === 'number' ? Math.round((after - before) * 10) / 10 : null;
    const pct = delta !== null && before > 0 ? Math.round((delta / before) * 1000) / 10 : null;
    rows.push({ label, before, after, delta, pct });
  }
  return rows;
}

export function formatComparisonMarkdown(baseline, current) {
  const rows = compareSummaries(baseline, current);
  const bLabel = baseline.label ?? 'baseline', cLabel = current.label ?? 'current';
  const lines = [
    `| Metric | ${bLabel} | ${cLabel} | Delta |`,
    `| --- | ---: | ---: | ---: |`,
  ];
  for (const row of rows) {
    const fmt = v => (v == null ? '—' : String(v));
    const deltaText = row.delta == null ? '—' : `${row.delta > 0 ? '+' : ''}${row.delta}${row.pct !== null ? ` (${row.pct > 0 ? '+' : ''}${row.pct}%)` : ''}`;
    lines.push(`| ${row.label} | ${fmt(row.before)} | ${fmt(row.after)} | ${deltaText} |`);
  }
  return lines.join('\n');
}

async function findChrome(explicit) {
  const candidates = [
    explicit,
    process.env.CHROME_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
  ].filter(Boolean);
  for (const file of candidates) {
    try { await access(file); return file; } catch {}
  }
  throw new Error('Chrome/Edge executable not found. Pass --chrome <path> or set CHROME_PATH.');
}

export function parseCli(args) {
  const opts = { mode: 'readonly', allowWrites: false, runs: 1, label: 'live', outDir: DEFAULT_OUT, timeout: 45000 };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--allow-writes') { opts.allowWrites = true; continue; }
    const val = args[++i];
    if (!val || val.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--config') opts.config = path.resolve(val);
    else if (arg === '--url') opts.url = val;
    else if (arg === '--mode') opts.mode = val;
    else if (arg === '--expect-picker') opts.expectPicker = val;
    else if (arg === '--expect-character') opts.expectCharacter = val;
    else if (arg === '--runs') opts.runs = Number(val);
    else if (arg === '--label') opts.label = val;
    else if (arg === '--out-dir') opts.outDir = path.resolve(val);
    else if (arg === '--compare') opts.compare = path.resolve(val);
    else if (arg === '--chrome') opts.chrome = path.resolve(val);
    else if (arg === '--timeout') opts.timeout = Number(val);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!['readonly', 'full'].includes(opts.mode)) throw new Error('--mode must be readonly or full.');
  if (!Number.isInteger(opts.runs) || opts.runs < 1 || opts.runs > 10) throw new Error('--runs must be 1..10.');
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(opts.label)) throw new Error('Invalid --label.');
  assertWriteCliFlags(opts);
  return opts;
}

export function attachNetworkTracker(chrome, { blockWrites = false } = {}) {
  let requests = new Map();
  let pendingWireStatus = new Map();
  let sessionCalls = 0;
  let blockedWrites = 0;
  let apiTimings = [];

  function reset() {
    requests = new Map();
    pendingWireStatus = new Map();
    sessionCalls = 0;
    blockedWrites = 0;
    apiTimings = [];
  }

  const onEvent = message => {
    const { method, params } = message;
    if (method === 'Fetch.requestPaused') {
      const reqMethod = String(params.request?.method ?? 'GET').toUpperCase();
      if (blockWrites && reqMethod !== 'GET' && reqMethod !== 'HEAD') {
        blockedWrites++;
        void chrome.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Aborted' }).catch(() => {});
      } else {
        void chrome.send('Fetch.continueRequest', { requestId: params.requestId }).catch(() => {});
      }
      return;
    }
    if (method === 'Network.responseReceivedExtraInfo') {
      // Chromium can expose the cached 200 response in responseReceived while
      // responseReceivedExtraInfo carries the actual wire 304 (in either order).
      if (!Number.isInteger(params?.statusCode)) return;
      const item = requests.get(params.requestId);
      if (item) item.wireStatus = params.statusCode;
      else pendingWireStatus.set(params.requestId, params.statusCode);
      return;
    }
    if (method === 'Network.requestWillBeSent') {
      const url = params.request?.url ?? '';
      const item = {
        url,
        isJs: /\.mjs(?:$|\?)/.test(url),
        wireStatus: pendingWireStatus.get(params.requestId) ?? null,
        responseStatus: null,
        received: false,
        fromDiskCache: false,
        fromServiceWorker: false,
        transferBytes: 0,
      };
      pendingWireStatus.delete(params.requestId);
      requests.set(params.requestId, item);
      if (/\/api\/(?:pickers\/[^/]+\/)?session(?:$|\?)/.test(url)) sessionCalls++;
    } else if (method === 'Network.requestServedFromCache') {
      const item = requests.get(params.requestId);
      if (item) item.fromDiskCache = true;
    } else if (method === 'Network.responseReceived') {
      const resp = params.response ?? {};
      let item = requests.get(params.requestId);
      if (!item) {
        const url = resp.url ?? '';
        item = {
          url,
          isJs: /\.mjs(?:$|\?)/.test(url),
          wireStatus: pendingWireStatus.get(params.requestId) ?? null,
          responseStatus: null,
          received: false,
          fromDiskCache: false,
          fromServiceWorker: false,
          transferBytes: 0,
        };
        pendingWireStatus.delete(params.requestId);
        requests.set(params.requestId, item);
      }
      item.received = true;
      item.responseStatus = resp.status ?? null;
      item.fromDiskCache ||= Boolean(resp.fromDiskCache || resp.fromPrefetchCache);
      item.fromServiceWorker ||= Boolean(resp.fromServiceWorker);
      const headers = Object.fromEntries(Object.entries(resp.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
      const st = parseServerTimingHeader(headers['server-timing']);
      if (st && /\/api\//.test(item.url)) {
        const pathname = new URL(item.url).pathname.replace(/^\/api\/pickers\/[^/]+(?=\/)/, '/api');
        apiTimings.push({ route: pathname, status: item.wireStatus ?? resp.status, ...st });
      }
    } else if (method === 'Network.loadingFinished') {
      const item = requests.get(params.requestId);
      const len = Number(params.encodedDataLength) || 0;
      if (item && !item.fromDiskCache && len > 0) item.transferBytes = len;
    }
  };
  chrome.listeners.add(onEvent);
  return {
    reset,
    snapshot() {
      let totalRequests = 0, jsModules = 0, http200 = 0, http304 = 0, fromDiskCache = 0, transferBytes = 0, jsTransferBytes = 0;
      for (const item of requests.values()) {
        if (!item.received) continue;
        totalRequests++;
        if (item.isJs) jsModules++;
        const status = item.wireStatus ?? item.responseStatus;
        if (status === 304) http304++;
        else if (item.fromDiskCache || item.fromServiceWorker) fromDiskCache++;
        else if (status >= 200 && status < 300) http200++;
        if (!item.fromDiskCache && item.transferBytes > 0) {
          transferBytes += item.transferBytes;
          if (item.isJs) jsTransferBytes += item.transferBytes;
        }
      }
      return {
        totalRequests,
        jsModules,
        http200,
        http304,
        fromDiskCache,
        transferKb: Math.round(transferBytes / 102.4) / 10,
        jsTransferKb: Math.round(jsTransferBytes / 102.4) / 10,
        sessionCalls,
        blockedWrites,
        apiTimings: apiTimings.slice(-20),
      };
    },
    detach() { chrome.listeners.delete(onEvent); },
  };
}

async function getMetricMap(chrome) {
  const { metrics } = await chrome.send('Performance.getMetrics');
  return Object.fromEntries(metrics.map(m => [m.name, m.value]));
}

export function scopedHeadersFromUrl(href, session = null) {
  const headers = {};
  if (session?.multiPicker) {
    const picker = session.pickerRoute ?? session.pickerId;
    if (picker) headers['X-Picker-Id'] = picker;
    if (session.characterId) headers['X-Character-Id'] = session.characterId;
    return headers;
  }
  try {
    const url = new URL(href);
    const character = url.searchParams.get('character');
    const group = /^\/pickers\/(p_[0-9a-f]{32})\//.exec(url.pathname)?.[1];
    if (character) headers['X-Character-Id'] = character;
    if (group) headers['X-Picker-Id'] = group;
  } catch {}
  return headers;
}

export function extractCommandReceiptRevision(payload) {
  const receiptRev = payload?.receipt?.revision;
  if (Number.isInteger(receiptRev)) return receiptRev;
  const stateRev = payload?.state?.revision ?? payload?.revision;
  return Number.isInteger(stateRev) ? stateRev : null;
}

export function selectSurfaceSearchRowIndex(rows, chunkId) {
  const target = String(chunkId);
  const exactPrefix = new RegExp(`^\\s*${target.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:\\s*·|$)`);
  const exactIdx = rows.findIndex(r => exactPrefix.test(r.title || ''));
  if (exactIdx >= 0) return exactIdx;
  const surfaceIdx = rows.findIndex(r => /Surface chunk/i.test(r.subtitle || r.text || ''));
  if (surfaceIdx >= 0) return surfaceIdx;
  return rows.length ? 0 : -1;
}

async function readScopedJson(chrome, apiPath, session = null) {
  return chrome.evaluate(`(async () => {
    const session = ${JSON.stringify(session ? { multiPicker: Boolean(session.multiPicker), pickerRoute: session.pickerRoute ?? null, pickerId: session.pickerId ?? null, characterId: session.characterId ?? null } : null)};
    const headers = {};
    if (session?.multiPicker) {
      const picker = session.pickerRoute ?? session.pickerId;
      if (picker) headers['X-Picker-Id'] = picker;
      if (session.characterId) headers['X-Character-Id'] = session.characterId;
    } else {
      const url = new URL(location.href);
      const character = url.searchParams.get('character');
      const group = /^\\/pickers\\/(p_[0-9a-f]{32})\\//.exec(url.pathname)?.[1];
      if (character) headers['X-Character-Id'] = character;
      if (group) headers['X-Picker-Id'] = group;
    }
    const r = await fetch(${JSON.stringify(apiPath)}, { credentials: 'same-origin', headers });
    return r.ok ? r.json() : null;
  })().catch(() => null)`);
}

async function readRevision(chrome, session = null) {
  const data = await readScopedJson(chrome, '/api/state?view=play-v1', session);
  return data?.state?.revision ?? data?.revision ?? null;
}

async function measureLoad(chrome, net, url, { clearCache, timeout }) {
  if (clearCache) await chrome.send('Network.clearBrowserCache');
  net.reset();
  await chrome.send('Page.navigate', { url });
  await until(() => chrome.evaluate(`Boolean(document.getElementById('active-tasks') && globalThis.__rs3Perf?.events?.some(e => e.name === 'tasks-shown' || e.name === 'duo-tasks-shown'))`), timeout, 100, 'tasks-shown');
  await sleep(300);
  const page = await chrome.evaluate(`(() => {
    const nav = performance.getEntriesByType('navigation')[0];
    const firstMark = name => {
      const m = (globalThis.__rs3Perf?.events ?? []).find(e => e.name === name);
      return m ? Math.round(m.time * 10) / 10 : null;
    };
    return {
      ttfbMs: nav ? Math.round(nav.responseStart * 10) / 10 : null,
      domContentLoadedMs: nav ? Math.round(nav.domContentLoadedEventEnd * 10) / 10 : null,
      shellShownMs: firstMark('cached-shell-shown'),
      stateAdoptedMs: firstMark('state-adopted'),
      tasksShownMs: firstMark('tasks-shown'),
      duoTasksShownMs: firstMark('duo-tasks-shown'),
      marksCount: (globalThis.__rs3Perf?.events ?? []).length,
    };
  })()`);
  return { ...page, network: net.snapshot() };
}

async function measureMapSweep(chrome) {
  const box = await chrome.evaluate(`(() => {
    const el = document.getElementById('map-panel') || document.querySelector('canvas');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    return { x: r.left + r.width * 0.35, y: r.top + r.height * 0.35, w: r.width, h: r.height };
  })()`);
  if (!box) return null;
  const before = await getMetricMap(chrome);
  await chrome.evaluate(`(() => {
    globalThis.__benchFrames = [];
    globalThis.__benchRunning = true;
    let last = 0;
    const tick = now => {
      if (last > 0) globalThis.__benchFrames.push(now - last);
      last = now;
      if (globalThis.__benchRunning) requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  })()`);
  for (let i = 0; i < 30; i++) {
    const x = Math.round(box.x + Math.sin(i / 4) * 110);
    const y = Math.round(box.y + Math.cos(i / 5) * 80);
    await chrome.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
    await sleep(25);
  }
  await chrome.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Math.round(box.x), y: Math.round(box.y), deltaX: 0, deltaY: -120 });
  await sleep(120);
  await chrome.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: Math.round(box.x), y: Math.round(box.y), deltaX: 0, deltaY: 120 });
  await sleep(200);
  const frames = await chrome.evaluate(`(() => { globalThis.__benchRunning = false; return globalThis.__benchFrames ?? []; })()`);
  const after = await getMetricMap(chrome);
  return {
    ...summarizeFrameTimes(frames),
    layoutDelta: Math.round((after.LayoutCount ?? 0) - (before.LayoutCount ?? 0)),
    recalcStyleDelta: Math.round((after.RecalcStyleCount ?? 0) - (before.RecalcStyleCount ?? 0)),
  };
}

async function openChunkBySearch(chrome, chunkId, timeout) {
  // Close any open chunk panel first so we never mistake a previously open panel for the new target.
  await chrome.evaluate(`document.getElementById('chunk-close')?.click()`);
  await until(() => chrome.evaluate(`Boolean(!document.getElementById('chunk-info') || document.getElementById('chunk-info').hidden)`), timeout, 50, 'chunk panel closed');
  await chrome.evaluate(`document.getElementById('search-open')?.click()`);
  await until(() => chrome.evaluate(`Boolean(document.querySelector('#tool-dialog input[type="search"], #tool-dialog input'))`), timeout, 50, 'search dialog');
  const beforeSig = await chrome.evaluate(`(() => {
    const rows = [...document.querySelectorAll('#tool-dialog .search-result')];
    return rows.length + '|' + (rows[0]?.textContent || '');
  })()`);
  await chrome.evaluate(`(() => {
    const input = document.querySelector('#tool-dialog input[type="search"], #tool-dialog input');
    input.value = ${JSON.stringify(String(chunkId))};
    input.dispatchEvent(new Event('input', { bubbles: true }));
  })()`);
  // Wait past screen-search.mjs's 120 ms debounce and require settled search results.
  // matchingSearchChunks() orders exact-ID surface matches first; never substring-match
  // an interior like "12850-1" over the exact surface chunk whose label omits the ID when Advanced is off.
  await sleep(160);
  await until(() => chrome.evaluate(`(() => {
    const box = document.querySelector('#tool-dialog .search-results');
    if (box?.getAttribute('aria-busy') === 'true') return false;
    const rows = [...document.querySelectorAll('#tool-dialog .search-result')];
    if (!rows.length || !rows[0].querySelector('button')) return false;
    const sig = rows.length + '|' + (rows[0]?.textContent || '');
    return sig !== ${JSON.stringify(beforeSig)} || rows.length <= 5;
  })()`), timeout, 50, `search result for chunk ${chunkId}`);
  await chrome.evaluate(`(() => {
    const target = ${JSON.stringify(String(chunkId))};
    const exactPrefix = new RegExp('^\\\\s*' + target.replace(/[.*+?^\${}()|[\\]\\\\]/g, '\\\\$&') + '(?:\\\\s*·|$)');
    const rows = [...document.querySelectorAll('#tool-dialog .search-result')];
    const match = rows.find(row => exactPrefix.test(row.querySelector('.search-result-title')?.textContent || ''))
      || rows.find(row => /Surface chunk/i.test(row.querySelector('small')?.textContent || ''))
      || rows[0];
    const btn = match?.querySelector('button');
    if (!btn) throw new Error('Chunk View button not found in search');
    btn.click();
  })()`);
  await until(() => chrome.evaluate(`Boolean(document.getElementById('chunk-info') && !document.getElementById('chunk-info').hidden)`), timeout, 50, `chunk panel for ${chunkId}`);
}

async function measureChunkTab(chrome, net, tabId, timeout) {
  net.reset();
  const start = performance.now();
  const clicked = await chrome.evaluate(`(() => {
    const tab = document.querySelector('#chunk-info [data-tab=${JSON.stringify(tabId)}]');
    if (!tab) return false;
    tab.click();
    return true;
  })()`);
  if (!clicked) return null;
  await until(() => chrome.evaluate(`(() => {
    const panel = document.getElementById('chunk-info');
    if (!panel || panel.hidden) return false;
    const text = panel.textContent || '';
    return !/Working out|Loading|Checking|Calculating/i.test(text);
  })()`), timeout, 50, `chunk tab ${tabId}`);
  await chrome.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
  return {
    clickToPaintMs: Math.round((performance.now() - start) * 10) / 10,
    network: net.snapshot(),
  };
}

async function measureSearchFilter(chrome) {
  return chrome.evaluate(`(async () => {
    const input = document.getElementById('task-filter');
    if (!input || input.hidden) return null;
    const start = performance.now();
    input.value = 'mine';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 120));
    await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    const ms = Math.round((performance.now() - start) * 10) / 10;
    input.value = '';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await new Promise(r => setTimeout(r, 120));
    await new Promise(r => requestAnimationFrame(r));
    return { inputToPaintMs: ms };
  })()`);
}

async function installCommandRecorder(chrome) {
  await chrome.evaluate(`(() => {
    if (globalThis.__benchCmdSpyInstalled) return;
    globalThis.__benchCmdSpyInstalled = true;
    globalThis.__benchCommittedRevisions = [];
    globalThis.__benchSeenRequestIds = new Set();
    globalThis.__benchPendingCommands = new Set();
    const orig = globalThis.fetch;
    globalThis.fetch = function (input, init) {
      const href = typeof input === 'string' ? input : input?.url ?? '';
      const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
      let isNonUndoCommand = false, requestId = null;
      if (method === 'POST' && /\\/api\\/(?:pickers\\/[^/]+\\/)?command(?:$|\\?)/.test(href)) {
        let isUndo = false;
        if (typeof init?.body === 'string') {
          try {
            const parsed = JSON.parse(init.body);
            isUndo = parsed?.command?.type === 'undo';
            if (typeof parsed?.requestId === 'string' && parsed.requestId) requestId = parsed.requestId;
          } catch {}
        }
        isNonUndoCommand = !isUndo;
      }
      const respPromise = orig.call(this, input, init);
      if (isNonUndoCommand) {
        const track = (async () => {
          try {
            const resp = await respPromise;
            if (!resp?.ok) return;
            const data = await resp.clone().json().catch(() => null);
            const rev = Number.isInteger(data?.receipt?.revision)
              ? data.receipt.revision
              : (Number.isInteger(data?.state?.revision) ? data.state.revision : (Number.isInteger(data?.revision) ? data.revision : null));
            if (requestId && globalThis.__benchSeenRequestIds.has(requestId)) return;
            if (requestId) globalThis.__benchSeenRequestIds.add(requestId);
            if (Number.isInteger(rev) && !globalThis.__benchCommittedRevisions.includes(rev)) {
              globalThis.__benchCommittedRevisions.push(rev);
            }
          } catch {}
        })();
        globalThis.__benchPendingCommands.add(track);
        track.finally(() => globalThis.__benchPendingCommands.delete(track));
      }
      return respPromise;
    };
  })()`);
}

async function undoExactRevisions(chrome, targetRevisions, session) {
  if (!targetRevisions.length) return;
  let lastRevision = -1;
  for (const undoRevision of [...targetRevisions].reverse()) {
    const currentRev = await readRevision(chrome, session);
    if (!Number.isInteger(currentRev)) throw new Error(`Cleanup failed: unable to read current revision before undoing ${undoRevision}.`);
    const outcome = await chrome.evaluate(`(async () => {
      const session = ${JSON.stringify(session ? { multiPicker: Boolean(session.multiPicker), pickerRoute: session.pickerRoute ?? null, pickerId: session.pickerId ?? null, characterId: session.characterId ?? null } : null)};
      const headers = { 'Content-Type': 'application/json' };
      if (session?.multiPicker) {
        const picker = session.pickerRoute ?? session.pickerId;
        if (picker) headers['X-Picker-Id'] = picker;
        if (session.characterId) headers['X-Character-Id'] = session.characterId;
      } else {
        const url = new URL(location.href);
        const character = url.searchParams.get('character');
        const group = /^\\/pickers\\/(p_[0-9a-f]{32})\\//.exec(url.pathname)?.[1];
        if (character) headers['X-Character-Id'] = character;
        if (group) headers['X-Picker-Id'] = group;
      }
      const resp = await fetch('/api/command', {
        method: 'POST',
        credentials: 'same-origin',
        headers,
        body: JSON.stringify({ expectedRevision: ${currentRev}, command: { type: 'undo', undoRevision: ${undoRevision} } }),
      });
      if (!resp.ok) return { ok: false, status: resp.status, text: await resp.text().catch(() => '') };
      const data = await resp.json().catch(() => null);
      const revision = [data?.receipt?.revision, data?.state?.revision, data?.revision].find(Number.isInteger) ?? null;
      return { ok: true, status: resp.status, text: '', revision };
    })()`);
    if (!outcome?.ok) {
      throw new Error(`Cleanup failed undoing benchmark revision ${undoRevision}: HTTP ${outcome?.status} ${outcome?.text ?? ''}`.trim());
    }
    if (Number.isInteger(outcome.revision)) lastRevision = Math.max(lastRevision, outcome.revision);
  }
  // Later write benchmarks (roll) must not start from a stale client revision
  // before the server-sent stream delivers these cleanup undos to the page.
  if (lastRevision < 0) return;
  await chrome.evaluate(`(async () => {
    if (!globalThis.__rs3Perf?.events) return false;
    const deadline = performance.now() + 10000;
    while (performance.now() < deadline) {
      if (globalThis.__rs3Perf.events.some(e => e.name === 'state-adopted' && (e.detail?.revision ?? e.revision ?? -1) >= ${lastRevision})) return true;
      await new Promise(r => setTimeout(r, 50));
    }
    return false;
  })()`);
}

async function drainCommittedCommands(chrome, settleMs = 10000) {
  const res = await chrome.evaluate(`(async () => {
    const pending = [...(globalThis.__benchPendingCommands ?? [])];
    if (pending.length) {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise(r => setTimeout(r, ${Math.max(1000, Math.min(settleMs, 15000))})),
      ]);
    }
    const out = [...(globalThis.__benchCommittedRevisions ?? [])];
    globalThis.__benchCommittedRevisions = [];
    return { revisions: out, stillPending: (globalThis.__benchPendingCommands?.size ?? 0) };
  })()`);
  return { revisions: res?.revisions ?? [], stillPending: res?.stillPending ?? 0 };
}

async function cleanupCommittedWrites(chrome, session, settleMs) {
  const { revisions, stillPending } = await drainCommittedCommands(chrome, settleMs);
  await undoExactRevisions(chrome, revisions, session);
  if (stillPending > 0) {
    throw new Error(`Cleanup failed: ${stillPending} in-flight command(s) did not settle before cleanup.`);
  }
}

async function measureWrites(chrome, net, session, timeout) {
  await installCommandRecorder(chrome);
  const results = {};

  // In group/duo view, clicking a task checkbox opens the player chooser instead of ticking directly.
  // Temporarily switch to personal view for direct tick benchmarks and restore in finally.
  const wasGroupView = await chrome.evaluate(`Boolean(document.getElementById('group-view')?.checked)`);
  try {
    if (wasGroupView) {
      await chrome.evaluate(`(() => { const g = document.getElementById('group-view'); if (g?.checked) g.click(); })()`);
      await until(() => chrome.evaluate(`Boolean(document.querySelector('#active-tasks input[type="checkbox"]:not(:disabled)'))`), timeout, 80, 'personal task view');
      await sleep(120);
    }

    // 1. Single task tick + exact target-revision Undo
    const hasCheckbox = await chrome.evaluate(`Boolean(document.querySelector('#active-tasks input[type="checkbox"]:not(:checked):not(:disabled)'))`);
    if (hasCheckbox) {
      await drainCommittedCommands(chrome, 2000);
      try {
        net.reset();
        const beforeEvents = await chrome.evaluate(`(globalThis.__rs3Perf?.events ?? []).length`);
        const t0 = performance.now();
        const optimisticMs = await chrome.evaluate(`(async () => {
          const cb = document.querySelector('#active-tasks input[type="checkbox"]:not(:checked):not(:disabled)');
          const s = performance.now();
          cb.click();
          await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
          return Math.round((performance.now() - s) * 10) / 10;
        })()`);
        await until(() => chrome.evaluate(`(globalThis.__benchCommittedRevisions?.length ?? 0) >= 1`), timeout, 80, 'single tick commit');
        // Wait for refreshed tasks (inline or follow-up fetch) before recording settledMs and undoing.
        await until(() => chrome.evaluate(`(globalThis.__rs3Perf?.events ?? []).slice(${beforeEvents}).some(e => e.name === 'tasks-shown' || e.name === 'duo-tasks-shown')`), timeout, 80, 'single tick tasks settled');
        await chrome.evaluate(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`);
        const settledMs = Math.round((performance.now() - t0) * 10) / 10;
        results.singleTick = { optimisticMs, settledMs, network: net.snapshot() };
      } finally {
        await cleanupCommittedWrites(chrome, session, timeout);
      }
      await sleep(150);
    }

    // 2. 5-task rapid burst + exact target-revision Undo
    const fiveReady = await chrome.evaluate(`document.querySelectorAll('#active-tasks input[type="checkbox"]:not(:checked):not(:disabled)').length >= 5`);
    if (fiveReady) {
      await drainCommittedCommands(chrome, 2000);
      try {
        net.reset();
        const t0 = performance.now();
        for (let i = 0; i < 5; i++) {
          await chrome.evaluate(`(() => {
            const list = document.querySelectorAll('#active-tasks input[type="checkbox"]:not(:checked):not(:disabled)');
            if (list[0]) list[0].click();
          })()`);
          await sleep(60);
        }
        await until(() => chrome.evaluate(`(globalThis.__benchCommittedRevisions?.length ?? 0) >= 5`), timeout, 100, 'burst 5 ticks commit');
        results.burst5 = { totalMs: Math.round((performance.now() - t0) * 10) / 10, network: net.snapshot() };
      } finally {
        await cleanupCommittedWrites(chrome, session, timeout);
      }
      await sleep(150);
    }

    // 3. Chunk roll + exact target-revision Undo
    const canRoll = await chrome.evaluate(`Boolean(document.getElementById('pick') && !document.getElementById('pick').disabled && !document.getElementById('pick').hidden)`);
    if (canRoll) {
      await drainCommittedCommands(chrome, 2000);
      try {
        net.reset();
        const beforeEvents = await chrome.evaluate(`(globalThis.__rs3Perf?.events ?? []).length`);
        let t0 = performance.now();
        await chrome.evaluate(`document.getElementById('pick').click()`);
        // If the "Ask before rolling" preference is enabled, confirm the dialog before waiting on commit.
        const confirmDeadline = Date.now() + 600;
        while (Date.now() < confirmDeadline) {
          const state = await chrome.evaluate(`(() => {
            if ((globalThis.__benchCommittedRevisions?.length ?? 0) >= 1 || (globalThis.__benchPendingCommands?.size ?? 0) > 0) return 'started';
            const dialog = document.getElementById('tool-dialog');
            if (dialog?.open) {
              const btn = [...dialog.querySelectorAll('button')].find(b => /Roll now/i.test(b.textContent || ''));
              if (btn && !btn.disabled) { btn.click(); return 'confirmed'; }
            }
            return 'waiting';
          })()`);
          if (state === 'confirmed') { t0 = performance.now(); break; }
          if (state === 'started') break;
          await sleep(40);
        }
        await until(() => chrome.evaluate(`(globalThis.__benchCommittedRevisions?.length ?? 0) >= 1`), timeout, 80, 'roll commit');
        const revealMs = Math.round((performance.now() - t0) * 10) / 10;
        await until(() => chrome.evaluate(`(globalThis.__rs3Perf?.events ?? []).slice(${beforeEvents}).some(e => e.name === 'tasks-shown' || e.name === 'duo-tasks-shown')`), timeout, 80, 'roll tasks settled');
        const settledMs = Math.round((performance.now() - t0) * 10) / 10;
        results.roll = { revealMs, settledMs, network: net.snapshot() };
      } finally {
        await cleanupCommittedWrites(chrome, session, timeout);
      }
    }
  } finally {
    if (wasGroupView) {
      await chrome.evaluate(`(() => { const g = document.getElementById('group-view'); if (g && !g.checked) g.click(); })()`).catch(() => {});
    }
  }
  return results;
}

async function runSingleIteration(cfg, opts) {
  const chromeExe = await findChrome(opts.chrome ?? cfg.chrome);
  const profile = await mkdtemp(path.join(os.tmpdir(), 'rs3-live-bench-'));
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const readOnly = opts.mode !== 'full';
  let chrome, net;
  try {
    // Use native WebSocket without Undici's dispatcher hooks so Node 24 and Node 26 both work cleanly.
    class PlainWebSocket extends globalThis.WebSocket { constructor(url) { super(url); } }
    chrome = await openChrome(chromeExe, profile, { signal: controller.signal, extraArgs: ['--window-size=1440,900'] }, { WebSocket: PlainWebSocket });
    await chrome.send('Network.enable');
    await chrome.send('Page.enable');
    await chrome.send('Performance.enable');
    const targetUrl = opts.url ?? cfg.url;
    if (!targetUrl && !cfg.joinUrl) throw new Error('Provide --url or config.url / config.joinUrl.');

    // Install perf hooks and read-only network guards BEFORE the very first navigation (including joinUrl).
    await chrome.send('Page.addScriptToEvaluateOnNewDocument', {
      source: `globalThis.__rs3Perf = { enabled: true, events: [] }; globalThis.__rs3BenchReadOnly = ${Boolean(readOnly)};`,
    });
    net = attachNetworkTracker(chrome, { blockWrites: readOnly });
    if (readOnly) {
      await chrome.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*', requestStage: 'Request' }] });
    }

    // Authenticate first without polluting cold-load cache.
    if (cfg.joinUrl) {
      await chrome.send('Page.navigate', { url: cfg.joinUrl });
      await sleep(1500);
    } else if (cfg.cookie) {
      const origin = new URL(targetUrl).origin;
      for (const pair of cfg.cookie.split(';').map(s => s.trim()).filter(Boolean)) {
        const eq = pair.indexOf('=');
        if (eq > 0) await chrome.send('Network.setCookie', { name: pair.slice(0, eq), value: pair.slice(eq + 1), url: origin });
      }
    }
    const appUrl = targetUrl ?? (await chrome.evaluate('location.href'));

    const cold = await measureLoad(chrome, net, appUrl, { clearCache: true, timeout: opts.timeout });
    const warm = await measureLoad(chrome, net, appUrl, { clearCache: false, timeout: opts.timeout });
    const session = await readScopedJson(chrome, '/api/session');
    const mapSweep = await measureMapSweep(chrome);
    const search = await measureSearchFilter(chrome);

    // Pick 2 eligible candidate chunks from the displayed member's pool (using resolved session scope).
    const st = await readScopedJson(chrome, '/api/state?view=play-v1', session);
    const displayedMember = await chrome.evaluate(`document.getElementById('member')?.value || null`);
    const poolKeys = st?.pools ? Object.keys(st.pools) : [];
    const activeMember = (displayedMember && st?.pools?.[displayedMember]) ? displayedMember
      : (session?.memberId && st?.pools?.[session.memberId]) ? session.memberId
      : (poolKeys[0] ?? null);
    const candidates = activeMember ? (st.pools[activeMember]?.eligible ?? []).slice(0, 2).map(item => item.id ?? item) : [];
    let chunkTasks = null, previewFirst = null, previewSecond = null, previewRevisit = null;
    const resetChunkTabToNeutral = () => chrome.evaluate(`document.querySelector('#chunk-info [data-tab="contents"]')?.click()`).catch(() => {});
    if (candidates.length >= 1) {
      await openChunkBySearch(chrome, candidates[0], opts.timeout);
      chunkTasks = await measureChunkTab(chrome, net, 'tasks', opts.timeout).catch(() => null);
      previewFirst = await measureChunkTab(chrome, net, 'unlock', opts.timeout).catch(() => null);
      await resetChunkTabToNeutral();
    }
    if (candidates.length >= 2) {
      await openChunkBySearch(chrome, candidates[1], opts.timeout);
      previewSecond = await measureChunkTab(chrome, net, 'unlock', opts.timeout).catch(() => null);
      await resetChunkTabToNeutral();
      await openChunkBySearch(chrome, candidates[0], opts.timeout);
      previewRevisit = await measureChunkTab(chrome, net, 'unlock', opts.timeout).catch(() => null);
      await resetChunkTabToNeutral();
    }

    let writes = null;
    if (opts.mode === 'full') {
      assertWriteSafety({
        mode: opts.mode,
        allowWrites: opts.allowWrites,
        expectPicker: opts.expectPicker,
        actualPickerId: session?.pickerId ?? null,
        expectCharacter: opts.expectCharacter,
        actualCharacterId: session?.characterId ?? session?.memberId ?? null,
      });
      writes = await measureWrites(chrome, net, session, opts.timeout);
    }
    return { cold, warm, mapSweep, search, chunkTasks, previewFirst, previewSecond, previewRevisit, writes };
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    net?.detach();
    const closeTimer = setTimeout(() => controller.abort(), 5000);
    closeTimer.unref?.();
    await chrome?.close().catch(() => {}).finally(() => clearTimeout(closeTimer));
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch(() => {});
  }
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); return; }
  const cfgPath = opts.config ?? process.env.RS3_LIVE_BENCH_CONFIG;
  const cfg = cfgPath ? JSON.parse(await readFile(cfgPath, 'utf8')) : {};
  const runs = [];
  for (let i = 0; i < opts.runs; i++) {
    runs.push(await runSingleIteration(cfg, opts));
  }
  const summary = {
    schemaVersion: 1,
    label: opts.label,
    mode: opts.mode,
    capturedAt: new Date().toISOString(),
    runsCount: runs.length,
    ...runs[runs.length - 1],
    runs,
  };
  await mkdir(opts.outDir, { recursive: true });
  const stamp = summary.capturedAt.replace(/[:.]/g, '-');
  const outFile = path.join(opts.outDir, `${opts.label}-${stamp}.json`);
  await writeFile(outFile, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  console.log(`Saved live benchmark receipt: ${outFile}`);
  if (opts.compare) {
    const baseline = JSON.parse(await readFile(opts.compare, 'utf8'));
    console.log('\n' + formatComparisonMarkdown(baseline, summary));
  } else {
    console.log('\n' + formatComparisonMarkdown({ label: 'target', cold: {}, warm: {} }, summary));
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    console.error('Live benchmark failed:', error?.message ?? error);
    process.exitCode = 1;
  });
}
