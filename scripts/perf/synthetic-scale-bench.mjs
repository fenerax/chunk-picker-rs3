#!/usr/bin/env node
// Lane C: local synthetic scale benchmark. Every scenario runs against an
// isolated server child on 127.0.0.1:0 inside a fresh temp workspace that is
// removed in `finally`. It reads and writes synthetic fixtures only: it never
// contacts the live site, never reads a real save and never opens .local/duo.
// Headless Chrome may only resolve 127.0.0.1 (all other hosts fail to resolve).
//
// Receipts: schemaVersion 2 JSON plus a markdown table, per scenario and combined.
import { fork } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openChrome, sleep, until } from './cdp.mjs';
import {
  SCHEMA_VERSION, STEP_BUDGETS, median, spread, detectStalls, findChrome,
  pageBenchRuntime, attachNetworkTracker, attachWorkerObserver, createStepRunner, workDelta,
  readScopedJson, pageStopwatch, measureLoad, measureMapSweep, openChunkBySearch, measureChunkTab,
  installCommandRecorder, drainCommittedCommands, cleanupCommittedWrites, undoThroughUi, measureWrites,
  getMetricMap, liveTimingsDelta,
} from './live-site-bench.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER_ENTRY = path.join(ROOT, 'scripts/perf/synthetic-scale-server.mjs');
const DEFAULT_OUT = path.join(ROOT, '.local/perf/synthetic-runs');
export const SCENARIOS = Object.freeze(['scale', 'duo-sse', 'switching', 'sandbox', 'wake-contention', 'soak']);
export const RECEIPT_KIND = 'synthetic-scale';

const USAGE = `Usage: node scripts/perf/synthetic-scale-bench.mjs [options]

Local-synthetic benchmark (Lane C). Starts an isolated server on 127.0.0.1:0 in a
temp workspace with synthetic worlds only; never touches the live site or saves.

Options:
  --scenarios <csv>     Subset of: ${SCENARIOS.join(', ')} (default: all)
  --quick               Smaller worlds and fewer cycles (smoke profile)
  --label <name>        Receipt label (default: synthetic)
  --out-dir <dir>       Receipt directory (default: .local/perf/synthetic-runs)
  --compare <file>      Compare with an earlier combined receipt
  --chrome <path>       Chrome/Edge executable (default: auto-detect)
  --timeout <ms>        Per-wait timeout (default: 60000)
  --help                Show this help

Scenarios:
  scale            5/50/120-chunk worlds (5/50 with --quick), compact and branching:
                   cold/warm load, map sweep, tick, burst-5, roll, roll-2, Chunk Tasks, Preview #1
  duo-sse          Actor and Observer browsers in Group view: actor click to observer row paint
  switching        Character A->B in one picker; picker hops with cold-open residency (3 pickers, 2 resident)
  sandbox          Enter, toggle, evaluate, then exit mid-evaluation; asserts no stale result leaks
  wake-contention  Calculator idle sleep, then concurrent requests across 2 pickers (queue/wake ms)
  soak             30 cycles (5 with --quick) of map, panel, tick and undo; heap/node/listener growth`;

const round1 = value => Math.round(value * 10) / 10;

export function parseCli(args) {
  const opts = { scenarios: [...SCENARIOS], quick: false, label: 'synthetic', outDir: DEFAULT_OUT, timeout: 60000 };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--quick') { opts.quick = true; continue; }
    const value = args[++i];
    if (!value || value.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--scenarios') {
      const list = value.split(',').map(item => item.trim()).filter(Boolean);
      const unknown = list.filter(item => !SCENARIOS.includes(item));
      if (!list.length || unknown.length) throw new Error(`Unknown scenario(s): ${unknown.join(', ') || '(none)'}. Choose from ${SCENARIOS.join(', ')}.`);
      opts.scenarios = SCENARIOS.filter(item => list.includes(item));
    } else if (arg === '--label') opts.label = value;
    else if (arg === '--out-dir') opts.outDir = path.resolve(value);
    else if (arg === '--compare') opts.compare = path.resolve(value);
    else if (arg === '--chrome') opts.chrome = path.resolve(value);
    else if (arg === '--timeout') opts.timeout = Number(value);
    else throw new Error(`Unknown option: ${arg}`);
  }
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(opts.label)) throw new Error('Invalid --label.');
  if (!Number.isInteger(opts.timeout) || opts.timeout < 5000 || opts.timeout > 600000) throw new Error('--timeout must be 5000..600000 ms.');
  assertSafeOutDir(opts.outDir);
  return opts;
}

/** Receipts never land inside a save directory. */
export function assertSafeOutDir(dir) {
  const parts = path.resolve(dir).split(/[\\/]+/).map(part => part.toLowerCase());
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === '.local' && ['duo', 'data', 'pickers', 'saves'].includes(parts[i + 1])) throw new Error('Refusing an output directory inside a save directory.');
  }
  return true;
}

/** The workspace must be a fresh directory directly under the OS temp root, away from the repository. */
export function assertIsolatedWorkspace(dir, { tmp = os.tmpdir(), root = ROOT, prefix = 'rs3-synthetic-scale-' } = {}) {
  const resolved = path.resolve(dir), base = path.resolve(tmp);
  const relative = path.relative(base, resolved);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative) || relative.includes(path.sep)) throw new Error('Synthetic workspace must sit directly under the OS temp directory.');
  if (!path.basename(resolved).startsWith(prefix)) throw new Error('Unexpected synthetic workspace name.');
  const fromRoot = path.relative(path.resolve(root), resolved);
  if (!fromRoot.startsWith('..') && !path.isAbsolute(fromRoot)) throw new Error('Synthetic workspace must not live inside the repository.');
  if (resolved.split(/[\\/]+/).some(part => part.toLowerCase() === '.local')) throw new Error('Synthetic workspace must not use a .local path.');
  return resolved;
}

// ---------------------------------------------------------------- synthetic worlds

export function cellId(grid, x, y) { return String(x * grid.stride + grid.startId - y); }

export function cellCoordinates(grid, id) {
  const region = Number(id);
  if (!Number.isSafeInteger(region)) return null;
  const x = Math.ceil((region - grid.startId) / grid.stride) || 0;
  const y = x * grid.stride + grid.startId - region;
  return x >= 0 && x < grid.columns && y >= 0 && y < grid.rows ? { x, y } : null;
}

/** Central square of surface cells used as every synthetic map. */
export function syntheticRegion(grid, side = 14) {
  const x0 = Math.max(0, Math.floor((grid.columns - side) / 2)), y0 = Math.max(0, Math.floor((grid.rows - side) / 2));
  const cells = [];
  for (let y = y0; y < Math.min(grid.rows, y0 + side); y++) for (let x = x0; x < Math.min(grid.columns, x0 + side); x++) cells.push(cellId(grid, x, y));
  return { cells, start: cellId(grid, x0 + Math.floor(side / 2), y0 + Math.floor(side / 2)), side };
}

export function gridNeighbours(grid, id, allowed) {
  const at = cellCoordinates(grid, id);
  if (!at) return [];
  return [[1, 0], [-1, 0], [0, 1], [0, -1]]
    .map(([dx, dy]) => ({ x: at.x + dx, y: at.y + dy }))
    .filter(({ x, y }) => x >= 0 && y >= 0 && x < grid.columns && y < grid.rows)
    .map(({ x, y }) => cellId(grid, x, y))
    .filter(next => !allowed || allowed.has(next));
}

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Connected unlocked world of `size` cells grown from `start` inside `cells`.
 * compact: breadth-first by distance (a blob). branching: seeded growth that
 * prefers frontier cells touching exactly one unlocked cell (long corridors).
 */
export function growWorld({ grid, cells, start, size, shape = 'compact', seed = 1 }) {
  const allowed = new Set(cells);
  if (!allowed.has(start)) throw new Error('Start cell is outside the synthetic region.');
  if (!Number.isInteger(size) || size < 1 || size > allowed.size) throw new Error(`World size must be 1..${allowed.size}.`);
  if (!['compact', 'branching'].includes(shape)) throw new Error('Shape must be compact or branching.');
  const world = [start], unlocked = new Set(world);
  if (shape === 'compact') {
    const origin = cellCoordinates(grid, start);
    const distance = id => { const at = cellCoordinates(grid, id); return Math.abs(at.x - origin.x) + Math.abs(at.y - origin.y); };
    const ordered = [...allowed].filter(id => id !== start).sort((a, b) => distance(a) - distance(b) || Number(a) - Number(b));
    // Each distance ring touches the previous one, so the blob stays connected.
    for (const id of ordered) { if (world.length >= size) break; world.push(id); unlocked.add(id); }
    return world;
  }
  const random = mulberry32(seed);
  while (world.length < size) {
    const frontier = [...new Set(world.flatMap(id => gridNeighbours(grid, id, allowed)))].filter(id => !unlocked.has(id));
    if (!frontier.length) break;
    const narrow = frontier.filter(id => gridNeighbours(grid, id, unlocked).length === 1);
    const pool = narrow.length && random() < 0.85 ? narrow : frontier;
    const next = pool[Math.floor(random() * pool.length)];
    world.push(next); unlocked.add(next);
  }
  return world;
}

export function isConnected(grid, ids) {
  const set = new Set(ids), seen = new Set([ids[0]]), queue = [ids[0]];
  while (queue.length) for (const next of gridNeighbours(grid, queue.shift(), set)) if (!seen.has(next)) { seen.add(next); queue.push(next); }
  return seen.size === set.size;
}

function letters(index) {
  let value = index, out = '';
  do { out = String.fromCharCode(65 + (value % 26)) + out; value = Math.floor(value / 26) - 1; } while (value >= 0);
  return out;
}

/**
 * Synthetic definitions for the region: every cell has a letter-only nickname
 * and a rock (two Mining tasks each); every third cell a tree (Woodcutting);
 * every fourth cell a two-cell quest with its east neighbour.
 */
export function syntheticDefinitions(grid, cells) {
  const chunks = {}, mining = {}, woodcutting = {}, quests = {};
  // Active tasks show about one task per skill, so every cell carries several
  // skills and even a 5-chunk world has the five open tasks a burst needs.
  const extra = { Fishing: ['Net spot', 'Spot'], Thieving: ['Pick stall', 'Stall'], Hunter: ['Track trail', 'Trail'] };
  const extras = Object.fromEntries(Object.keys(extra).map(skill => [skill, {}]));
  const allowed = new Set(cells);
  cells.forEach((id, index) => {
    const name = letters(index);
    const object = { [`Rock ${name}`]: 1 };
    if (index % 3 === 0) object[`Tree ${name}`] = 1;
    for (const [skill, [verb, noun]] of Object.entries(extra)) {
      object[`${noun} ${name}`] = 1;
      extras[skill][`${verb} ${name}`] = { Level: 1, Primary: true, Objects: [`${noun} ${name}`] };
    }
    chunks[id] = { Nickname: `Synthetic ${name}`, Object: object };
    mining[`Mine rock ${name}`] = { Level: 1, Primary: true, Objects: [`Rock ${name}`] };
    mining[`Survey rock ${name}`] = { Level: 1, Objects: [`Rock ${name}`] };
    if (index % 3 === 0) woodcutting[`Chop tree ${name}`] = { Level: 1, Primary: true, Objects: [`Tree ${name}`] };
    const pair = gridNeighbours(grid, id, allowed)[0];
    if (index % 4 === 0 && pair) quests[`Synthetic errand ${name}`] = { Chunks: [id, pair], QuestPoints: 1 };
  });
  return { chunks, challenges: { Mining: mining, Woodcutting: woodcutting, ...extras, Quest: quests }, walkableChunks: [...cells], walkableChunksF2P: [...cells] };
}

/** Multi-picker mode still opens the legacy context, which needs two established members. */
const LEGACY_MEMBERS = region => [{ id: 'one', name: 'One', unlocked: [region.start] }, { id: 'two', name: 'Two', unlocked: [region.start] }];

/**
 * Synthetic cells have no cache walking topology and no free-to-play list, so
 * the roll pool uses grid-frontier neighbours with the F2P restriction off.
 */
export const SYNTHETIC_RULES = Object.freeze({ 'roll.neighborMode': 'frontier', 'content.f2p': false });

export function scaleWorlds(quick) {
  const sizes = quick ? [5, 50] : [5, 50, 120];
  return sizes.flatMap(size => ['compact', 'branching'].map(shape => ({ size, shape, name: `${shape}-${size}` })));
}

// ---------------------------------------------------------------- receipts

/** Flattens numeric leaves of a metrics tree into dotted paths. */
export function flattenMetrics(value, prefix = '', out = {}) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, child] of Object.entries(value)) {
    const name = prefix ? `${prefix}.${key}` : key;
    if (typeof child === 'number' && Number.isFinite(child)) out[name] = child;
    else if (child && typeof child === 'object' && !Array.isArray(child)) flattenMetrics(child, name, out);
  }
  return out;
}

/** Budgets for scenario steps: a step named `<scope>:<base>` uses the live budget for `<base>`. */
export const SYNTHETIC_BUDGETS = Object.freeze({
  ...STEP_BUDGETS, mapSweep: 2500, 'duo.actorToObserver': 3000, 'duo.undoToObserver': 3000,
  'switch.character': 3000, 'sandbox.enter': 1500, 'sandbox.evaluate': 6000, 'sandbox.exitToLive': 2500,
  'soak.cycle': 8000,
});

export function scenarioStalls(steps = {}) {
  const budgets = {};
  for (const name of Object.keys(steps)) {
    const base = name.includes(':') ? name.slice(name.lastIndexOf(':') + 1) : name;
    if (SYNTHETIC_BUDGETS[base] !== undefined) budgets[name] = SYNTHETIC_BUDGETS[base];
  }
  return detectStalls([{ steps }], budgets);
}

export function buildScenarioReceipt(scenario, result, { label = 'synthetic', profile = 'full', capturedAt = new Date().toISOString(), environment = {} } = {}) {
  const steps = result?.steps ?? {};
  return {
    schemaVersion: SCHEMA_VERSION, kind: RECEIPT_KIND, scenario, label, profile, capturedAt, environment,
    ...(result?.skipped ? { skipped: result.skipped } : {}),
    metrics: result?.metrics ?? {},
    details: result?.details ?? {},
    ...scenarioStalls(steps),
    steps,
    errors: result?.errors ?? [],
  };
}

export function buildCombinedReceipt(receipts, { label = 'synthetic', profile = 'full', capturedAt = new Date().toISOString(), environment = {} } = {}) {
  const scenarios = Object.fromEntries(receipts.map(receipt => [receipt.scenario, receipt]));
  const stalls = receipts.flatMap(receipt => (receipt.stalls ?? []).map(stall => ({ ...stall, scenario: receipt.scenario })));
  return {
    schemaVersion: SCHEMA_VERSION, kind: RECEIPT_KIND, label, profile, capturedAt, environment,
    scenarios, stallCount: stalls.length, severeStallCount: stalls.filter(stall => stall.severe).length, stalls,
    errorCount: receipts.reduce((sum, receipt) => sum + (receipt.errors?.length ?? 0), 0),
  };
}

/** Accepts a combined receipt or a single scenario receipt; returns { scenario: flat metrics }. */
export function receiptScenarioMetrics(receipt) {
  if (!receipt || typeof receipt !== 'object') return {};
  if (receipt.scenarios && typeof receipt.scenarios === 'object') {
    return Object.fromEntries(Object.entries(receipt.scenarios).map(([name, value]) => [name, flattenMetrics(value?.metrics ?? {})]));
  }
  if (receipt.scenario) return { [receipt.scenario]: flattenMetrics(receipt.metrics ?? {}) };
  return {};
}

export function compareSyntheticReceipts(baseline, current) {
  const before = receiptScenarioMetrics(baseline), after = receiptScenarioMetrics(current);
  const rows = [];
  for (const scenario of SCENARIOS) {
    const b = before[scenario] ?? {}, a = after[scenario] ?? {};
    for (const metric of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort()) {
      const left = b[metric] ?? null, right = a[metric] ?? null;
      const delta = left !== null && right !== null ? round1(right - left) : null;
      const pct = delta !== null && left > 0 ? round1((delta / left) * 100) : null;
      rows.push({ scenario, metric, before: left, after: right, delta, pct });
    }
  }
  return rows;
}

const cell = value => value === null || value === undefined ? '—' : String(value);

export function formatScenarioMarkdown(receipt) {
  const lines = [`### ${receipt.scenario} (${receipt.label}, ${receipt.profile})`, ''];
  if (receipt.skipped) return [...lines, `Skipped: ${receipt.skipped}`].join('\n');
  if (receipt.scenario === 'scale' && receipt.metrics?.worlds) {
    const columns = [['cold', 'cold.ms'], ['warm', 'warm.ms'], ['sweep p95', 'mapSweep.p95Ms'], ['tick opt.', 'singleTick.optimisticMs'],
      ['tick settled', 'singleTick.settledMs'], ['burst-5', 'burst5.totalMs'], ['chunk tasks', 'chunkTasks.ms'], ['preview #1', 'previewFirst.ms'],
      ['roll', 'roll.settledMs'], ['roll-2', 'rollTwo.chooseToSettledMs'], ['tick work', 'singleTick.workTotal']];
    lines.push(`| world | ${columns.map(([title]) => title).join(' | ')} |`, `| --- |${columns.map(() => ' ---: |').join('')}`);
    for (const [name, world] of Object.entries(receipt.metrics.worlds)) {
      const flat = flattenMetrics(world);
      lines.push(`| ${name} | ${columns.map(([, key]) => cell(flat[key])).join(' | ')} |`);
    }
  } else {
    lines.push('| metric | value |', '| --- | ---: |');
    for (const [metric, value] of Object.entries(flattenMetrics(receipt.metrics ?? {}))) lines.push(`| ${metric} | ${value} |`);
  }
  if (receipt.stalls?.length) {
    lines.push('', `Stalls: ${receipt.stalls.length} (${receipt.stalls.filter(stall => stall.severe).length} severe)`);
    for (const stall of receipt.stalls) lines.push(`- ${stall.severe ? '**SEVERE** ' : ''}\`${stall.step}\` ${cell(stall.ms)} ms (budget ${stall.budgetMs}; ${stall.reasons.join(', ')})`);
  }
  if (receipt.errors?.length) {
    lines.push('', `Errors: ${receipt.errors.length}`);
    for (const error of receipt.errors) lines.push(`- \`${error.step}\`: ${error.message}`);
  }
  return lines.join('\n');
}

export function formatComparisonMarkdown(baseline, current) {
  const rows = compareSyntheticReceipts(baseline, current);
  const lines = [`| scenario | metric | ${baseline?.label ?? 'baseline'} | ${current?.label ?? 'current'} | delta |`, '| --- | --- | ---: | ---: | ---: |'];
  for (const row of rows) {
    const delta = row.delta === null ? '—' : `${row.delta > 0 ? '+' : ''}${row.delta}${row.pct !== null ? ` (${row.pct > 0 ? '+' : ''}${row.pct}%)` : ''}`;
    lines.push(`| ${row.scenario} | ${row.metric} | ${cell(row.before)} | ${cell(row.after)} | ${delta} |`);
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- isolated server

/** Environment for the server child: no inherited RS3_*, Node options, tokens or secrets. */
export function scrubbedServerEnv(source, workspace) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (/^RS3_|^NODE_|^npm_|TOKEN|SECRET|PASSWORD|COOKIE|CREDENTIAL|API_?KEY|^DISCORD|^GOOGLE|^GH_|^GITHUB/i.test(key)) continue;
    env[key] = value;
  }
  const absent = name => path.join(workspace, 'absent', name);
  return { ...env, RS3_DATASET: 'duo-legacy', RS3_TASK_WORKER_MODE: 'process', RS3_PACKS_DIR: absent('packs'),
    RS3_PACK_SELECTION: absent('packs/none.json'), RS3_MAP_ASSETS_DIR: absent('map-assets'), RS3_GAME_DATA_DIR: absent('game-data'),
    RS3_LOOPBACK_PORT: '', RS3_PUBLIC_ORIGIN: '', RS3_SIGNIN: 'off', TMP: workspace, TEMP: workspace, TMPDIR: workspace };
}

export async function startServerProcess(workspace, timeoutMs = 120000) {
  const child = fork(SERVER_ENTRY, [workspace], { cwd: workspace, execArgv: [], windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: scrubbedServerEnv(process.env, workspace) });
  let stderr = '', nextId = 0;
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const pending = new Map();
  const failAll = error => { for (const { reject } of pending.values()) reject(error); pending.clear(); };
  child.on('exit', code => failAll(new Error(`Synthetic server exited (${code}). ${stderr.slice(-600)}`)));
  const hello = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Synthetic server startup timed out. ${stderr.slice(-600)}`)), timeoutMs);
    child.once('message', message => { clearTimeout(timer); resolve(message); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Synthetic server exited during startup (${code}). ${stderr.slice(-600)}`)); });
  });
  child.on('message', message => {
    const entry = pending.get(message?.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error)); else entry.resolve(message.value);
  });
  const call = (type, payload = {}, waitMs = timeoutMs) => new Promise((resolve, reject) => {
    if (!child.connected) { reject(new Error('Synthetic server is not connected.')); return; }
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Synthetic server ${type} timed out.`)); }, waitMs);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    child.send({ id, type, ...payload });
  });
  return {
    grid: hello.grid, origin: hello.origin, proxy: hello.proxy, child,
    start: config => call('start', { config }),
    login: subject => call('login', { subject }).then(value => value.cookie),
    stop: () => call('stop'),
    async exit() {
      if (child.exitCode !== null) return;
      const exited = new Promise(resolve => child.once('exit', resolve));
      await call('exit', {}, 20000).catch(() => {});
      await Promise.race([exited, sleep(5000)]);
      if (child.exitCode === null) { child.kill(); await Promise.race([exited, sleep(3000)]); }
    },
  };
}

/**
 * Node-side HTTP against the synthetic server. node:http keeps the synthetic
 * proxy Host header that multi-picker same-origin checks need (fetch drops it).
 */
function http(base, route, { method = 'GET', body, cookie, proxy, origin, bearer } = {}) {
  const headers = { ...(proxy ?? {}) };
  if (cookie) headers.Cookie = cookie;
  if (bearer) headers.Authorization = `Bearer ${bearer}`;
  const bytes = body === undefined ? undefined : JSON.stringify(body);
  if (bytes !== undefined) Object.assign(headers, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bytes), Origin: origin ?? base });
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const request = httpRequest(base + route, { method, headers, agent: false }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('error', reject);
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString();
        let json = null;
        try { json = JSON.parse(text); } catch {}
        resolve({ status: response.statusCode, ms: round1(performance.now() - started), json, serverTiming: response.headers['server-timing'] ?? null });
      });
    });
    request.on('error', reject);
    request.end(bytes);
  });
}

// ---------------------------------------------------------------- browsers

class PlainWebSocket extends globalThis.WebSocket { constructor(url) { super(url); } }
let profileSequence = 0;

export async function openBenchBrowser(run, name) {
  const profile = path.join(run.workspace, `chrome-${name}-${++profileSequence}`);
  const chrome = await openChrome(run.chromeExe, profile, { extraArgs: ['--window-size=1440,900',
    // Only the loopback server is reachable; any other host fails name resolution.
    '--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1'] }, { WebSocket: PlainWebSocket });
  await chrome.send('Network.enable');
  await chrome.send('Page.enable');
  await chrome.send('Performance.enable');
  await chrome.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageBenchRuntime.toString()})(false);` });
  const net = attachNetworkTracker(chrome);
  const worker = attachWorkerObserver(chrome);
  const ctx = { chrome, net, worker, steps: {}, errors: [] };
  const browser = { chrome, net, worker, ctx, step: createStepRunner(ctx), appUrl: null, session: null,
    async close() { net.detach(); worker.detach(); await chrome.close().catch(() => {}); } };
  run.browsers.add(browser);
  return browser;
}

async function closeBrowser(run, browser) {
  if (!browser) return;
  run.browsers.delete(browser);
  await browser.close();
}

/** Opens the synthetic invite link and waits for the first painted task list. */
export async function joinPicker(browser, inviteUrl, timeout) {
  const { chrome } = browser;
  await chrome.send('Page.navigate', { url: inviteUrl });
  await until(() => chrome.evaluate(`location.pathname.startsWith('/join/') ? false : document.readyState === 'complete'`), timeout, 100, 'invite redirect');
  browser.appUrl = await chrome.evaluate('location.href');
  if (new URL(browser.appUrl).hostname !== '127.0.0.1') throw new Error('Synthetic browser left the loopback server.');
  await until(() => chrome.evaluate(`Boolean(globalThis.__rs3Perf?.events?.some(e => e.name === 'tasks-shown' || e.name === 'duo-tasks-shown'))`), timeout, 100, 'first task list');
  browser.session = await readScopedJson(chrome, '/api/session');
  return browser.appUrl;
}

export async function setGroupView(chrome, on, timeout) {
  const changed = await chrome.evaluate(`(() => { const g = document.getElementById('group-view'); if (!g || g.checked === ${on}) return false; g.click(); return true; })()`);
  if (!changed) return;
  const selector = on ? '.duo-task-row' : '#active-tasks input[type="checkbox"]';
  await until(() => chrome.evaluate(`Boolean(document.querySelector(${JSON.stringify(selector)}))`), timeout, 80, on ? 'group view' : 'personal view');
  await chrome.evaluate('globalThis.__bench?.afterPaint()');
}

async function eligibleCandidates(browser, count = 2) {
  const st = await readScopedJson(browser.chrome, '/api/state?view=play-v1', browser.session);
  const displayed = await browser.chrome.evaluate(`document.getElementById('member')?.value || null`);
  const member = displayed && st?.pools?.[displayed] ? displayed : Object.keys(st?.pools ?? {})[0];
  return member ? (st.pools[member]?.eligible ?? []).slice(0, count).map(item => item.id ?? item) : [];
}

const stepMs = value => Number.isFinite(value?.ms) ? value.ms : null;
const workTotal = work => work ? Object.values(work).filter(Number.isFinite).reduce((sum, value) => sum + value, 0) : null;
function prefixed(run, scope) {
  return (name, fn, options) => run.current.step(`${scope}:${name}`, fn, options);
}

// ---------------------------------------------------------------- scenarios

async function scenarioScale(run) {
  const { grid } = run.server, region = syntheticRegion(grid, 14), definitions = syntheticDefinitions(grid, region.cells);
  const worlds = {}, steps = {}, errors = [];
  for (const spec of scaleWorlds(run.opts.quick)) {
    const unlocked = growWorld({ grid, cells: region.cells, start: region.start, size: spec.size, shape: spec.shape, seed: 17 + spec.size });
    const out = worlds[spec.name] = { chunks: unlocked.length };
    const started = await run.server.start({ name: `scale-${spec.name}`, mode: 'single', definitions, rules: SYNTHETIC_RULES, members: [
      { id: 'actor', name: 'Actor', unlocked, preferences: { roll2: true } }, { id: 'partner', name: 'Partner', unlocked: [region.start] }] });
    let browser;
    try {
      browser = run.current = await openBenchBrowser(run, `scale-${spec.name}`);
      const step = prefixed(run, `scale.${spec.name}`);
      const { chrome, net } = browser;
      await joinPicker(browser, started.inviteUrl, run.opts.timeout);
      const load = clearCache => measureLoad(chrome, net, browser.appUrl, { clearCache, timeout: run.opts.timeout });
      const cold = await step('cold', () => load(true), { navigation: true });
      const warm = await step('warm', () => load(false), { navigation: true });
      out.cold = { ms: stepMs(cold), tasksShownMs: cold?.tasksShownMs ?? cold?.duoTasksShownMs ?? null, stateAdoptedMs: cold?.stateAdoptedMs ?? null };
      out.warm = { ms: stepMs(warm), tasksShownMs: warm?.tasksShownMs ?? warm?.duoTasksShownMs ?? null };
      await setGroupView(chrome, false, run.opts.timeout);
      const sweep = await step('mapSweep', async () => { const r = await measureMapSweep(chrome, { passes: 1 }); return r ? { ...r, primaryMs: r.p95Ms } : null; });
      out.mapSweep = sweep ? { p95Ms: sweep.p95Ms ?? null, longFrames: sweep.longFrames ?? null, frames: sweep.frames ?? null } : null;
      const candidates = await eligibleCandidates(browser, 1);
      out.candidates = candidates.length;
      if (candidates.length) {
        await openChunkBySearch(chrome, candidates[0], run.opts.timeout);
        const tasks = await step('chunkTasks', () => measureChunkTab(chrome, 'tasks', run.opts.timeout));
        const preview = await step('previewFirst', () => measureChunkTab(chrome, 'unlock', run.opts.timeout));
        out.chunkTasks = { ms: stepMs(tasks), work: workTotal(tasks?.work) };
        out.previewFirst = { ms: stepMs(preview), work: workTotal(preview?.work) };
        await chrome.evaluate(`document.querySelector('#chunk-info [data-tab="contents"]')?.click()`).catch(() => {});
      }
      // Roll-2 coverage: synthetic members enable the two-choice roll, so it always runs here.
      const writes = await measureWrites(chrome, step, browser.session, run.opts.timeout, { rollTwo: true });
      const pick = (value, keys) => value ? Object.fromEntries(keys.map(key => [key, value[key] ?? null])) : null;
      out.singleTick = writes.singleTick ? { ...pick(writes.singleTick, ['optimisticMs', 'settledMs']), workTotal: workTotal(writes.singleTick.work) } : null;
      out.undoUi = pick(writes.undoUi, ['clickToSettledMs']);
      out.burst5 = writes.burst5 ? { totalMs: writes.burst5.totalMs ?? null, workTotal: workTotal(writes.burst5.work) } : null;
      out.roll = pick(writes.roll, ['commitMs', 'cardShownMs', 'settledMs']);
      out.rollTwo = writes.rollTwo?.skipped ? { skipped: writes.rollTwo.skipped } : pick(writes.rollTwo, ['commitMs', 'choicesShownMs', 'chooseToCommitMs', 'chooseToSettledMs', 'settledMs']);
      if (!writes.rollTwo || writes.rollTwo.skipped) errors.push({ step: `scale.${spec.name}:writes.rollTwo`, message: `Roll-2 did not run (${writes.rollTwo?.skipped ?? 'missing'}).` });
    } catch (error) {
      errors.push({ step: `scale.${spec.name}`, message: String(error?.message ?? error).slice(0, 300) });
    } finally {
      if (browser) { Object.assign(steps, browser.ctx.steps); errors.push(...browser.ctx.errors); }
      await closeBrowser(run, browser);
      await run.server.stop();
    }
  }
  return { metrics: { worlds }, steps, errors };
}

async function scenarioDuoSse(run) {
  const { grid } = run.server, region = syntheticRegion(grid, 14), definitions = syntheticDefinitions(grid, region.cells);
  const unlocked = growWorld({ grid, cells: region.cells, start: region.start, size: 20, shape: 'compact' });
  const started = await run.server.start({ name: 'duo-sse', mode: 'single', definitions, rules: SYNTHETIC_RULES, members: [
    { id: 'actor', name: 'Actor', unlocked }, { id: 'partner', name: 'Partner', unlocked: [region.start] }] });
  const errors = [], samples = [];
  let actor, observer;
  try {
    actor = run.current = await openBenchBrowser(run, 'duo-actor');
    observer = await openBenchBrowser(run, 'duo-observer');
    await joinPicker(actor, started.inviteUrl, run.opts.timeout);
    await joinPicker(observer, started.inviteUrl, run.opts.timeout);
    for (const browser of [actor, observer]) await setGroupView(browser.chrome, true, run.opts.timeout);
    await installCommandRecorder(actor.chrome);
    const iterations = run.opts.quick ? 2 : 5;
    for (let i = 0; i < iterations; i++) {
      await drainCommittedCommands(actor.chrome, 2000);
      const key = await actor.chrome.evaluate(`(() => {
        const rows = [...document.querySelectorAll('.duo-task-row[data-completed="false"]')]
          .filter(row => row.querySelector('input[type="checkbox"]:not(:disabled)'));
        const row = rows.find(node => node.dataset.owners === 'actor') ?? rows[0];
        return row?.dataset.focusTask ?? null;
      })()`);
      if (!key) { errors.push({ step: 'duo.select', message: 'No open group task row.' }); break; }
      const rowSelector = `[...document.querySelectorAll('.duo-task-row')].find(row => row.dataset.focusTask === ${JSON.stringify(key)})`;
      const watch = done => `(async () => {
        const B = globalThis.__bench, mark = B.mark();
        // A completed row is re-rendered as done or leaves the open list; an undone row returns open.
        const hit = await B.waitUntil(() => { const row = ${rowSelector}; return ${done ? "!row || row.dataset.completed === 'true'" : "row?.dataset.completed === 'false'"}; }, ${run.opts.timeout});
        const painted = await B.afterPaint();
        const page = await B.since(mark);
        const shown = globalThis.__rs3Perf.events.filter(e => e.name === 'duo-tasks-shown' || e.name === 'tasks-shown').at(-1);
        return { ok: hit !== null, paintedEpoch: performance.timeOrigin + painted, revision: shown?.revision ?? null, counters: { before: mark.counters, after: page?.counters ?? {} } };
      })()`;
      const observed = observer.chrome.evaluate(watch(true));
      const click = await actor.chrome.evaluate(`(async () => {
        const B = globalThis.__bench, row = ${rowSelector}, box = row?.querySelector('input[type="checkbox"]');
        if (!box) return null;
        const clickEpoch = performance.timeOrigin + performance.now();
        box.click();
        const chooser = await B.waitUntil(() => row.querySelector('.duo-task-chooser button.primary-action') || (globalThis.__benchCommittedRevisions?.length ?? 0) >= 1, 5000);
        row.querySelector('.duo-task-chooser button.primary-action')?.click();
        const committed = await B.waitUntil(() => (globalThis.__benchCommittedRevisions?.length ?? 0) >= 1, ${run.opts.timeout});
        return { clickEpoch, chooser: chooser !== null, commitEpoch: committed === null ? null : performance.timeOrigin + committed, revision: globalThis.__benchCommittedRevisions?.[0] ?? null };
      })()`);
      const seen = await observed;
      const sample = { key: `row-${i}`, committedRevision: click?.revision ?? null, observerRevision: seen?.revision ?? null };
      if (click && seen?.ok) {
        sample.actorToObserverMs = round1(seen.paintedEpoch - click.clickEpoch);
        sample.commitToObserverMs = click.commitEpoch ? round1(seen.paintedEpoch - click.commitEpoch) : null;
        sample.actorCommitMs = click.commitEpoch ? round1(click.commitEpoch - click.clickEpoch) : null;
        sample.observerWork = workDelta(seen.counters.before, seen.counters.after);
      } else errors.push({ step: 'duo.actorToObserver', message: `Observer did not paint the completed row (iteration ${i + 1}).` });
      // Undo the tick and time its propagation to the observer.
      const undoObserved = observer.chrome.evaluate(watch(false));
      const undoStarted = Date.now();
      try { await cleanupCommittedWrites(actor.chrome, actor.session, run.opts.timeout); } catch (error) { errors.push({ step: 'duo.undo', message: String(error.message).slice(0, 300) }); }
      const undone = await undoObserved;
      if (undone?.ok) sample.undoToObserverMs = round1(undone.paintedEpoch - undoStarted);
      samples.push(sample);
    }
  } catch (error) {
    errors.push({ step: 'duo-sse', message: String(error?.message ?? error).slice(0, 300) });
  } finally {
    errors.push(...(actor?.ctx.errors ?? []), ...(observer?.ctx.errors ?? []));
    await closeBrowser(run, observer);
    await closeBrowser(run, actor);
    await run.server.stop();
  }
  const values = key => samples.map(sample => sample[key]).filter(Number.isFinite);
  const workKeys = [...new Set(samples.flatMap(sample => Object.keys(sample.observerWork ?? {})))];
  const steps = Object.fromEntries(samples.flatMap((sample, i) => [
    [`duo.${i}:duo.actorToObserver`, { ms: sample.actorToObserverMs ?? null, ...(sample.actorToObserverMs === undefined ? { timeout: 'observer' } : {}) }],
    ...(Number.isFinite(sample.undoToObserverMs) ? [[`duo.${i}:duo.undoToObserver`, { ms: sample.undoToObserverMs }]] : []),
  ]));
  return {
    metrics: {
      iterations: samples.length,
      actorToObserverMs: median(values('actorToObserverMs')), actorToObserverMaxMs: values('actorToObserverMs').length ? Math.max(...values('actorToObserverMs')) : null,
      commitToObserverMs: median(values('commitToObserverMs')), actorCommitMs: median(values('actorCommitMs')),
      undoToObserverMs: median(values('undoToObserverMs')),
      observerWork: Object.fromEntries(workKeys.map(key => [key, median(samples.map(sample => sample.observerWork?.[key]))])),
    },
    details: { samples, spread: { actorToObserverMs: spread(values('actorToObserverMs')) } },
    steps, errors,
  };
}

async function scenarioSwitching(run) {
  const { grid } = run.server, region = syntheticRegion(grid, 14), definitions = syntheticDefinitions(grid, region.cells);
  const errors = [], metrics = {}, details = {};
  let steps = {};
  // Character switch: one picker, personal view, #member A -> B -> A -> B.
  const unlocked = growWorld({ grid, cells: region.cells, start: region.start, size: 30, shape: 'compact' });
  const partner = growWorld({ grid, cells: region.cells, start: region.start, size: 30, shape: 'branching', seed: 5 });
  const started = await run.server.start({ name: 'switch-character', mode: 'single', definitions, rules: SYNTHETIC_RULES, members: [
    { id: 'actor', name: 'Actor', unlocked }, { id: 'partner', name: 'Partner', unlocked: partner }] });
  let browser;
  try {
    browser = run.current = await openBenchBrowser(run, 'switching');
    await joinPicker(browser, started.inviteUrl, run.opts.timeout);
    await setGroupView(browser.chrome, false, run.opts.timeout);
    const hops = [];
    for (const [i, target] of ['partner', 'actor', 'partner'].entries()) {
      const result = await browser.step(`switch.${i}:switch.character`, async () => {
        const r = await pageStopwatch(browser.chrome, {
          setup: `const select = document.getElementById('member');
          if (!select || select.value === ${JSON.stringify(target)}) return null;
          const eventIndex = globalThis.__rs3Perf.events.length;`,
          action: `select.value = ${JSON.stringify(target)}; select.dispatchEvent(new Event('change', { bubbles: true }));`,
          phases: [['painted', `B.eventAfter(eventIndex, ['tasks-shown']) && document.getElementById('member').value === ${JSON.stringify(target)} && !B.loadingVisible()`]],
          timeoutMs: run.opts.timeout,
        });
        return r ? { ms: r.painted?.ms ?? null, primaryMs: r.painted?.ms ?? r.waitedMs ?? null, ...(r.timeout ? { timeout: r.timeout } : {}) } : null;
      });
      hops.push({ target, ms: result?.ms ?? null, work: workTotal(result?.work) });
    }
    metrics.character = { hops: hops.length, medianMs: median(hops.map(hop => hop.ms)), maxMs: Math.max(...hops.map(hop => hop.ms ?? 0)), workMedian: median(hops.map(hop => hop.work)) };
    details.characterHops = hops;
  } catch (error) {
    errors.push({ step: 'switch.character', message: String(error?.message ?? error).slice(0, 300) });
  } finally {
    steps = { ...(browser?.ctx.steps ?? {}) };
    errors.push(...(browser?.ctx.errors ?? []));
    await closeBrowser(run, browser);
    await run.server.stop();
  }

  // Picker hops: three synthetic accounts, at most two resident owned picker contexts
  // (maxOpenContexts includes the legacy slot, so 3 keeps 2 owned pickers resident).
  try {
    const multi = await run.server.start({ name: 'switch-pickers', mode: 'multi', definitions, maxOpenContexts: 3, members: LEGACY_MEMBERS(region) });
    const pickers = [];
    for (const subject of ['910001', '910002', '910003']) {
      const cookie = await run.server.login(subject);
      const picker = await seedPicker(run, multi, cookie);
      pickers.push({ subject, cookie, ...picker });
    }
    const sequence = [0, 1, 2, 0, 1, 2, 0, 0, 1, 1];
    const resident = [], hops = [];
    for (const index of sequence) {
      const picker = pickers[index];
      const predictedCold = !resident.includes(index);
      const state = await http(multi.publicBase, '/api/state?view=play-v1', { cookie: picker.cookie, proxy: run.server.proxy });
      const tasks = await http(multi.publicBase, `/api/tasks?memberId=${encodeURIComponent(picker.memberId)}&view=play-v1`, { cookie: picker.cookie, proxy: run.server.proxy });
      hops.push({ picker: index, predictedCold, stateMs: state.ms, tasksMs: tasks.ms, totalMs: round1(state.ms + tasks.ms), status: [state.status, tasks.status] });
      resident.splice(resident.indexOf(index) >>> 0, resident.includes(index) ? 1 : 0);
      resident.push(index);
      if (resident.length > 2) resident.shift();
    }
    const cold = hops.filter(hop => hop.predictedCold), warm = hops.filter(hop => !hop.predictedCold);
    metrics.pickers = { hops: hops.length, coldOpens: cold.length, coldOpenMs: median(cold.map(hop => hop.totalMs)), coldOpenMaxMs: cold.length ? Math.max(...cold.map(hop => hop.totalMs)) : null,
      residentMs: median(warm.map(hop => hop.totalMs)), failures: hops.filter(hop => hop.status.some(status => status !== 200)).length };
    details.pickerHops = hops;
  } catch (error) {
    errors.push({ step: 'switch.pickers', message: String(error?.message ?? error).slice(0, 300) });
  } finally {
    await run.server.stop();
  }
  return { metrics, details, steps, errors };
}

/** Gives a fresh multi-picker account a random start so its picker has tasks. */
async function seedPicker(run, multi, cookie) {
  const send = (route, options = {}) => http(multi.publicBase, route, { cookie, proxy: run.server.proxy, origin: run.server.origin, ...options });
  let state = await send('/api/state');
  if (state.status !== 200) throw new Error(`Picker state HTTP ${state.status}`);
  const memberId = state.json?.state?.members?.[0]?.id;
  if (!memberId) throw new Error('Synthetic picker has no member.');
  if (!(state.json.state.members[0].unlocked ?? []).length) {
    const seeded = await send('/api/command', { method: 'POST', body: { expectedRevision: state.json.state.revision, command: { type: 'random-start', memberId } } });
    if (seeded.status !== 200) throw new Error(`random-start HTTP ${seeded.status}: ${String(seeded.json?.error ?? seeded.json?.message ?? "").slice(0, 160)}`);
  }
  return { memberId };
}

async function scenarioSandbox(run) {
  const { grid } = run.server, region = syntheticRegion(grid, 14), definitions = syntheticDefinitions(grid, region.cells);
  const unlocked = growWorld({ grid, cells: region.cells, start: region.start, size: 20, shape: 'compact' });
  const details = {};
  const started = await run.server.start({ name: 'sandbox', mode: 'single', definitions, rules: SYNTHETIC_RULES, members: [{ id: 'actor', name: 'Actor', unlocked }] });
  const errors = [], metrics = {};
  let browser, steps = {};
  try {
    browser = run.current = await openBenchBrowser(run, 'sandbox');
    const { chrome } = browser, timeout = run.opts.timeout;
    await joinPicker(browser, started.inviteUrl, timeout);
    await setGroupView(chrome, false, timeout);
    const candidates = await eligibleCandidates(browser, 2);
    if (candidates.length < 2) throw new Error('Sandbox needs two locked neighbour chunks.');
    const signature = `[...document.querySelectorAll('#active-tasks [data-focus-task]')].map(node => node.dataset.focusTask).join('|')`;
    const baseline = await chrome.evaluate(signature);
    const sandboxOn = `document.getElementById('sandbox-toggle')?.getAttribute('aria-pressed') === 'true'`;
    const bannerBusy = `document.getElementById('sandbox-banner')?.getAttribute('aria-busy') === 'true'`;
    const bannerVisible = `(() => { const b = document.getElementById('sandbox-banner'); return Boolean(b && !b.hidden && b.offsetParent !== null); })()`;
    const toggleChunk = `[...document.querySelectorAll('button')].find(button => /^(?:Unlock|Lock) in Sandbox$/.test(button.textContent.trim()) && button.offsetParent !== null && !button.disabled)`;
    const enter = await browser.step('sandbox:sandbox.enter', async () => {
      const r = await pageStopwatch(chrome, { action: `document.getElementById('sandbox-toggle').click();`, phases: [['on', `${sandboxOn} && ${bannerVisible}`]], timeoutMs: timeout });
      return { ms: r.on?.ms ?? null, primaryMs: r.on?.ms ?? r.waitedMs ?? null, ...(r.timeout ? { timeout: r.timeout } : {}) };
    });
    metrics.enterMs = enter?.ms ?? null;
    await openChunkBySearch(chrome, candidates[0], timeout);
    const evaluate = await browser.step('sandbox:sandbox.evaluate', async () => {
      const r = await pageStopwatch(chrome, {
        setup: `const button = ${toggleChunk}; if (!button) return { missing: true }; const clicked = button.textContent.trim();`,
        action: 'button.click();',
        phases: [['busy', bannerBusy], ['evaluated', `!(${bannerBusy})`]],
        extra: '{ clicked }',
        timeoutMs: timeout,
      });
      if (r?.missing) return { skipped: 'no-sandbox-chunk-action', primaryMs: null };
      return { clicked: r.clicked ?? null, busyMs: r.busy?.ms ?? null, evaluatedMs: r.evaluated?.ms ?? null, primaryMs: r.evaluated?.ms ?? r.waitedMs ?? null, ...(r.timeout ? { timeout: r.timeout } : {}) };
    });
    metrics.evaluateMs = evaluate?.evaluatedMs ?? null;
    metrics.sandboxSignatureChanged = (await chrome.evaluate(signature)) !== baseline ? 1 : 0;
    details.evaluateAction = evaluate?.clicked ?? evaluate?.skipped ?? null;
    // Hold the next evaluation response inside the page (after the network
    // returns, before the app sees it), exit mid-flight, then release it.
    await openChunkBySearch(chrome, candidates[1], timeout);
    await chrome.evaluate(`(() => {
      const original = globalThis.fetch; let release; const gate = new Promise(resolve => { release = resolve; });
      const hold = globalThis.__benchSandboxHold = { requests: 0, held: 0, aborted: 0, release: () => release(), restore: () => { globalThis.fetch = original; release(); } };
      globalThis.fetch = async function (input, init) {
        if (!String(input?.url ?? input).includes('/api/sandbox/evaluate')) return original.call(this, input, init);
        hold.requests++;
        let response;
        try { response = await original.call(this, input, init); } catch (error) { hold.aborted++; throw error; }
        hold.held++; await gate; return response;
      };
    })()`);
    try {
      const exit = await browser.step('sandbox:sandbox.exitToLive', async () => {
        const r = await pageStopwatch(chrome, {
          setup: `const button = ${toggleChunk}; if (!button) return { missing: true }; button.click();
          if (await B.waitUntil(() => ${bannerBusy}, ${timeout}) === null) return { notBusy: true };`,
          action: `document.getElementById('sandbox-toggle').click();`,
          phases: [['live', `!(${sandboxOn}) && !(${bannerVisible}) && ${signature} === ${JSON.stringify(baseline)}`]],
          extra: '{ inFlight: globalThis.__benchSandboxHold.requests }',
          // Exit must not wait for the held evaluation; a timeout here is the finding.
          timeoutMs: Math.min(timeout, 10000),
        });
        if (r?.missing) return { skipped: 'no-sandbox-chunk-action', primaryMs: null };
        if (r?.notBusy) return { skipped: 'evaluation-not-in-flight', primaryMs: null };
        return { ms: r.live?.ms ?? null, inFlight: r.inFlight ?? null, primaryMs: r.live?.ms ?? r.waitedMs ?? null, ...(r.timeout ? { timeout: r.timeout } : {}) };
      });
      metrics.exitToLiveMs = exit?.ms ?? null;
      // Watch the live UI while the held response is released and for two seconds after.
      const monitor = chrome.evaluate(`(async () => {
        const sig = () => ${signature};
        let leaks = 0, samples = 0; const until = performance.now() + 2500;
        while (performance.now() < until) {
          await new Promise(resolve => requestAnimationFrame(() => resolve()));
          samples++;
          if (sig() !== ${JSON.stringify(baseline)} || ${sandboxOn} || ${bannerVisible}) leaks++;
        }
        return { leaks, samples, final: sig() === ${JSON.stringify(baseline)} && !(${sandboxOn}) };
      })()`);
      await sleep(400);
      const hold = await chrome.evaluate(`(() => { const hold = globalThis.__benchSandboxHold; hold.release(); return { requests: hold.requests, held: hold.held, aborted: hold.aborted }; })()`);
      const watched = await monitor;
      Object.assign(metrics, { evaluateRequests: hold?.requests ?? null, heldResponses: hold?.held ?? null, abortedRequests: hold?.aborted ?? null });
      metrics.staleLeaks = watched?.leaks ?? null;
      metrics.monitorFrames = watched?.samples ?? null;
      metrics.liveRestored = watched?.final ? 1 : 0;
      metrics.leakFree = watched && watched.leaks === 0 && watched.final ? 1 : 0;
      if (!hold?.requests) errors.push({ step: 'sandbox.hold', message: 'No sandbox evaluation was in flight at exit; the abort path was not exercised.' });
      if (!metrics.leakFree) errors.push({ step: 'sandbox.leak', message: `Stale sandbox state reached the live UI (${watched?.leaks ?? '?'} frame(s)).` });
    } finally {
      await chrome.evaluate(`globalThis.__benchSandboxHold?.restore()`).catch(() => {});
    }
  } catch (error) {
    errors.push({ step: 'sandbox', message: String(error?.message ?? error).slice(0, 300) });
  } finally {
    steps = { ...(browser?.ctx.steps ?? {}) };
    errors.push(...(browser?.ctx.errors ?? []));
    await closeBrowser(run, browser);
    await run.server.stop();
  }
  return { metrics, details, steps, errors };
}

/** Mean of one live-timings stage across every action in a delta, with its sample count. */
export function liveStageMean(delta, stage) {
  const entries = Object.values(delta?.actions ?? {}).map(action => action.stages?.[stage]).filter(Boolean);
  const count = entries.reduce((sum, entry) => sum + entry.count, 0);
  return { count, meanMs: count ? round1(entries.reduce((sum, entry) => sum + entry.totalMs, 0) / count) : null };
}

async function scenarioWakeContention(run) {
  const { grid } = run.server, region = syntheticRegion(grid, 14), definitions = syntheticDefinitions(grid, region.cells);
  const idleMs = 1500;
  const errors = [], rounds = [];
  let liveTimings = null;
  try {
    // Both pickers stay resident (cap 4 with the legacy context), so the burst measures calculator wake, not context cold-open.
    const multi = await run.server.start({ name: 'wake', mode: 'multi', definitions, idleMs, sessionMs: idleMs, maxOpenContexts: 4, members: LEGACY_MEMBERS(region) });
    const pickers = [];
    for (const subject of ['920001', '920002']) {
      const cookie = await run.server.login(subject);
      pickers.push({ cookie, ...(await seedPicker(run, multi, cookie)) });
    }
    const send = (picker, route) => http(multi.publicBase, route, { cookie: picker.cookie, proxy: run.server.proxy });
    const admin = async () => { const response = await http(multi.privateBase, '/api/admin/live-timings', { bearer: multi.accessToken }); return response.status === 200 ? response.json : null; };
    const first = await admin();
    const total = run.opts.quick ? 2 : 4;
    for (let round = 0; round < total; round++) {
      // Warm both pickers, then idle past the calculator sleep deadline.
      for (const picker of pickers) await send(picker, `/api/tasks?memberId=${picker.memberId}&view=play-v1`);
      await sleep(idleMs * 2 + 1000);
      const before = await admin();
      const fired = performance.now();
      const requests = await Promise.all(pickers.flatMap(picker => [
        send(picker, `/api/tasks?memberId=${picker.memberId}&view=play-v1`),
        send(picker, `/api/predict?memberId=${picker.memberId}&chunkId=${encodeURIComponent(region.cells[round % region.cells.length])}`),
        send(picker, `/api/tasks?memberId=${picker.memberId}&view=play-v1`),
      ]));
      const wallMs = round1(performance.now() - fired);
      const after = await admin();
      const delta = before && after ? liveTimingsDelta(before, after) : null;
      const wake = liveStageMean(delta, 'wakeMs'), queue = liveStageMean(delta, 'queueMs'), coalesce = liveStageMean(delta, 'coalesceMs');
      rounds.push({ wallMs, statuses: requests.map(response => response.status),
        refusals: [...new Set(requests.filter(response => response.status !== 200).map(response => String(response.json?.error ?? response.json?.message ?? '').slice(0, 120)))],
        endToEndMs: requests.map(response => response.ms), wakes: wake.count, wakeMeanMs: wake.meanMs, queueMeanMs: queue.meanMs, coalesced: coalesce.count, coalesceMeanMs: coalesce.meanMs });
    }
    const last = await admin();
    liveTimings = first && last ? liveTimingsDelta(first, last) : { skipped: 'live timings unavailable' };
  } catch (error) {
    errors.push({ step: 'wake-contention', message: String(error?.message ?? error).slice(0, 300) });
  } finally {
    await run.server.stop();
  }
  const all = key => rounds.flatMap(round => round[key]).filter(Number.isFinite);
  const max = values => values.length ? Math.max(...values) : null;
  const failures = rounds.flatMap(round => round.statuses).filter(status => status !== 200).length;
  if (failures) errors.push({ step: 'wake-contention', message: `${failures} request(s) failed: ${[...new Set(rounds.flatMap(round => round.refusals))].join('; ')}` });
  if (rounds.length && !rounds.some(round => round.wakes > 0)) errors.push({ step: 'wake-contention', message: 'No calculator wake was recorded; the idle sleep did not happen.' });
  return {
    metrics: {
      rounds: rounds.length, wokeRounds: rounds.filter(round => round.wakes > 0).length, failures,
      endToEndMs: median(all('endToEndMs')), endToEndMaxMs: max(all('endToEndMs')), wallMs: median(rounds.map(round => round.wallMs)),
      wakeMs: median(all('wakeMeanMs')), queueMs: median(all('queueMeanMs')), queueMaxMs: max(all('queueMeanMs')),
      coalescedRequests: rounds.reduce((sum, round) => sum + (round.coalesced ?? 0), 0), coalesceMs: median(all('coalesceMeanMs')),
      liveTimings: liveTimings?.skipped ? null : { requests: liveTimings?.requests ?? null, queueMeanMs: liveStageMean(liveTimings, 'queueMs').meanMs,
        wakeMeanMs: liveStageMean(liveTimings, 'wakeMs').meanMs, coalesceMeanMs: liveStageMean(liveTimings, 'coalesceMs').meanMs },
    },
    details: { idleMs, rounds, liveTimings },
    steps: {}, errors,
  };
}

async function scenarioSoak(run) {
  const { grid } = run.server, region = syntheticRegion(grid, 14), definitions = syntheticDefinitions(grid, region.cells);
  const unlocked = growWorld({ grid, cells: region.cells, start: region.start, size: 30, shape: 'branching', seed: 3 });
  const started = await run.server.start({ name: 'soak', mode: 'single', definitions, rules: SYNTHETIC_RULES, members: [{ id: 'actor', name: 'Actor', unlocked }] });
  const errors = [], cycles = [], metrics = {};
  let browser, steps = {};
  try {
    browser = run.current = await openBenchBrowser(run, 'soak');
    const { chrome } = browser, timeout = run.opts.timeout;
    await joinPicker(browser, started.inviteUrl, timeout);
    await setGroupView(chrome, false, timeout);
    await installCommandRecorder(chrome);
    const candidates = await eligibleCandidates(browser, 1);
    await chrome.send('HeapProfiler.enable');
    const sample = async () => {
      await chrome.send('HeapProfiler.collectGarbage');
      await sleep(200);
      await chrome.send('HeapProfiler.collectGarbage');
      const metricsNow = await getMetricMap(chrome);
      return { heapMb: round1((metricsNow.JSHeapUsedSize ?? 0) / 1048576), nodes: metricsNow.Nodes ?? null, listeners: metricsNow.JSEventListeners ?? null, documents: metricsNow.Documents ?? null };
    };
    const before = await sample();
    const total = run.opts.quick ? 5 : 30;
    const undone = [];
    for (let i = 0; i < total; i++) {
      const cycle = await browser.step(`soak.${i}:soak.cycle`, async () => {
        const started = performance.now();
        const sweep = await measureMapSweep(chrome, { passes: 1 });
        let tasksMs = null;
        if (candidates.length) {
          await openChunkBySearch(chrome, candidates[0], timeout);
          tasksMs = (await measureChunkTab(chrome, 'tasks', timeout))?.clickToPaintMs ?? null;
          await chrome.evaluate(`document.getElementById('chunk-close')?.click()`);
        }
        const tick = await pageStopwatch(chrome, {
          setup: `const box = document.querySelector('#active-tasks input[type="checkbox"]:not(:checked):not(:disabled)'); if (!box) return null;
          const committedBefore = globalThis.__benchCommittedRevisions.length;`,
          action: 'box.click();',
          phases: [['committed', 'globalThis.__benchCommittedRevisions.length > committedBefore']],
          timeoutMs: timeout,
        });
        const undo = tick ? await undoThroughUi(chrome, timeout) : null;
        if (Number.isInteger(undo?.undoRevision)) undone.push(undo.undoRevision);
        const ms = round1(performance.now() - started);
        return { ms, primaryMs: ms, sweepP95Ms: sweep?.p95Ms ?? null, tasksMs, tickMs: tick?.committed?.ms ?? null, undoMs: undo?.clickToSettledMs ?? null };
      });
      cycles.push(cycle ? { ms: cycle.ms, sweepP95Ms: cycle.sweepP95Ms, tasksMs: cycle.tasksMs, tickMs: cycle.tickMs, undoMs: cycle.undoMs } : null);
    }
    await cleanupCommittedWrites(chrome, browser.session, timeout, { alreadyUndone: undone });
    const after = await sample();
    const ok = cycles.filter(Boolean);
    const half = Math.max(1, Math.floor(ok.length / 2));
    metrics.cycles = ok.length;
    metrics.before = before;
    metrics.after = after;
    metrics.growth = { heapMb: round1(after.heapMb - before.heapMb), nodes: (after.nodes ?? 0) - (before.nodes ?? 0), listeners: (after.listeners ?? 0) - (before.listeners ?? 0), documents: (after.documents ?? 0) - (before.documents ?? 0) };
    metrics.cycleMs = { firstHalf: median(ok.slice(0, half).map(cycle => cycle.ms)), secondHalf: median(ok.slice(half).map(cycle => cycle.ms)) };
    metrics.tickMs = median(ok.map(cycle => cycle.tickMs));
    metrics.undoMs = median(ok.map(cycle => cycle.undoMs));
    metrics.chunkTasksMs = median(ok.map(cycle => cycle.tasksMs));
  } catch (error) {
    errors.push({ step: 'soak', message: String(error?.message ?? error).slice(0, 300) });
  } finally {
    steps = { ...(browser?.ctx.steps ?? {}) };
    errors.push(...(browser?.ctx.errors ?? []));
    await closeBrowser(run, browser);
    await run.server.stop();
  }
  return { metrics, details: { cycles }, steps, errors };
}

const RUNNERS = { scale: scenarioScale, 'duo-sse': scenarioDuoSse, switching: scenarioSwitching, sandbox: scenarioSandbox, 'wake-contention': scenarioWakeContention, soak: scenarioSoak };

// ---------------------------------------------------------------- main

async function main() {
  const opts = parseCli(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); return; }
  const chromeExe = await findChrome(opts.chrome);
  const workspace = assertIsolatedWorkspace(await mkdtemp(path.join(os.tmpdir(), 'rs3-synthetic-scale-')));
  const run = { opts, chromeExe, workspace, browsers: new Set(), server: null, current: null };
  const profile = opts.quick ? 'quick' : 'full';
  const capturedAt = new Date().toISOString();
  const receipts = [];
  let environment = { node: process.version, platform: process.platform, cpuCount: os.cpus().length, chrome: path.basename(chromeExe) };
  const stopSignal = () => { process.exitCode = 130; void cleanup().finally(() => process.exit(130)); };
  let cleaned = false;
  async function cleanup() {
    if (cleaned) return;
    cleaned = true;
    for (const browser of [...run.browsers]) await browser.close().catch(() => {});
    await run.server?.exit().catch(() => {});
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  }
  process.once('SIGINT', stopSignal);
  process.once('SIGTERM', stopSignal);
  try {
    run.server = await startServerProcess(workspace);
    for (const scenario of opts.scenarios) {
      const started = performance.now();
      console.log(`[synthetic] ${scenario}…`);
      let result;
      try { result = await RUNNERS[scenario](run); }
      catch (error) { result = { metrics: {}, steps: {}, errors: [{ step: scenario, message: String(error?.message ?? error).slice(0, 300) }] }; }
      if (run.server.child.exitCode !== null) run.server = await startServerProcess(workspace);
      const receipt = buildScenarioReceipt(scenario, result, { label: opts.label, profile, capturedAt, environment });
      receipt.durationMs = Math.round(performance.now() - started);
      receipts.push(receipt);
      console.log(`[synthetic] ${scenario} done in ${(receipt.durationMs / 1000).toFixed(1)} s (${receipt.errors.length} error(s), ${receipt.stallCount} stall(s)).`);
    }
  } finally {
    process.off('SIGINT', stopSignal);
    process.off('SIGTERM', stopSignal);
    await cleanup();
  }
  await mkdir(opts.outDir, { recursive: true });
  const stamp = capturedAt.replace(/[:.]/g, '-');
  for (const receipt of receipts) {
    const base = path.join(opts.outDir, `${opts.label}-${receipt.scenario}-${stamp}`);
    await writeFile(`${base}.json`, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
    await writeFile(`${base}.md`, formatScenarioMarkdown(receipt) + '\n', { mode: 0o600 });
  }
  const combined = buildCombinedReceipt(receipts, { label: opts.label, profile, capturedAt, environment });
  const combinedFile = path.join(opts.outDir, `${opts.label}-${stamp}.json`);
  await writeFile(combinedFile, JSON.stringify(combined, null, 2) + '\n', { mode: 0o600 });
  const markdown = receipts.map(formatScenarioMarkdown).join('\n\n');
  await writeFile(combinedFile.replace(/\.json$/, '.md'), markdown + '\n', { mode: 0o600 });
  console.log(`\nSaved synthetic receipts (schemaVersion ${SCHEMA_VERSION}): ${combinedFile}\n\n${markdown}`);
  if (opts.compare) {
    const baseline = JSON.parse(await readFile(opts.compare, 'utf8'));
    console.log('\n' + formatComparisonMarkdown(baseline, combined));
  }
  if (combined.errorCount) process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    console.error('Synthetic benchmark failed:', error?.message ?? error);
    process.exitCode = 1;
  });
}

