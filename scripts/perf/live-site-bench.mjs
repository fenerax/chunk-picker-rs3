#!/usr/bin/env node
// Real-browser (Chromium/CDP) speed-test runner for the live website or a local server.
// Default mode is strictly read-only: every non-GET /api/* request is aborted at the
// browser CDP Fetch boundary except the closed SAFE_POSTS allowlist of non-mutating
// advisory POSTs (prewarm intents and Sandbox evaluation). Write benchmarks (tick,
// burst, roll) require explicit CLI flags --mode full --allow-writes --expect-picker <id>
// AND a matching active /api/session.
//
// Receipt schemaVersion 2: top-level metrics are per-metric medians across runs[],
// `spread` holds { min, max, mad, n } for every numeric metric, and `stalls` lists
// every step that exceeded its budget or overlapped a calculator cold start/restart.
// --compare accepts schemaVersion 1 and 2 receipts.
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { openChrome, sleep, until } from './cdp.mjs';
import { TAB_ROUTES, clickTabAndSettleExpression, settleTimeline } from './bench-settle.mjs';
import { sourceIdentity } from './source-identity.mjs';
import { evaluateGoal, fixtureShape, liveBenchEvidence } from './bench-verdict.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_OUT = path.join(ROOT, '.local/perf/live-runs');
export const SCHEMA_VERSION = 2;

const USAGE = `Usage: node scripts/perf/live-site-bench.mjs [options]
  --config PATH            Private JSON config ({ url, joinUrl, cookie, chrome })
  --url URL                Target picker URL (e.g. https://example.invalid/ or http://127.0.0.1:PORT/)
  --mode readonly|full     Benchmark mode (default: readonly; read-only is accepted)
  --suite quick|full       Probe suite (default: quick). full adds a repeated warm
                           load, a longer drag/zoom map sweep, advisory surfaces
                           (Compare Roll Pool, Search, Why?, How?, Helper, Activity
                           Info, Current BiS), chunk-menu and dialog-backdrop
                           smoothness, a 390x844 phone pass at 4x CPU throttle,
                           admin live-timings deltas when the session is an
                           admin, and (with writes) the two-choice roll.
  --allow-writes           Explicit CLI opt-in required for --mode full
  --expect-picker ID       Required CLI flag with --allow-writes; must match /api/session pickerId
  --expect-character ID    Optional CLI flag; if set, must match /api/session memberId
  --runs N                 Number of iterations (1-10, default 1)
  --label NAME             Run label (e.g. rel64, rel65; default: live)
  --out-dir PATH           Output directory (default: .local/perf/live-runs)
  --compare PATH           Compare this run against a saved baseline JSON (schemaVersion 1 or 2)
  --chrome PATH            Chrome/Edge executable path (or CHROME_PATH env var)
  --timeout MS             Per-step timeout in ms (default: 45000)
  --help                   Show this help
`;

// Non-mutating POST routes a read-only run may send. Every other non-GET API
// request (command, restore, import, member-restore, client-timings, …) is aborted.
export const SAFE_POSTS = Object.freeze(['/api/prediction-intent', '/api/pool-ranking-intent', '/api/sandbox/evaluate']);
const SAFE_POST_SET = new Set(SAFE_POSTS);

/** Canonical API route: strips `/api/pickers/<id>` and `/pickers/<id>` scoping. */
export function canonicalApiRoute(href) {
  let pathname;
  try { pathname = new URL(href, 'http://localhost').pathname; } catch { return null; }
  return pathname.replace(/^\/pickers\/[^/]+(?=\/api\/)/, '').replace(/^\/api\/pickers\/[^/]+(?=\/)/, '/api');
}

/** Whether the read-only Fetch guard lets this request continue. */
export function isSafeReadOnlyRequest(method, href) {
  const verb = String(method ?? 'GET').toUpperCase();
  if (verb === 'GET' || verb === 'HEAD') return true;
  return verb === 'POST' && SAFE_POST_SET.has(canonicalApiRoute(href));
}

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

export function normalizeMode(mode) {
  return mode === 'read-only' ? 'readonly' : mode;
}

export function assertWriteCliFlags({ mode, allowWrites, expectPicker }) {
  if (normalizeMode(mode) !== 'full') return;
  if (!allowWrites) throw new Error('Write benchmarks require explicit --allow-writes on the command line.');
  if (!expectPicker || typeof expectPicker !== 'string') throw new Error('Write benchmarks require explicit --expect-picker <id> on the command line.');
}

export function assertWriteSafety({ mode, allowWrites, expectPicker, actualPickerId, expectCharacter, actualCharacterId }) {
  assertWriteCliFlags({ mode, allowWrites, expectPicker });
  if (normalizeMode(mode) !== 'full') return;
  if (!actualPickerId || actualPickerId !== expectPicker) {
    throw new Error(`Refusing write benchmark: active picker (${actualPickerId ?? 'none'}) does not match --expect-picker (${expectPicker}).`);
  }
  if (expectCharacter && actualCharacterId !== expectCharacter) {
    throw new Error(`Refusing write benchmark: active character (${actualCharacterId ?? 'none'}) does not match --expect-character (${expectCharacter}).`);
  }
}

const round1 = value => Math.round(value * 10) / 10;

export function median(values) {
  const clean = values.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!clean.length) return null;
  const mid = Math.floor(clean.length / 2);
  return clean.length % 2 ? clean[mid] : round1((clean[mid - 1] + clean[mid]) / 2);
}

/** Spread of one metric across runs: range and median absolute deviation. */
export function spread(values) {
  const clean = values.filter(v => typeof v === 'number' && Number.isFinite(v));
  if (!clean.length) return null;
  const mid = median(clean);
  return { min: Math.min(...clean), max: Math.max(...clean), mad: median(clean.map(v => Math.abs(v - mid))), n: clean.length };
}

// Run-level keys that are descriptive or per-run lists, never medianed.
const NON_METRIC_KEYS = new Set(['schemaVersion', 'runsCount', 'runs', 'spread', 'stalls', 'stallCount', 'severeStallCount', 'errors', 'verdict']);

function numericLeaves(value, segments = [], out = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, child] of Object.entries(value)) {
    if (!segments.length && NON_METRIC_KEYS.has(key)) continue;
    const next = [...segments, key];
    if (typeof child === 'number' && Number.isFinite(child)) out.push([next, child]);
    else if (child && typeof child === 'object' && !Array.isArray(child)) numericLeaves(child, next, out);
  }
  return out;
}

function setPathSegments(target, segments, value) {
  let node = target;
  for (const part of segments.slice(0, -1)) {
    if (!node[part] || typeof node[part] !== 'object' || Array.isArray(node[part])) node[part] = {};
    node = node[part];
  }
  node[segments.at(-1)] = value;
}

/**
 * Collapses runs[] into one summary whose numeric leaves are per-metric medians.
 * Non-numeric values (labels, lists, flags) come from the last run that has them.
 */
export function aggregateRuns(runs = []) {
  const list = runs.filter(run => run && typeof run === 'object');
  if (!list.length) return { metrics: {}, spread: {} };
  const metrics = structuredClone(list.at(-1));
  for (const key of NON_METRIC_KEYS) delete metrics[key];
  const paths = new Map();
  for (const run of list) for (const [segments, value] of numericLeaves(run)) {
    const id = segments.join('\0');
    if (!paths.has(id)) paths.set(id, { segments, values: [] });
    paths.get(id).values.push(value);
  }
  const spreads = {};
  for (const { segments, values } of paths.values()) {
    setPathSegments(metrics, segments, median(values));
    spreads[segments.join('.')] = spread(values);
  }
  return { metrics, spread: spreads };
}

// Per-step budgets (ms) for the stall gate; generous to flag only real stalls.
export const STEP_BUDGETS = Object.freeze({
  chunkTasks: 1500, previewFirst: 2500, previewSecond: 2500, previewRevisit: 800, search: 400,
  'writes.singleTick': 2500, 'writes.undoUi': 2500, 'writes.burst5': 4000, 'writes.postBurst': 2500, 'writes.roll': 5000, 'writes.rollTwo': 6000,
  // Full suite (Lane B): advisory surfaces, chunk menu and the throttled phone pass.
  'surfaces.comparePool': 3000, 'surfaces.search': 800, 'surfaces.why': 2500, 'surfaces.how': 2500, 'surfaces.helper': 3000,
  'surfaces.activity': 1500, 'surfaces.bis': 3000, chunkMenu: 250,
  'phone.tabMap': 500, 'phone.tabTasks': 500, 'phone.search': 600, 'phone.why': 5000, 'phone.chunkTasks': 6000,
});
export const SEVERE_STALL_MS = 5000;

/**
 * Lists steps that exceeded their budget or overlapped a calculator cold start or
 * restart. A stall is severe at three times its budget, at SEVERE_STALL_MS, or on
 * any restart, so a single bad run stays visible even when medians look healthy.
 */
export function detectStalls(runs = [], budgets = STEP_BUDGETS) {
  const stalls = [];
  runs.forEach((run, index) => {
    for (const [name, step] of Object.entries(run?.steps ?? {})) {
      const budgetMs = budgets[name];
      if (budgetMs === undefined || !step) continue;
      const ms = Number.isFinite(step.ms) ? step.ms : null;
      const reasons = [];
      if (ms !== null && ms > budgetMs) reasons.push('over-budget');
      if (step.worker?.coldStart) reasons.push('cold-start');
      if ((step.worker?.restartsDelta ?? 0) > 0) reasons.push('restart');
      if (step.timeout) reasons.push('timeout');
      if (!reasons.length) continue;
      const severe = reasons.includes('restart') || reasons.includes('timeout') || (ms !== null && (ms >= SEVERE_STALL_MS || ms > budgetMs * 3));
      stalls.push({ run: index, step: name, ms, budgetMs, reasons, severe });
    }
  });
  return { stallCount: stalls.length, severeStallCount: stalls.filter(stall => stall.severe).length, stalls };
}

/** Builds a schemaVersion 2 receipt from per-run results. */
export function buildReceipt(runs, { label = 'live', mode = 'readonly', suite = 'quick', capturedAt = new Date().toISOString(), expectedRuns = 0, benchSource = null } = {}) {
  const { metrics, spread: spreads } = aggregateRuns(runs);
  return {
    schemaVersion: SCHEMA_VERSION,
    label, mode: normalizeMode(mode), suite, capturedAt,
    runsCount: runs.length,
    // The bench code that ran. The live server's build is not identified by this hash.
    ...(benchSource ? { benchSource } : {}),
    ...metrics,
    spread: spreads,
    ...detectStalls(runs),
    // ≤500 ms goal verdict; incomplete when any click failed, was skipped, used
    // the legacy predicate, had unknown cache/calculator state, or the save is zero-level.
    // Every requested run carries one attempt per scenario, so a skipped or
    // failed run can never drop out of the verdict.
    verdict: evaluateGoal(liveBenchEvidence(runs, { expectedRuns }), { required: ['chunkTasks', 'previewFirst'], minSamples: 3 }),
    runs,
  };
}

/**
 * Reads a saved receipt of either schema for comparison. schemaVersion 1
 * receipts kept the last run at top level; their runs[] are re-aggregated to
 * medians so both sides of a comparison use the same statistic.
 */
export function normalizeReceipt(receipt) {
  if (!receipt || typeof receipt !== 'object') return {};
  if (receipt.schemaVersion === SCHEMA_VERSION) return receipt;
  const runs = Array.isArray(receipt.runs) ? receipt.runs : [];
  if (!runs.length) return { ...receipt, normalizedFrom: receipt.schemaVersion ?? 1 };
  const { metrics, spread: spreads } = aggregateRuns(runs);
  return { ...receipt, ...metrics, spread: spreads, ...detectStalls(runs), normalizedFrom: receipt.schemaVersion ?? 1 };
}

const COMPARE_METRICS = [
  ['Cold: TTFB (ms)', r => r.cold?.ttfbMs],
  ['Cold: Shell shown (ms)', r => r.cold?.shellShownMs],
  ['Cold: Tasks shown (ms)', r => r.cold?.tasksShownMs],
  ['Cold: Duo tasks (ms)', r => r.cold?.duoTasksShownMs],
  ['Cold: Map constructed (ms)', r => r.cold?.mapConstructedMs],
  ['Cold: Terrain drawn (ms)', r => r.cold?.terrainDrawnMs],
  ['Cold: Visible tiles loaded (ms)', r => r.cold?.visibleTilesLoadedMs],
  ['Cold: JS modules', r => r.cold?.network?.jsModules],
  ['Cold: JS waterfall depth', r => r.cold?.network?.jsWaterfallDepth],
  ['Cold: JS load window (ms)', r => r.cold?.network?.jsLoadWindowMs],
  ['Cold: Transfer (KB)', r => r.cold?.network?.transferKb],
  ['Cold: /api/session calls', r => r.cold?.network?.sessionCalls],
  ['Warm: Tasks shown (ms)', r => r.warm?.tasksShownMs],
  ['Warm: 304 revalidations', r => r.warm?.network?.http304],
  ['Warm: 304 critical', r => r.warm?.network?.http304Critical],
  ['Warm: Disk cache hits', r => r.warm?.network?.fromDiskCache],
  ['Warm: Transfer (KB)', r => r.warm?.network?.transferKb],
  ['Map sweep: Frame p95 (ms)', r => r.mapSweep?.p95Ms],
  ['Map sweep: Frame max (ms)', r => r.mapSweep?.maxMs],
  ['Map sweep: Frames >33ms', r => r.mapSweep?.droppedOver33ms],
  ['Map sweep: Layouts', r => r.mapSweep?.layoutDelta],
  ['Map sweep: Style recalcs', r => r.mapSweep?.recalcStyleDelta],
  ['Map sweep: Base paints', r => r.mapSweep?.work?.mapPaints?.base],
  ['Chunk Tasks click → rows settled (ms)', r => r.chunkTasks?.clickToPaintMs],
  ['Chunk Tasks click acknowledged (ms)', r => r.chunkTasks?.ackMs],
  ['Preview #1 click → settled (ms)', r => r.previewFirst?.clickToPaintMs],
  ['Preview #1 click acknowledged (ms)', r => r.previewFirst?.ackMs],
  ['Preview #2 click (ms)', r => r.previewSecond?.clickToPaintMs],
  ['Preview #1 revisit (ms)', r => r.previewRevisit?.clickToPaintMs],
  ['Search filter (ms)', r => r.search?.inputToPaintMs],
  ['Tick: optimistic (ms)', r => r.writes?.singleTick?.optimisticMs],
  ['Tick: settled (ms)', r => r.writes?.singleTick?.settledMs],
  ['Tick: task rebuilds', r => r.writes?.singleTick?.work?.taskRebuilds],
  ['Tick: task rows', r => r.writes?.singleTick?.work?.taskRows],
  ['Tick: map setModel', r => r.writes?.singleTick?.work?.mapSetModels],
  ['Undo (UI): settled (ms)', r => r.writes?.undoUi?.clickToSettledMs],
  ['Burst 5 ticks (ms)', r => r.writes?.burst5?.totalMs],
  ['Burst 5: task rebuilds', r => r.writes?.burst5?.work?.taskRebuilds],
  ['Post-burst: Chunk Tasks (ms)', r => r.writes?.postBurst?.chunkTasksMs],
  ['Roll: revealed (ms)', r => r.writes?.roll?.revealMs],
  ['Roll: card shown (ms)', r => r.writes?.roll?.cardShownMs],
  ['Roll: dismiss to gone (ms)', r => r.writes?.roll?.dismissToGoneMs],
  ['Roll: settled (ms)', r => r.writes?.roll?.settledMs],
  ['Roll: task rebuilds', r => r.writes?.roll?.work?.taskRebuilds],
  ['Roll 2: choices shown (ms)', r => r.writes?.rollTwo?.choicesShownMs],
  ['Roll 2: choose to commit (ms)', r => r.writes?.rollTwo?.chooseToCommitMs],
  ['Roll 2: choose to settled (ms)', r => r.writes?.rollTwo?.chooseToSettledMs],
  ['Compare pool: first rows (ms)', r => r.surfaces?.comparePool?.clickToPaintMs],
  ['Compare pool: all checked (ms)', r => r.surfaces?.comparePool?.completeMs],
  ['Search dialog: open (ms)', r => r.surfaces?.search?.clickToPaintMs],
  ['Search dialog: filter (ms)', r => r.surfaces?.search?.filterToResultsMs],
  ['Why?: open (ms)', r => r.surfaces?.why?.clickToPaintMs],
  ['How?: open (ms)', r => r.surfaces?.how?.clickToPaintMs],
  ['Helper: open (ms)', r => r.surfaces?.helper?.clickToPaintMs],
  ['Activity Info: open (ms)', r => r.surfaces?.activity?.clickToPaintMs],
  ['Current BiS: open (ms)', r => r.surfaces?.bis?.clickToPaintMs],
  ['Backdrop scroll: frame p95 (ms)', r => r.surfaces?.activity?.backdrop?.scrollFrames?.p95Ms],
  ['Chunk menu: open (ms)', r => r.chunkMenu?.clickToPaintMs],
  ['Chunk menu: frame max (ms)', r => r.chunkMenu?.openFrames?.maxMs],
  ['CLS: cold', r => r.ux?.cls?.cold],
  ['CLS: warm', r => r.ux?.cls?.warm],
  ['CLS: advisory max', r => r.ux?.cls?.advisoryMax],
  ['Loading dwell (ms)', r => r.ux?.loadingDwellMs],
  ['Loading flickers (<300 ms)', r => r.ux?.loadingFlickers],
  ['Phone: warm tasks shown (ms)', r => r.phone?.warm?.tasksShownMs],
  ['Phone: map frame p95 (ms)', r => r.phone?.mapSweep?.p95Ms],
  ['Phone: search filter (ms)', r => r.phone?.search?.inputToPaintMs],
  ['Phone: Why? open (ms)', r => r.phone?.why?.clickToPaintMs],
  ['Phone: Chunk Tasks (ms)', r => r.phone?.chunkTasks?.clickToPaintMs],
  ['Live timings: requests', r => r.liveTimings?.requests],
  ['Env: /api/health RTT (ms)', r => r.environment?.rttMedianMs],
  ['Stalls (count)', r => r.stallCount],
];

/** True when a receipt's tab timings came from the pre-settled-v2 predicate. */
export function usesLegacyTabPredicate(receipt) {
  const runs = Array.isArray(receipt?.runs) && receipt.runs.length ? receipt.runs : [receipt];
  const tabSteps = run => [run?.chunkTasks, run?.previewFirst, run?.previewSecond, run?.previewRevisit, run?.phone?.chunkTasks, run?.writes?.postBurst];
  // Post-burst stores its tab time as chunkTasksMs; any tab time without the settled-v2 predicate is legacy.
  const tabMs = step => step?.clickToPaintMs ?? step?.chunkTasksMs;
  return runs.some(run => tabSteps(run).some(step => Number.isFinite(tabMs(step)) && step.predicate !== 'settled-v2'));
}
// Every metric timed by a Chunk Info tab click. With the legacy predicate on
// either side these are different measurements, so neither value nor delta is shown.
const TAB_METRICS = new Set(['Chunk Tasks click → rows settled (ms)', 'Chunk Tasks click acknowledged (ms)', 'Preview #1 click → settled (ms)',
  'Preview #1 click acknowledged (ms)', 'Preview #2 click (ms)', 'Preview #1 revisit (ms)', 'Post-burst: Chunk Tasks (ms)', 'Phone: Chunk Tasks (ms)']);

export function compareSummaries(baseline, current) {
  const rows = [];
  const before = normalizeReceipt(baseline), after = normalizeReceipt(current);
  const legacyTabs = usesLegacyTabPredicate(before) || usesLegacyTabPredicate(after);
  for (const [label, getter] of COMPARE_METRICS) {
    const b = getter(before);
    const a = getter(after);
    if (b == null && a == null) continue;
    if (legacyTabs && TAB_METRICS.has(label)) { rows.push({ label, before: null, after: null, delta: null, pct: null, incomparable: true }); continue; }
    const delta = typeof b === 'number' && typeof a === 'number' ? round1(a - b) : null;
    const pct = delta !== null && b > 0 ? round1((delta / b) * 100) : null;
    rows.push({ label, before: b ?? null, after: a ?? null, delta, pct });
  }
  return rows;
}

export function formatStallMarkdown(receipt) {
  const stalls = receipt?.stalls ?? [];
  if (!stalls.length) return '';
  const severe = stalls.filter(stall => stall.severe);
  const lines = [`**Stalls: ${stalls.length} (${severe.length} severe)**${severe.length ? ' — severe stalls are flagged even when medians look healthy.' : ''}`, ''];
  for (const stall of stalls) {
    lines.push(`- ${stall.severe ? '**SEVERE** ' : ''}run ${stall.run + 1} \`${stall.step}\`: ${stall.ms ?? '—'} ms (budget ${stall.budgetMs} ms; ${stall.reasons.join(', ')})`);
  }
  return lines.join('\n');
}

export function formatComparisonMarkdown(baseline, current) {
  const rows = compareSummaries(baseline, current);
  const bLabel = baseline.label ?? 'baseline', cLabel = current.label ?? 'current';
  const lines = [
    `| Metric | ${bLabel} | ${cLabel} | Delta |`,
    `| --- | ---: | ---: | ---: |`,
  ];
  for (const row of rows) {
    const fmt = v => (row.incomparable ? 'not comparable' : v == null ? '—' : String(v));
    const deltaText = row.delta == null ? '—' : `${row.delta > 0 ? '+' : ''}${row.delta}${row.pct !== null ? ` (${row.pct > 0 ? '+' : ''}${row.pct}%)` : ''}`;
    lines.push(`| ${row.label} | ${fmt(row.before)} | ${fmt(row.after)} | ${deltaText} |`);
  }
  const legacy = [['baseline', baseline], ['current', current]].filter(([, receipt]) => usesLegacyTabPredicate(normalizeReceipt(receipt))).map(([name]) => name);
  if (legacy.length) lines.push('', `**Not comparable:** the ${legacy.join(' and ')} Chunk Tasks/Preview numbers used the pre-settled-v2 predicate, which stopped before any rows rendered. Treat them as missing.`);
  const stalls = formatStallMarkdown(normalizeReceipt(current));
  if (stalls) lines.push('', stalls);
  return lines.join('\n');
}

export async function findChrome(explicit) {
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
  const opts = { mode: 'readonly', suite: 'quick', allowWrites: false, runs: 1, label: 'live', outDir: DEFAULT_OUT, timeout: 45000 };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--allow-writes') { opts.allowWrites = true; continue; }
    const val = args[++i];
    if (!val || val.startsWith('--')) throw new Error(`Missing value for ${arg}`);
    if (arg === '--config') opts.config = path.resolve(val);
    else if (arg === '--url') opts.url = val;
    else if (arg === '--mode') opts.mode = normalizeMode(val);
    else if (arg === '--suite') opts.suite = val;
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
  if (!['readonly', 'full'].includes(opts.mode)) throw new Error('--mode must be readonly (read-only) or full.');
  if (!['quick', 'full'].includes(opts.suite)) throw new Error('--suite must be quick or full.');
  if (!Number.isInteger(opts.runs) || opts.runs < 1 || opts.runs > 10) throw new Error('--runs must be 1..10.');
  if (!/^[a-zA-Z0-9._-]{1,80}$/.test(opts.label)) throw new Error('Invalid --label.');
  assertWriteCliFlags(opts);
  return opts;
}

/** Longest initiator chain among JS module requests (1 = a module with no JS parent). */
export function moduleWaterfallDepth(modules) {
  const byUrl = new Map(modules.map(item => [item.url, item]));
  const memo = new Map();
  const depth = (item, seen = new Set()) => {
    if (memo.has(item.url)) return memo.get(item.url);
    if (seen.has(item.url)) return 1;
    seen.add(item.url);
    const parent = item.initiatorUrl && item.initiatorUrl !== item.url ? byUrl.get(item.initiatorUrl) : undefined;
    const value = parent ? 1 + depth(parent, seen) : 1;
    memo.set(item.url, value);
    return value;
  };
  let max = 0;
  for (const item of modules) max = Math.max(max, depth(item));
  return max;
}

export function attachNetworkTracker(chrome, { blockWrites = false } = {}) {
  let requests = new Map();
  let pendingWireStatus = new Map();
  let sessionCalls = 0;
  let blockedWrites = 0;
  let allowedSafePosts = 0;
  let apiTimings = [];
  // Monotonic CDP timestamp (s) to wall clock (s); identical for one browser.
  let wallOffset = null;

  function reset() {
    requests = new Map();
    pendingWireStatus = new Map();
    sessionCalls = 0;
    blockedWrites = 0;
    allowedSafePosts = 0;
    apiTimings = [];
  }

  const newItem = (url, requestId) => {
    const item = {
      url,
      isJs: /\.mjs(?:$|\?)/.test(url),
      wireStatus: pendingWireStatus.get(requestId) ?? null,
      responseStatus: null,
      received: false,
      fromDiskCache: false,
      fromServiceWorker: false,
      transferBytes: 0,
      startTs: null,
      endTs: null,
      initiatorUrl: null,
    };
    pendingWireStatus.delete(requestId);
    return item;
  };

  const onEvent = message => {
    const { method, params } = message;
    if (method === 'Fetch.requestPaused') {
      const reqMethod = String(params.request?.method ?? 'GET').toUpperCase();
      if (blockWrites && !isSafeReadOnlyRequest(reqMethod, params.request?.url ?? '')) {
        blockedWrites++;
        void chrome.send('Fetch.failRequest', { requestId: params.requestId, errorReason: 'Aborted' }).catch(() => {});
      } else {
        if (blockWrites && reqMethod !== 'GET' && reqMethod !== 'HEAD') allowedSafePosts++;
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
      const item = newItem(url, params.requestId);
      if (Number.isFinite(params.timestamp)) item.startTs = params.timestamp;
      if (Number.isFinite(params.wallTime) && Number.isFinite(params.timestamp)) wallOffset ??= params.wallTime - params.timestamp;
      item.initiatorUrl = params.initiator?.url ?? params.initiator?.stack?.callFrames?.[0]?.url ?? null;
      requests.set(params.requestId, item);
      if (/\/api\/(?:pickers\/[^/]+\/)?session(?:$|\?)/.test(url)) sessionCalls++;
    } else if (method === 'Network.requestServedFromCache') {
      const item = requests.get(params.requestId);
      if (item) item.fromDiskCache = true;
    } else if (method === 'Network.responseReceived') {
      const resp = params.response ?? {};
      let item = requests.get(params.requestId);
      if (!item) {
        item = newItem(resp.url ?? '', params.requestId);
        requests.set(params.requestId, item);
      }
      item.received = true;
      item.responseStatus = resp.status ?? null;
      item.fromDiskCache ||= Boolean(resp.fromDiskCache || resp.fromPrefetchCache);
      item.fromServiceWorker ||= Boolean(resp.fromServiceWorker);
      const headers = Object.fromEntries(Object.entries(resp.headers ?? {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
      const st = parseServerTimingHeader(headers['server-timing']);
      if (st && /\/api\//.test(item.url)) {
        let chunkId = null; try { chunkId = new URL(item.url).searchParams.get('chunkId'); } catch {}
        apiTimings.push({ route: canonicalApiRoute(item.url), chunkId, status: item.wireStatus ?? resp.status, ...st });
      }
    } else if (method === 'Network.loadingFinished') {
      const item = requests.get(params.requestId);
      const len = Number(params.encodedDataLength) || 0;
      if (item && Number.isFinite(params.timestamp)) item.endTs = params.timestamp;
      if (item && !item.fromDiskCache && len > 0) item.transferBytes = len;
    }
  };
  chrome.listeners.add(onEvent);
  return {
    reset,
    /**
     * `criticalBeforeMs` and `timeOrigin` (page epoch ms) split 304s that finished
     * before the first useful screen from later revalidations.
     */
    snapshot({ criticalBeforeMs = null, timeOrigin = null } = {}) {
      let totalRequests = 0, jsModules = 0, http200 = 0, http304 = 0, http304Critical = 0, fromDiskCache = 0, transferBytes = 0, jsTransferBytes = 0;
      let jsStart = Infinity, jsEnd = -Infinity;
      const modules = [];
      const pageMs = ts => (wallOffset === null || !Number.isFinite(timeOrigin) || !Number.isFinite(ts)) ? null : (ts + wallOffset) * 1000 - timeOrigin;
      for (const item of requests.values()) {
        if (!item.received) continue;
        totalRequests++;
        if (item.isJs) {
          jsModules++;
          modules.push({ url: item.url, initiatorUrl: item.initiatorUrl });
          if (Number.isFinite(item.startTs)) jsStart = Math.min(jsStart, item.startTs);
          if (Number.isFinite(item.endTs)) jsEnd = Math.max(jsEnd, item.endTs);
        }
        const status = item.wireStatus ?? item.responseStatus;
        if (status === 304) {
          http304++;
          const finished = pageMs(item.endTs);
          if (Number.isFinite(criticalBeforeMs) && finished !== null && finished <= criticalBeforeMs) http304Critical++;
        }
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
        jsWaterfallDepth: moduleWaterfallDepth(modules),
        jsLoadWindowMs: Number.isFinite(jsStart) && Number.isFinite(jsEnd) && jsEnd >= jsStart ? round1((jsEnd - jsStart) * 1000) : null,
        http200,
        http304,
        ...(Number.isFinite(criticalBeforeMs) ? { http304Critical } : {}),
        fromDiskCache,
        transferKb: Math.round(transferBytes / 102.4) / 10,
        jsTransferKb: Math.round(jsTransferBytes / 102.4) / 10,
        sessionCalls,
        blockedWrites,
        allowedSafePosts,
        apiTimings: apiTimings.slice(-20),
      };
    },
    detach() { chrome.listeners.delete(onEvent); },
  };
}

const COLD_STATUSES = new Set(['waking', 'starting']);

/** Summarizes worker SSE health frames observed during one step window. */
export function summarizeWorkerTransitions(entries = [], previousStatus = null) {
  const statusTransitions = [];
  let last = previousStatus, coldStart = false, restartTransitions = 0, minRestarts = null, maxRestarts = null, maxQueuedMs = null;
  for (const entry of entries) {
    const status = entry?.status ?? null;
    if (status && status !== last) {
      statusTransitions.push(status);
      if (COLD_STATUSES.has(status) || last === 'sleeping') coldStart = true;
      if (status === 'restarting') restartTransitions++;
      last = status;
    }
    if (Number.isFinite(entry?.restarts)) {
      minRestarts = minRestarts === null ? entry.restarts : Math.min(minRestarts, entry.restarts);
      maxRestarts = maxRestarts === null ? entry.restarts : Math.max(maxRestarts, entry.restarts);
    }
    if (Number.isFinite(entry?.queuedMs)) maxQueuedMs = Math.max(maxQueuedMs ?? 0, entry.queuedMs);
  }
  const counted = minRestarts === null ? 0 : maxRestarts - minRestarts;
  return { coldStart, restartsDelta: Math.max(counted, restartTransitions), statusTransitions, lastStatus: last, ...(maxQueuedMs !== null ? { maxQueuedMs } : {}) };
}

/** Passive observer of `event: worker` frames on the page's /api/events stream. */
export function attachWorkerObserver(chrome) {
  const log = [];
  let status = null;
  const onEvent = message => {
    if (message.method !== 'Network.eventSourceMessageReceived' || message.params?.eventName !== 'worker') return;
    let data = null;
    try { data = JSON.parse(message.params.data); } catch { return; }
    if (!data || typeof data !== 'object') return;
    log.push({ status: typeof data.status === 'string' ? data.status : null, restarts: data.restarts, queuedMs: data.queuedMs });
    if (log.length > 5000) log.splice(0, 1000);
  };
  chrome.listeners.add(onEvent);
  return {
    first: () => log[0] ?? null,
    mark: () => ({ index: log.length, status: log.at(-1)?.status ?? status }),
    since(mark) {
      const entries = log.slice(Math.min(mark.index, log.length));
      const summary = summarizeWorkerTransitions(entries, mark.status);
      status = summary.lastStatus ?? status;
      return summary;
    },
    detach() { chrome.listeners.delete(onEvent); },
  };
}

/** Per-step work counter delta, reshaped for receipts. */
export function workDelta(before = {}, after = {}) {
  const d = key => Math.max(0, (after[key] ?? 0) - (before[key] ?? 0));
  return {
    taskRebuilds: d('taskRebuilds'), taskRows: d('taskRows'), mapSetModels: d('mapSetModels'),
    mapPaints: { base: d('mapPaintBase'), state: d('mapPaintState'), pins: d('mapPaintPins'), hover: d('mapPaintHover') },
  };
}

/**
 * Installed with Page.addScriptToEvaluateOnNewDocument before any app script.
 * Provides silent __rs3Perf collection, LoAF/INP observers and in-page stopwatches
 * that resolve on DOM mutations, perf marks and command receipts instead of
 * Node-side polling.
 */
export function pageBenchRuntime(readOnly) {
  const waiters = new Set();
  let observer = null;
  const notify = () => { for (const check of [...waiters]) check(); };
  const events = [];
  events.push = function (...items) { const length = Array.prototype.push.apply(this, items); notify(); return length; };
  globalThis.__rs3Perf = { enabled: true, events, counters: {} };
  globalThis.__rs3PerfSilent = true;
  globalThis.__rs3BenchReadOnly = readOnly;
  const loaf = [], interactions = [];
  const keep = (list, item) => { if (list.length >= 4000) list.shift(); list.push(item); };
  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        const top = [...(entry.scripts ?? [])].sort((a, b) => b.duration - a.duration)[0];
        const file = top ? String(top.sourceURL ?? '').split(/[?#]/)[0].split('/').pop() : '';
        keep(loaf, { start: entry.startTime, duration: entry.duration, blocking: entry.blockingDuration ?? 0,
          script: top ? `${top.invokerType ?? 'script'}:${top.sourceFunctionName || top.invoker || ''}@${file}`.slice(0, 160) : null });
      }
    }).observe({ type: 'long-animation-frame', buffered: true });
  } catch {}
  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (entry.interactionId) keep(interactions, { start: entry.startTime, duration: entry.duration, name: entry.name });
    }).observe({ type: 'event', durationThreshold: 16, buffered: true });
  } catch {}
  // Cumulative layout shift; shifts right after user input are expected and ignored.
  const shifts = [];
  try {
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (!entry.hadRecentInput) keep(shifts, { start: entry.startTime, value: entry.value });
    }).observe({ type: 'layout-shift', buffered: true });
  } catch {}
  // Loading-text dwell: while a step runs, visible loading copy is sampled at
  // most once per frame after DOM mutations. Segments shorter than 300 ms are
  // flickers: loading text that appeared too briefly to read.
  const loadingRoots = ['#active-tasks', '#task-engine-status', '#duo-tasks', '#chunk-info', '#tool-dialog', '#pool-ranking-panel', '#helper-page', '#pending-panel'];
  // Keep in sync with LOADING_TEXT_SOURCE in bench-settle.mjs (a test checks it).
  const loadingText = /\b(?:Loading|Calculating|Working out|Checking|Opening|Updating|Waking up)\b[^…\n]{0,60}…|Still checking/i;
  const shown = node => Boolean(node) && !node.hidden && !node.closest('[hidden]') && (node.tagName !== 'DIALOG' || node.open);
  const loadingVisible = () => loadingRoots.some(selector => { const node = document.querySelector(selector); return shown(node) && loadingText.test(node.textContent || ''); });
  let loading = null;
  const sampleLoading = now => {
    if (!loading) return;
    loading.scheduled = false;
    const on = loadingVisible();
    if (on && loading.since === null) loading.since = now;
    else if (!on && loading.since !== null) { loading.segments.push(now - loading.since); loading.since = null; }
  };
  const stopLoading = () => {
    if (!loading) return null;
    const state = loading;
    loading = null;
    state.observer?.disconnect();
    const segments = [...state.segments];
    if (state.since !== null) segments.push(performance.now() - state.since);
    const r1 = value => Math.round(value * 10) / 10;
    return { loadingDwellMs: r1(segments.reduce((sum, value) => sum + value, 0)), loadingFlickers: segments.filter(value => value < 300).length,
      loadingSegments: segments.length, loadingLongestMs: r1(segments.reduce((max, value) => Math.max(max, value), 0)), loadingAtEnd: state.since !== null };
  };
  const watchLoading = () => {
    stopLoading();
    if (!document.documentElement) return;
    const state = loading = { segments: [], since: null, scheduled: false, observer: null };
    const schedule = () => { if (loading === state && !state.scheduled) { state.scheduled = true; requestAnimationFrame(sampleLoading); } };
    state.observer = new MutationObserver(schedule);
    state.observer.observe(document.documentElement, { subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ['hidden', 'open', 'aria-busy'] });
    sampleLoading(performance.now());
  };
  // Start loading observation as soon as the new document root exists so
  // navigation steps (cold/warm/phone loads, which bypass mark()) also capture
  // startup loading dwell and flickers.
  if (document.documentElement) watchLoading();
  else {
    let rootObserver = null;
    const startOnRoot = () => {
      if (!document.documentElement) return;
      rootObserver?.disconnect();
      rootObserver = null;
      document.removeEventListener('DOMContentLoaded', startOnRoot);
      if (!loading) watchLoading();
    };
    try {
      rootObserver = new MutationObserver(startOnRoot);
      rootObserver.observe(document, { childList: true });
    } catch {}
    document.addEventListener('DOMContentLoaded', startOnRoot, { once: true });
  }
  // Parsed API replies: route, chunk, member and the state revision they were
  // computed for, so a settled tab can be checked against what is on screen.
  // The picker id itself is never kept, only whether it is this page's picker.
  const responses = [];
  let latestRevision = null, responseSeq = 0;
  const pickerOf = pathname => /^\/(?:api\/)?pickers\/([^/]+)\//.exec(pathname)?.[1] ?? '';
  try {
    const parse = Response.prototype.json;
    Response.prototype.json = async function json(...args) {
      const value = await parse.apply(this, args);
      try {
        const url = new URL(this.url, location.href);
        const route = url.pathname.replace(/^\/pickers\/[^/]+(?=\/api\/)/, '').replace(/^\/api\/pickers\/[^/]+(?=\/)/, '/api');
        if (route.startsWith('/api/')) {
          const revision = [value?.stateRevision, value?.state?.revision, value?.revision].find(Number.isFinite) ?? null;
          if (revision !== null && this.ok && (latestRevision === null || revision > latestRevision)) latestRevision = revision;
          if (['/api/chunk-planning', '/api/predict', '/api/tasks'].includes(route)) keep(responses, { seq: ++responseSeq, route, at: performance.now(), status: this.status,
            chunkId: value?.chunkId ?? url.searchParams.get('chunkId'), memberId: value?.memberId ?? url.searchParams.get('memberId'),
            pickerOk: url.origin === location.origin && pickerOf(url.pathname) === pickerOf(location.pathname),
            stateRevision: Number.isFinite(value?.stateRevision) ? value.stateRevision : null,
            // This reply's own cache label (Server-Timing total;desc), so a verdict binds to the reply that was applied.
            cache: /(?:^|,)\s*total\b[^,]*?;\s*desc="?([\w-]+)/i.exec(this.headers?.get?.('server-timing') ?? '')?.[1] ?? null });
        }
      } catch {}
      return value;
    };
  } catch {}
  const ensureObserver = () => {
    if (observer || !waiters.size || !document.documentElement) return;
    observer = new MutationObserver(notify);
    observer.observe(document.documentElement, { subtree: true, childList: true, attributes: true, characterData: true });
  };
  const releaseObserver = () => { if (!waiters.size && observer) { observer.disconnect(); observer = null; } };
  const bench = {
    notify,
    responses,
    responseSeq: () => responseSeq,
    latestRevision: () => latestRevision,
    /** Resolves with performance.now() when predicate first holds, or null on timeout. */
    waitUntil(predicate, timeoutMs = 45000) {
      return new Promise(resolve => {
        let done = false;
        const finish = value => {
          if (done) return;
          done = true; waiters.delete(check); clearInterval(poll); clearTimeout(timer); releaseObserver(); resolve(value);
        };
        const check = () => { let ok = false; try { ok = predicate(); } catch {} if (ok) finish(performance.now()); };
        waiters.add(check); ensureObserver();
        // Safety net only: mutations, marks and receipts notify immediately.
        const poll = setInterval(check, 50);
        const timer = setTimeout(() => finish(null), timeoutMs);
        check();
      });
    },
    /** Time of the first mutation inside `selector`, or null on timeout. */
    waitMutation(selector, timeoutMs = 45000) {
      return new Promise(resolve => {
        const node = document.querySelector(selector);
        if (!node) { resolve(null); return; }
        const mo = new MutationObserver(() => { mo.disconnect(); clearTimeout(timer); resolve(performance.now()); });
        mo.observe(node, { subtree: true, childList: true, characterData: true, attributes: true });
        const timer = setTimeout(() => { mo.disconnect(); resolve(null); }, timeoutMs);
      });
    },
    /** performance.now() just after the next frame has been presented. */
    afterPaint() {
      return new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(performance.now()); } };
        requestAnimationFrame(() => { const channel = new MessageChannel(); channel.port1.onmessage = finish; channel.port2.postMessage(0); });
        setTimeout(finish, 1000);
      });
    },
    eventAfter(index, names) { return events.slice(index).find(event => names.includes(event.name)) ?? null; },
    /** Starts a requestAnimationFrame recorder; stopFrames(recorder) returns the frame deltas. */
    startFrames() {
      const recorder = { deltas: [], last: 0, running: true };
      const tick = now => { if (recorder.last) recorder.deltas.push(now - recorder.last); recorder.last = now; if (recorder.running) requestAnimationFrame(tick); };
      requestAnimationFrame(tick);
      return recorder;
    },
    stopFrames(recorder) { if (!recorder) return []; recorder.running = false; return recorder.deltas; },
    loadingVisible,
    mark() {
      // Keep the shared mark buffer below the app's 1000-event cap between steps.
      if (events.length > 600) events.splice(0, events.length - 50);
      watchLoading();
      return { t: performance.now(), eventIndex: events.length, counters: { ...(globalThis.__rs3Perf?.counters ?? {}) } };
    },
    async since(mark) {
      await bench.afterPaint();
      const start = mark?.t ?? 0;
      const frames = loaf.filter(entry => entry.start >= start);
      const worst = frames.reduce((max, entry) => (!max || entry.duration > max.duration ? entry : max), null);
      const inp = interactions.filter(entry => entry.start >= start).reduce((max, entry) => Math.max(max, entry.duration), 0);
      const cls = shifts.filter(entry => entry.start >= start).reduce((sum, entry) => sum + entry.value, 0);
      return {
        maxLoafMs: worst ? Math.round(worst.duration * 10) / 10 : 0,
        longFrames: frames.filter(entry => entry.duration > 50).length,
        loafTopScript: worst?.script ?? null,
        inpMs: Math.round(inp * 10) / 10,
        counters: { ...(globalThis.__rs3Perf?.counters ?? {}) },
        ux: { cls: Math.round(cls * 10000) / 10000, ...(stopLoading() ?? {}) },
      };
    },
  };
  globalThis.__bench = bench;
}

export async function getMetricMap(chrome) {
  const { metrics } = await chrome.send('Performance.getMetrics');
  return Object.fromEntries(metrics.map(m => [m.name, m.value]));
}

/** Main-thread duration deltas (ms) from Performance.getMetrics (seconds). */
export function metricDeltas(before = {}, after = {}) {
  const delta = key => {
    const a = after[key], b = before[key] ?? 0;
    if (!Number.isFinite(a)) return null;
    return round1((a >= b ? a - b : a) * 1000);
  };
  return { scriptMs: delta('ScriptDuration'), taskMs: delta('TaskDuration'), layoutMs: delta('LayoutDuration'), styleMs: delta('RecalcStyleDuration') };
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

const sessionScope = session => JSON.stringify(session ? { multiPicker: Boolean(session.multiPicker), pickerRoute: session.pickerRoute ?? null, pickerId: session.pickerId ?? null, characterId: session.characterId ?? null } : null);
const pageScopedHeaders = session => `(() => {
      const session = ${sessionScope(session)};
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
      return headers;
    })()`;

export async function readScopedJson(chrome, apiPath, session = null) {
  return chrome.evaluate(`(async () => {
    const headers = ${pageScopedHeaders(session)};
    const r = await fetch(${JSON.stringify(apiPath)}, { credentials: 'same-origin', headers });
    return r.ok ? r.json() : null;
  })().catch(() => null)`);
}

export async function readRevision(chrome, session = null) {
  const data = await readScopedJson(chrome, '/api/state?view=play-v1', session);
  return data?.state?.revision ?? data?.revision ?? null;
}

/**
 * Runs one in-page stopwatch. `setup` declares locals, `action` starts the
 * interaction at t0 and each phase waits for its predicate, then the next frame.
 * Returns { [phase]: { conditionMs, ms } } plus any `extra` object, or
 * { timeout: phaseName } when a phase never held.
 */
export async function pageStopwatch(chrome, { setup = '', action, phases, extra = '{}', timeoutMs = 45000 }) {
  return chrome.evaluate(`(async () => {
    const B = globalThis.__bench;
    if (!B) return { missingRuntime: true };
    ${setup}
    let t0 = performance.now();
    ${action}
    const out = {};
    for (const [name, predicate] of [${phases.map(([name, predicate]) => `[${JSON.stringify(name)}, () => (${predicate})]`).join(', ')}]) {
      const hit = await B.waitUntil(predicate, ${Number(timeoutMs)});
      if (hit === null) return { timeout: name, waitedMs: Math.round((performance.now() - t0) * 10) / 10, ...out, ...(${extra}) };
      const painted = await B.afterPaint();
      out[name] = { conditionMs: Math.round((hit - t0) * 10) / 10, ms: Math.round((painted - t0) * 10) / 10 };
    }
    return { ...out, ...(${extra}) };
  })()`);
}

/**
 * Wraps one named benchmark step: resets network capture, then records the
 * step's primary `ms` with worker lifecycle, main-thread, work-counter and
 * Server-Timing context. Returns null when the step was unavailable.
 */
export function createStepRunner(ctx) {
  return async function step(name, fn, { navigation = false, rethrow = false } = {}) {
    const { chrome, net, worker } = ctx;
    net.reset();
    const workerMark = worker.mark();
    const pageMark = navigation ? { t: 0, eventIndex: 0, counters: {} } : await chrome.evaluate('globalThis.__bench?.mark() ?? null').catch(() => null);
    const metricsBefore = await getMetricMap(chrome).catch(() => ({}));
    let value = null, error = null;
    try { value = await fn({ pageMark }); } catch (caught) { error = caught; }
    const page = await chrome.evaluate(`globalThis.__bench?.since(${JSON.stringify(pageMark)}) ?? null`).catch(() => null);
    const metricsAfter = await getMetricMap(chrome).catch(() => ({}));
    const workerSummary = worker.since(workerMark);
    if (error) {
      ctx.errors.push({ step: name, message: String(error?.message ?? error).slice(0, 300) });
      if (rethrow) throw error;
      return null;
    }
    if (!value) return null;
    const { network: valueNetwork, primaryMs, ...rest } = value;
    const network = valueNetwork ?? net.snapshot();
    const { apiTimings, ...networkSummary } = network;
    const main = { maxLoafMs: page?.maxLoafMs ?? null, longFrames: page?.longFrames ?? null, loafTopScript: page?.loafTopScript ?? null, inpMs: page?.inpMs ?? null, ...metricDeltas(metricsBefore, metricsAfter) };
    const work = workDelta(pageMark?.counters ?? {}, page?.counters ?? {});
    const ms = Number.isFinite(primaryMs) ? primaryMs : null;
    const ux = page?.ux ?? null;
    const result = { ...rest, ms, worker: workerSummary, main, work, ...(ux ? { ux } : {}), serverTiming: apiTimings ?? [], network: networkSummary };
    ctx.steps[name] = { ms, ...(rest.timeout ? { timeout: rest.timeout } : {}), ...(rest.failed ? { failed: rest.failed } : {}), ...(rest.skipped ? { skipped: rest.skipped } : {}), worker: workerSummary, main, work, ...(ux ? { ux } : {}) };
    return result;
  };
}

export async function captureEnvironment(chrome, session, worker) {
  let chromeVersion = null;
  try { chromeVersion = (await chrome.send('Browser.getVersion'))?.product ?? null; } catch {}
  const page = await chrome.evaluate(`(async () => {
    const headers = ${pageScopedHeaders(session)};
    const rtts = []; let health = null;
    for (let i = 0; i < 5; i++) {
      const start = performance.now();
      try {
        const response = await fetch('/api/health', { credentials: 'same-origin', headers, cache: 'no-store' });
        const body = await response.json().catch(() => null);
        if (response.ok && body) health = body;
      } catch {}
      rtts.push(Math.round((performance.now() - start) * 10) / 10);
    }
    let gpuRenderer = null;
    try {
      const gl = document.createElement('canvas').getContext('webgl');
      const info = gl?.getExtension('WEBGL_debug_renderer_info');
      gpuRenderer = info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : (gl ? gl.getParameter(gl.RENDERER) : null);
    } catch {}
    return { rtts, gpuRenderer: gpuRenderer ? String(gpuRenderer).slice(0, 200) : null, userAgent: navigator.userAgent,
      worker: health?.worker ? { status: health.worker.status ?? null, queuedMs: Number.isFinite(health.worker.queuedMs) ? health.worker.queuedMs : null } : null,
      healthStatus: health?.status ?? null };
  })().catch(() => null)`);
  const fromAgent = /(?:Chrome|Edg)\/([\d.]+)/.exec(page?.userAgent ?? '')?.[0] ?? null;
  return {
    chromeVersion: chromeVersion ?? fromAgent,
    rttMedianMs: median(page?.rtts ?? []),
    rttSamplesMs: page?.rtts ?? [],
    gpuRenderer: page?.gpuRenderer ?? null,
    initialWorker: { status: page?.worker?.status ?? worker.first()?.status ?? null, queuedMs: page?.worker?.queuedMs ?? null,
      sseFirstStatus: worker.first()?.status ?? null, healthStatus: page?.healthStatus ?? null },
    platform: process.platform,
    cpuCount: os.cpus().length,
  };
}

export async function measureLoad(chrome, net, url, { clearCache, timeout }) {
  if (clearCache) await chrome.send('Network.clearBrowserCache');
  net.reset();
  await chrome.send('Page.navigate', { url });
  await until(() => chrome.evaluate(`Boolean(document.getElementById('active-tasks') && globalThis.__rs3Perf?.events?.some(e => e.name === 'tasks-shown' || e.name === 'duo-tasks-shown'))`), timeout, 100, 'tasks-shown');
  // Map milestones can follow the first task list; wait for them without failing.
  await chrome.evaluate(`globalThis.__bench?.waitUntil(() => globalThis.__rs3Perf.events.some(e => e.name === 'visible-tiles-loaded'), ${Math.min(10000, timeout)})`).catch(() => null);
  await chrome.evaluate('globalThis.__bench?.afterPaint()').catch(() => null);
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
      mapConstructedMs: firstMark('map-constructed'),
      terrainDrawnMs: firstMark('terrain-drawn'),
      visibleTilesLoadedMs: firstMark('visible-tiles-loaded'),
      marksCount: (globalThis.__rs3Perf?.events ?? []).length,
      timeOrigin: performance.timeOrigin,
    };
  })()`);
  const { timeOrigin, ...marks } = page;
  const firstScreen = [marks.tasksShownMs ?? marks.duoTasksShownMs, marks.terrainDrawnMs].filter(Number.isFinite);
  const criticalBeforeMs = firstScreen.length ? Math.max(...firstScreen) : null;
  return { ...marks, criticalCutoffMs: criticalBeforeMs, primaryMs: marks.tasksShownMs ?? marks.duoTasksShownMs, network: net.snapshot({ criticalBeforeMs, timeOrigin }) };
}

/** Real drag-pan and wheel zoom across #map-stage, crossing place-label bands. */
export async function measureMapSweep(chrome, { passes = 1 } = {}) {
  const box = await chrome.evaluate(`(() => {
    const el = document.getElementById('map-hover') || document.getElementById('map-stage') || document.querySelector('canvas');
    if (!el) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 50 || r.height < 50) return null;
    return { x: r.left + r.width * 0.5, y: r.top + r.height * 0.5, w: r.width, h: r.height };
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
  const cx = Math.round(box.x), cy = Math.round(box.y);
  const span = Math.round(Math.min(260, box.w * 0.3));
  const drag = async (dx, dy) => {
    await chrome.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, buttons: 0 });
    await chrome.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1 });
    const steps = 20;
    for (let i = 1; i <= steps; i++) {
      await chrome.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(cx + dx * i / steps), y: Math.round(cy + dy * i / steps), button: 'left', buttons: 1 });
      await sleep(16);
    }
    await chrome.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(cx + dx), y: Math.round(cy + dy), button: 'left', buttons: 0, clickCount: 1 });
    await sleep(60);
  };
  const wheel = async (ticks, deltaY) => {
    for (let i = 0; i < ticks; i++) {
      await chrome.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: cx, y: cy, deltaX: 0, deltaY });
      await sleep(40);
    }
  };
  for (let pass = 0; pass < passes; pass++) {
    await drag(span, Math.round(span * 0.4));
    await drag(-span, -Math.round(span * 0.4));
    // About 0.835x per tick: out 8 crosses 0.16 from typical views, in 16 crosses 0.65, out 8 returns.
    await wheel(8, 120);
    await wheel(16, -120);
    await wheel(8, 120);
  }
  await sleep(200);
  const frames = await chrome.evaluate(`(() => { globalThis.__benchRunning = false; return globalThis.__benchFrames ?? []; })()`);
  const after = await getMetricMap(chrome);
  return {
    ...summarizeFrameTimes(frames),
    layoutDelta: Math.round((after.LayoutCount ?? 0) - (before.LayoutCount ?? 0)),
    recalcStyleDelta: Math.round((after.RecalcStyleCount ?? 0) - (before.RecalcStyleCount ?? 0)),
    passes,
  };
}

export async function openChunkBySearch(chrome, chunkId, timeout) {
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
  // Navigation helper only (not timed): wait past screen-search.mjs's debounce and require settled results.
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

/**
 * Click → settled view for one Chunk Info tab. ackMs is the first frame that
 * shows the click landed (loading copy, last-known rows or the result);
 * settledMs is the painted frame with the current result and no loading copy.
 */
export async function measureChunkTab(chrome, tabId, timeout, { chunkId = null } = {}) {
  // If the target tab is already selected (e.g. saved defaultChunkinfo = 'challenges'),
  // switch to a neutral tab first so we measure a real tab activation rather than a
  // no-op click that reinserts the same cached section element.
  await chrome.evaluate(`(async () => {
    const panel = document.getElementById('chunk-info');
    const tab = document.querySelector('#chunk-info [data-tab=${JSON.stringify(tabId)}]');
    if (!panel || panel.hidden || !tab || tab.getAttribute('aria-selected') !== 'true') return;
    const neutral = panel.querySelector('[data-tab="contents"]')
      || [...panel.querySelectorAll('[data-tab]')].find(t => t !== tab);
    if (neutral && neutral !== tab) {
      neutral.click();
      await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
    }
  })()`);
  const raw = await chrome.evaluate(clickTabAndSettleExpression(tabId, chunkId, timeout));
  if (!raw) return null;
  if (raw.missingRuntime) throw new Error('Bench page runtime is missing.');
  return chunkTabResult(raw);
}

/**
 * Pure: shapes a clickTabAndSettle timeline into the step result. Only a
 * settled view at a current revision yields clickToPaintMs; loading copy,
 * last-known rows, errors and "map changed" never count as done.
 */
export function chunkTabResult(raw) {
  const timeline = settleTimeline({ tabId: raw.tabId, chunkId: raw.chunkId, memberId: raw.memberId ?? null, samples: raw.samples, responses: raw.responses,
    history: raw.history ?? [], expectedRevision: raw.expectedRevision, revisionAtPaint: raw.revisionAtPaint ?? null, paintedAt: raw.paintedAt, afterPaintState: raw.afterPaintState ?? null });
  const waitedMs = Number.isFinite(raw.waitedMs) ? Math.round(raw.waitedMs * 10) / 10 : null;
  const base = { predicate: 'settled-v2', route: TAB_ROUTES[raw.tabId] ?? null, chunkId: raw.chunkId ?? null, ackMs: timeline.ackMs, settledMs: timeline.settledMs, outcome: timeline.outcome, source: timeline.source,
    revisionOk: timeline.revisionOk, expectedRevision: timeline.expectedRevision, revisionAtPaint: timeline.revisionAtPaint, responseRevision: timeline.responseRevision, applied: timeline.applied,
    clickedAtEpoch: Number.isFinite(raw.clickedAtEpoch) ? raw.clickedAtEpoch : null,
    responseStatus: timeline.responseStatus, requests: timeline.requests, sawStale: timeline.sawStale, afterPaintState: timeline.afterPaintState,
    reusedView: raw.alreadySelected === true, states: timeline.states.slice(0, 24) };
  if (timeline.outcome === 'settled') return { ...base, clickToPaintMs: timeline.settledMs, primaryMs: timeline.settledMs };
  if (timeline.outcome === 'timeout') return { ...base, timeout: 'settled', clickToPaintMs: null, primaryMs: waitedMs };
  return { ...base, failed: timeline.outcome, clickToPaintMs: null, primaryMs: null };
}

/** Real input dispatch to the next paint after #active-tasks re-renders. */
export async function measureSearchFilter(chrome, timeout = 3000) {
  return chrome.evaluate(`(async () => {
    const B = globalThis.__bench;
    const input = document.getElementById('task-filter');
    if (!B || !input || input.hidden || !document.getElementById('active-tasks')) return null;
    const measure = async value => {
      const mutated = B.waitMutation('#active-tasks', ${Math.min(Number(timeout), 3000)});
      const start = performance.now();
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
      const hit = await mutated;
      if (hit === null) return null;
      const painted = await B.afterPaint();
      return { mutationMs: Math.round((hit - start) * 10) / 10, paintMs: Math.round((painted - start) * 10) / 10 };
    };
    const filtered = await measure('mine');
    const cleared = await measure('');
    if (!filtered) return { timeout: 'filter', inputToPaintMs: null, primaryMs: null };
    return { inputToPaintMs: filtered.paintMs, inputToMutationMs: filtered.mutationMs, clearToPaintMs: cleared?.paintMs ?? null, primaryMs: filtered.paintMs };
  })()`);
}

export async function installCommandRecorder(chrome) {
  await chrome.evaluate(`(() => {
    if (globalThis.__benchCmdSpyInstalled) return;
    globalThis.__benchCmdSpyInstalled = true;
    globalThis.__benchCommittedRevisions = [];
    globalThis.__benchUndos = [];
    globalThis.__benchSeenRequestIds = new Set();
    globalThis.__benchPendingCommands = new Set();
    const notify = () => globalThis.__bench?.notify?.();
    const orig = globalThis.fetch;
    globalThis.fetch = function (input, init) {
      const href = typeof input === 'string' ? input : input?.url ?? '';
      const method = String(init?.method ?? input?.method ?? 'GET').toUpperCase();
      let isCommand = false, isUndo = false, undoRevision = null, requestId = null;
      if (method === 'POST' && /\\/api\\/(?:pickers\\/[^/]+\\/)?command(?:$|\\?)/.test(href)) {
        isCommand = true;
        if (typeof init?.body === 'string') {
          try {
            const parsed = JSON.parse(init.body);
            isUndo = parsed?.command?.type === 'undo';
            if (Number.isInteger(parsed?.command?.undoRevision)) undoRevision = parsed.command.undoRevision;
            if (typeof parsed?.requestId === 'string' && parsed.requestId) requestId = parsed.requestId;
          } catch {}
        }
      }
      const respPromise = orig.call(this, input, init);
      if (isCommand) {
        const track = (async () => {
          try {
            const resp = await respPromise;
            const data = resp?.ok ? await resp.clone().json().catch(() => null) : null;
            const rev = Number.isInteger(data?.receipt?.revision)
              ? data.receipt.revision
              : (Number.isInteger(data?.state?.revision) ? data.state.revision : (Number.isInteger(data?.revision) ? data.revision : null));
            if (isUndo) {
              globalThis.__benchUndos.push({ ok: Boolean(resp?.ok), status: resp?.status ?? 0, undoRevision, revision: rev, at: performance.now() });
              return;
            }
            if (!resp?.ok) return;
            if (requestId && globalThis.__benchSeenRequestIds.has(requestId)) return;
            if (requestId) globalThis.__benchSeenRequestIds.add(requestId);
            if (Number.isInteger(rev) && !globalThis.__benchCommittedRevisions.includes(rev)) {
              globalThis.__benchCommittedRevisions.push(rev);
            }
          } catch {} finally { notify(); }
        })();
        globalThis.__benchPendingCommands.add(track);
        track.finally(() => globalThis.__benchPendingCommands.delete(track));
      }
      return respPromise;
    };
  })()`);
}

/** In-page wait until a state at or after `revision` is adopted; true, false or 'no-probe'. */
export async function waitForAdoption(chrome, revision, timeoutMs = 10000) {
  return chrome.evaluate(`(async () => {
    const B = globalThis.__bench;
    if (!B || !globalThis.__rs3Perf?.events) return 'no-probe';
    const hit = await B.waitUntil(() => globalThis.__rs3Perf.events.some(e => e.name === 'state-adopted' && (e.revision ?? e.detail?.revision ?? -1) >= ${Number(revision)}), ${Number(timeoutMs)});
    return hit !== null;
  })()`);
}

export async function undoExactRevisions(chrome, targetRevisions, session) {
  if (!targetRevisions.length) return;
  let lastRevision = -1;
  for (const undoRevision of [...targetRevisions].reverse()) {
    const currentRev = await readRevision(chrome, session);
    if (!Number.isInteger(currentRev)) throw new Error(`Cleanup failed: unable to read current revision before undoing ${undoRevision}.`);
    const outcome = await chrome.evaluate(`(async () => {
      const headers = { 'Content-Type': 'application/json', ...${pageScopedHeaders(session)} };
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
  // Later write benchmarks must not start from a stale client revision before the
  // server-sent stream delivers these cleanup undos to the page. A timeout here
  // would poison the next step, so it fails the run instead of continuing.
  if (lastRevision < 0) return;
  const adopted = await waitForAdoption(chrome, lastRevision);
  if (adopted === false) throw new Error(`Cleanup undo reached revision ${lastRevision}, but the page did not adopt it within 10 s.`);
}

export async function drainCommittedCommands(chrome, settleMs = 10000) {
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

export async function cleanupCommittedWrites(chrome, session, settleMs, { alreadyUndone = [] } = {}) {
  const { revisions, stillPending } = await drainCommittedCommands(chrome, settleMs);
  await undoExactRevisions(chrome, revisions.filter(revision => !alreadyUndone.includes(revision)), session);
  if (stillPending > 0) {
    throw new Error(`Cleanup failed: ${stillPending} in-flight command(s) did not settle before cleanup.`);
  }
}

const TASKS_SHOWN = `['tasks-shown', 'duo-tasks-shown']`;

/** Clicks the real #undo control; returns timing plus the undone revision, or null. */
export async function undoThroughUi(chrome, timeout) {
  for (let attempt = 1; attempt <= 3; attempt++) {
    const result = await pageStopwatch(chrome, {
      setup: `const button = document.getElementById('undo');
      const enabled = await B.waitUntil(() => button && !button.hidden && !button.disabled, 5000);
      if (enabled === null) return { unavailable: true };
      const undoIndex = globalThis.__benchUndos.length;
      let eventIndex = globalThis.__rs3Perf.events.length;
      let undo = null;`,
      action: 'button.click();',
      phases: [
        ['request', `(undo = globalThis.__benchUndos.slice(undoIndex)[0] ?? null) !== null`],
        ['settled', `undo && (!undo.ok || (B.eventAfter(eventIndex, ['state-adopted']) && B.eventAfter(eventIndex, ${TASKS_SHOWN})))`],
      ],
      extra: '{ undo, attempt: ' + attempt + ' }',
      timeoutMs: Math.min(timeout, 8000),
    });
    if (result?.unavailable) return null;
    if (result?.undo?.ok) return { clickToRequestMs: result.request?.ms ?? null, clickToSettledMs: result.settled?.ms ?? null, undoRevision: result.undo.undoRevision, attempts: attempt, timeout: result.timeout };
    if (result?.undo && !result.undo.ok) return null;
    // duoCoordination.undo() may only refresh its metadata on the first click.
  }
  return null;
}

/**
 * First task-list paint that belongs to the committed roll. With a known
 * committed revision, only an event whose own revision reached it counts (an
 * event that carries an older revision never matches, wherever it sits). An
 * event without a revision counts only at or after commitIndex, the event
 * index at which the commit was first observed. Self-contained: injected into
 * the page with toString().
 */
export function rollSettledEvent(events, startIndex, commitIndex, committedRevision) {
  const names = ['tasks-shown', 'duo-tasks-shown'];
  const list = Array.isArray(events) ? events : [];
  const knownRevision = Number.isInteger(committedRevision);
  for (let index = Math.max(0, Number(startIndex) || 0); index < list.length; index++) {
    const event = list[index];
    if (!event || !names.includes(event.name)) continue;
    if (knownRevision && Number.isInteger(event.revision)) {
      if (event.revision >= committedRevision) return event;
      continue;
    }
    if (Number.isInteger(commitIndex) && index >= commitIndex) return event;
  }
  return null;
}

/**
 * Real roll timeline from the click (or the "Roll now" confirmation):
 * commitMs (command receipt painted), cardShownMs (the persistent result card,
 * or commitMs when cinematicRoll is off), dismissToGoneMs (OK click to card gone)
 * and settledMs (refreshed task list shown for the committed revision; a task
 * list painted before the commit never counts).
 *
 * `rollTwo` clicks #roll-two instead: the roll stores a pending choice, then the
 * first offered chunk is unlocked from #pending-panel. Adds choicesShownMs
 * (choices painted), chooseToCommitMs and chooseToSettledMs; settledMs then
 * belongs to the chosen unlock's revision.
 */
export async function measureRoll(chrome, timeout, { rollTwo = false } = {}) {
  return chrome.evaluate(`(async () => {
    const B = globalThis.__bench;
    if (!B) return null;
    const settledEvent = ${rollSettledEvent.toString()};
    const rollTwo = ${Boolean(rollTwo)};
    const r1 = v => Math.round(v * 10) / 10;
    const events = globalThis.__rs3Perf.events;
    const startIndex = events.length;
    const revisions = () => globalThis.__benchCommittedRevisions ?? [];
    const pending = () => (globalThis.__benchPendingCommands?.size ?? 0) > 0;
    // The commit that settles the roll: the roll itself, or the chosen unlock after a two-choice roll.
    let need = 1, commitIndex = null, committedRevision = null;
    const committed = () => {
      if (revisions().length < need) return false;
      if (commitIndex === null) { commitIndex = events.length; const rev = revisions()[need - 1]; committedRevision = Number.isInteger(rev) ? rev : null; }
      return true;
    };
    const tasksShown = () => commitIndex === null ? null : settledEvent(events, startIndex, commitIndex, committedRevision);
    const rollNowButton = () => [...(document.getElementById('tool-dialog')?.open ? document.querySelectorAll('#tool-dialog button') : [])].find(b => /Roll now/i.test(b.textContent || '') && !b.disabled);
    const trigger = document.getElementById(rollTwo ? 'roll-two' : 'pick');
    if (!trigger || trigger.hidden || trigger.disabled) return { skipped: 'roll control unavailable' };
    let t0 = performance.now(), confirmed = false;
    trigger.click();
    // "Ask before rolling": confirm, and time from the confirming click.
    await B.waitUntil(() => pending() || committed() || rollNowButton(), 1500);
    const rollNow = !committed() && !pending() ? rollNowButton() : null;
    if (rollNow) { t0 = performance.now(); confirmed = true; rollNow.click(); }
    const commitHit = await B.waitUntil(committed, ${Number(timeout)});
    if (commitHit === null) return { timeout: 'commit', waitedMs: r1(performance.now() - t0), confirmed };
    const commitMs = r1((await B.afterPaint()) - t0);
    let cardShownMs = commitMs, card = 'off', dismissToGoneMs = null;
    const cardHit = await B.waitUntil(() => document.querySelector('.roll-presentation[role="dialog"]'), 1500);
    if (cardHit !== null) {
      card = 'shown';
      cardShownMs = r1((await B.afterPaint()) - t0);
      const dismiss = document.querySelector('.roll-presentation[role="dialog"] .roll-dismiss');
      if (dismiss) {
        const start = performance.now();
        dismiss.click();
        const gone = await B.waitUntil(() => !document.querySelector('.roll-presentation[role="dialog"]'), 5000);
        if (gone !== null) dismissToGoneMs = r1((await B.afterPaint()) - start);
      }
    }
    const two = {};
    let chooseStart = null;
    if (rollTwo) {
      // Nothing is unlocked until a choice is made; the chosen unlock is the settling commit.
      const choiceButton = () => [...document.querySelectorAll('#pending-panel .pending-choice button.primary-action')].find(b => !b.disabled && /Unlock/i.test(b.textContent || ''));
      const shown = await B.waitUntil(() => !document.getElementById('pending-panel')?.hidden && document.querySelectorAll('#pending-panel .pending-choice').length >= 2 && choiceButton(), ${Number(timeout)});
      if (shown === null) return { timeout: 'choices', waitedMs: r1(performance.now() - t0), commitMs, confirmed };
      two.choicesShownMs = r1((await B.afterPaint()) - t0);
      two.choices = document.querySelectorAll('#pending-panel .pending-choice').length;
      await B.waitUntil(() => !pending(), 5000);
      need = revisions().length + 1; commitIndex = null; committedRevision = null;
      chooseStart = performance.now();
      choiceButton().click();
      const chosen = await B.waitUntil(committed, ${Number(timeout)});
      if (chosen === null) return { timeout: 'choose', waitedMs: r1(performance.now() - t0), commitMs, confirmed, ...two };
      two.chooseToCommitMs = r1((await B.afterPaint()) - chooseStart);
    }
    // A one-chunk roll (or a chosen unlock) follows with the new-task popup; the app re-renders after it closes.
    let settled = await B.waitUntil(tasksShown, 1500);
    if (settled === null) {
      await B.waitUntil(() => document.getElementById('tool-dialog')?.open, 1000);
      document.querySelector('#tool-dialog[open] .close-button')?.click();
      settled = await B.waitUntil(tasksShown, ${Number(timeout)});
    } else {
      await B.waitUntil(() => document.getElementById('tool-dialog')?.open, 1000);
      document.querySelector('#tool-dialog[open] .close-button')?.click();
    }
    const settledAt = tasksShown();
    const settledMs = settled === null || !settledAt ? null : r1(Math.max(settledAt.time, t0) - t0);
    if (rollTwo && settledAt && chooseStart !== null) two.chooseToSettledMs = r1(Math.max(settledAt.time, chooseStart) - chooseStart);
    return { commitMs, revealMs: commitMs, cardShownMs, card, dismissToGoneMs, settledMs, committedRevision, settledRevision: Number.isInteger(settledAt?.revision) ? settledAt.revision : null, confirmed, ...two,
      ...(settled === null ? { timeout: 'settled', waitedMs: r1(performance.now() - t0) } : {}) };
  })()`);
}

/**
 * Why the two-choice roll cannot run, or null when it can. A picker without a
 * usable #roll-two control (absent, hidden, or fewer than two candidates while
 * a one-chunk roll is still possible) is a single-chunk-roll picker.
 */
export function rollTwoSkipReason({ present = false, hidden = false, disabled = false, pendingChoice = false, pickDisabled = false } = {}) {
  if (!present || hidden) return 'single-chunk-roll';
  if (pendingChoice) return 'pending-roll';
  if (disabled) return pickDisabled ? 'roll-blocked' : 'single-chunk-roll';
  return null;
}

export async function rollTwoUnavailable(chrome) {
  return chrome.evaluate(`(() => {
    const reason = ${rollTwoSkipReason.toString()};
    const button = document.getElementById('roll-two');
    return reason({ present: Boolean(button), hidden: Boolean(button && (button.hidden || button.closest('[hidden]'))), disabled: Boolean(button?.disabled),
      pendingChoice: document.getElementById('pending-panel')?.hidden === false, pickDisabled: document.getElementById('pick')?.disabled !== false });
  })()`);
}

export async function measureWrites(chrome, step, session, timeout, { rollTwo = false, chunkId = null } = {}) {
  await installCommandRecorder(chrome);
  const results = {};

  // In group/duo view, clicking a task checkbox opens the player chooser instead of ticking directly.
  // Temporarily switch to personal view for direct tick benchmarks and restore in finally.
  const wasGroupView = await chrome.evaluate(`Boolean(document.getElementById('group-view')?.checked)`);
  try {
    if (wasGroupView) {
      await chrome.evaluate(`(() => { const g = document.getElementById('group-view'); if (g?.checked) g.click(); })()`);
      await until(() => chrome.evaluate(`Boolean(document.querySelector('#active-tasks input[type="checkbox"]:not(:disabled)'))`), timeout, 80, 'personal task view');
      await chrome.evaluate('globalThis.__bench?.afterPaint()');
    }

    // 1. Single task tick, then the real #undo button (exact-revision API undo as fallback).
    const hasCheckbox = await chrome.evaluate(`Boolean(document.querySelector('#active-tasks input[type="checkbox"]:not(:checked):not(:disabled)'))`);
    if (hasCheckbox) {
      await drainCommittedCommands(chrome, 2000);
      const undone = [];
      try {
        results.singleTick = await step('writes.singleTick', async () => {
          const r = await pageStopwatch(chrome, {
            setup: `const cb = document.querySelector('#active-tasks input[type="checkbox"]:not(:checked):not(:disabled)');
            if (!cb) return null;
            const row = cb.closest('[data-focus-task]');
            const key = row?.dataset.focusTask ?? null;
            const eventIndex = globalThis.__rs3Perf.events.length;
            let reflected = null;`,
            action: 'cb.click();',
            phases: [
              // The app must re-render the row as checked (or drop it from the view);
              // the native checkbox toggle alone does not count.
              ['optimistic', `(() => {
                const current = key ? [...document.querySelectorAll('#active-tasks [data-focus-task]')].find(node => node.dataset.focusTask === key) : null;
                if (current && current !== row) { if (current.querySelector('input[type="checkbox"]')?.checked) { reflected = 'rerendered'; return true; } return false; }
                if (!current && row && !row.isConnected) { reflected = 'removed'; return true; }
                return false;
              })()`],
              ['settled', `(globalThis.__benchCommittedRevisions?.length ?? 0) >= 1 && B.eventAfter(eventIndex, ${TASKS_SHOWN})`],
            ],
            extra: '{ reflected }',
            timeoutMs: timeout,
          });
          if (!r) return null;
          return { optimisticMs: r.optimistic?.ms ?? null, optimisticReflected: r.reflected ?? null, settledMs: r.settled?.ms ?? null, primaryMs: r.settled?.ms ?? r.waitedMs ?? null, ...(r.timeout ? { timeout: r.timeout } : {}) };
        }, { rethrow: true });
        const committed = await chrome.evaluate('[...(globalThis.__benchCommittedRevisions ?? [])]');
        if (committed.length === 1) {
          results.undoUi = await step('writes.undoUi', async () => {
            const r = await undoThroughUi(chrome, timeout);
            if (!r) return null;
            if (r.undoRevision !== committed[0]) {
              throw new Error(`UI Undo targeted revision ${r.undoRevision}, not the benchmark tick ${committed[0]}; the benchmark picker changed concurrently.`);
            }
            undone.push(r.undoRevision);
            return { ...r, primaryMs: r.clickToSettledMs };
          }, { rethrow: true });
        }
      } finally {
        await cleanupCommittedWrites(chrome, session, timeout, { alreadyUndone: undone });
      }
    }

    // 2. 5-task rapid burst, then the named post-burst contention probe, then exact-revision Undo.
    const fiveReady = await chrome.evaluate(`document.querySelectorAll('#active-tasks input[type="checkbox"]:not(:checked):not(:disabled)').length >= 5`);
    if (fiveReady) {
      await drainCommittedCommands(chrome, 2000);
      try {
        results.burst5 = await step('writes.burst5', async () => {
          const r = await pageStopwatch(chrome, {
            action: `for (let i = 0; i < 5; i++) {
              document.querySelector('#active-tasks input[type="checkbox"]:not(:checked):not(:disabled)')?.click();
              await new Promise(resolve => setTimeout(resolve, 60));
            }`,
            phases: [['committed', `(globalThis.__benchCommittedRevisions?.length ?? 0) >= 5`]],
            timeoutMs: timeout,
          });
          return { totalMs: r?.committed?.ms ?? null, primaryMs: r?.committed?.ms ?? r?.waitedMs ?? null, ...(r?.timeout ? { timeout: r.timeout } : {}) };
        }, { rethrow: true });
        // Before quiescing: Chunk Tasks while the burst's foreground recalculations run.
        // Keeps the foreground-worker contention stall class a named regression check.
        results.postBurst = await step('writes.postBurst', async () => {
          const open = await chrome.evaluate(`Boolean(document.getElementById('chunk-info') && !document.getElementById('chunk-info').hidden)`);
          if (!open) return { chunkTasksMs: null, skipped: 'chunk panel closed', primaryMs: null };
          const tab = await measureChunkTab(chrome, 'tasks', timeout, { chunkId });
          await chrome.evaluate(`document.querySelector('#chunk-info [data-tab="contents"]')?.click()`).catch(() => {});
          return { chunkTasksMs: tab?.clickToPaintMs ?? null, primaryMs: tab?.primaryMs ?? null, predicate: tab?.predicate ?? null, ...(tab?.timeout ? { timeout: tab.timeout } : {}) };
        });
        if (results.postBurst) {
          const queue = results.postBurst.serverTiming.map(timing => timing.stages?.queue).filter(Number.isFinite);
          results.postBurst.maxQueueMs = queue.length ? Math.max(...queue) : null;
        }
      } finally {
        await cleanupCommittedWrites(chrome, session, timeout);
      }
    }

    // 3. Chunk roll with the persistent roll-reveal card, then exact-revision Undo.
    const canRoll = await chrome.evaluate(`Boolean(document.getElementById('pick') && !document.getElementById('pick').disabled && !document.getElementById('pick').hidden)`);
    if (canRoll) {
      await drainCommittedCommands(chrome, 2000);
      try {
        results.roll = await step('writes.roll', async () => {
          const r = await measureRoll(chrome, timeout);
          if (!r) return null;
          return { ...r, primaryMs: r.settledMs ?? r.waitedMs ?? null };
        }, { rethrow: true });
      } finally {
        await cleanupCommittedWrites(chrome, session, timeout);
      }
    }

    // 4. Two-choice roll (full suite): roll two, unlock the first choice, then undo both revisions.
    if (rollTwo) {
      const unavailable = await rollTwoUnavailable(chrome);
      if (unavailable) results.rollTwo = { skipped: unavailable };
      else {
        await drainCommittedCommands(chrome, 2000);
        try {
          results.rollTwo = await step('writes.rollTwo', async () => {
            const r = await measureRoll(chrome, timeout, { rollTwo: true });
            if (!r) return null;
            return { ...r, primaryMs: r.settledMs ?? r.waitedMs ?? null };
          }, { rethrow: true });
        } finally {
          await cleanupCommittedWrites(chrome, session, timeout);
        }
      }
    }
  } finally {
    if (wasGroupView) {
      await chrome.evaluate(`(() => { const g = document.getElementById('group-view'); if (g && !g.checked) g.click(); })()`).catch(() => {});
    }
  }
  return results;
}

/**
 * Advisory surface probe: click `trigger`, time to the first paint where
 * `ready` holds (no loading copy), run `between`, then close and time until
 * `closed` holds. `prepare` may return { skipped } when the surface is absent.
 * All expressions run in the page; returns { skipped } instead of failing.
 */
export async function measureSurface(chrome, { prepare = '', trigger, ready, between = '', close, closed, after = '' }, timeout = 45000) {
  return chrome.evaluate(`(async () => {
    const B = globalThis.__bench;
    if (!B) return null;
    const r1 = v => Math.round(v * 10) / 10;
    const frameSummary = ${summarizeFrameTimes.toString()};
    ${prepare}
    const control = (() => ${trigger})();
    if (!control) return { skipped: 'absent' };
    if (control.disabled) return { skipped: 'disabled' };
    let recorder = B.startFrames();
    const t0 = performance.now();
    control.click();
    const opened = await B.waitUntil(() => (${ready}), ${Number(timeout)});
    if (opened === null) {
      B.stopFrames(recorder);
      try { ${close} } catch {}
      ${after}
      return { timeout: 'open', waitedMs: r1(performance.now() - t0), primaryMs: null };
    }
    const openMs = r1((await B.afterPaint()) - t0);
    await new Promise(resolve => setTimeout(resolve, 150));
    const openFrames = frameSummary(B.stopFrames(recorder));
    const extra = await (async () => { ${between} return {}; })().catch(error => ({ betweenError: String(error?.message ?? error).slice(0, 160) }));
    const closeStart = performance.now();
    ${close}
    const gone = await B.waitUntil(() => (${closed}), 5000);
    const closeMs = gone === null ? null : r1((await B.afterPaint()) - closeStart);
    ${after}
    return { clickToPaintMs: openMs, closeToGoneMs: closeMs, closedCleanly: gone !== null, openFrames, ...extra, primaryMs: openMs };
  })()`);
}

// Shared in-page helpers for dialog-backed surfaces.
const DIALOG_PREPARE = `const dialog = document.getElementById('tool-dialog');
    const closeDialog = async () => { if (dialog?.open) { dialog.querySelector('.close-button')?.click(); await B.waitUntil(() => !dialog.open, 2000); if (dialog.open) dialog.close(); } };
    await closeDialog();`;
const DIALOG_READY = `dialog?.open && (document.getElementById('dialog-content')?.childElementCount ?? 0) > 0 && !B.loadingVisible()`;
const DIALOG_CLOSE = `dialog.querySelector('.close-button')?.click();`;
// Backdrop smoothness: frames while the modal's blurred backdrop scrolls under real content.
const BACKDROP_SCROLL = `const scroller = [document.getElementById('dialog-content'), dialog].find(node => node && node.scrollHeight > node.clientHeight + 4) ?? null;
    let backdropFilter = null;
    try { backdropFilter = getComputedStyle(dialog, '::backdrop').backdropFilter || null; } catch {}
    if (!scroller) return { backdrop: { filter: backdropFilter, modal: dialog.matches(':modal'), scrollable: false } };
    const scrollRecorder = B.startFrames();
    for (let i = 0; i < 30; i++) {
      scroller.scrollBy({ top: i < 15 ? 60 : -60, behavior: 'instant' });
      await new Promise(resolve => requestAnimationFrame(resolve));
    }
    await new Promise(resolve => setTimeout(resolve, 100));
    return { backdrop: { filter: backdropFilter, modal: dialog.matches(':modal'), scrollable: true, scrollFrames: frameSummary(B.stopFrames(scrollRecorder)) } };`;

/** Advisory surface specs for the full suite, in run order. */
export function advisorySurfaces({ searchQuery = '1' } = {}) {
  const infoTool = id => ({
    prepare: `${DIALOG_PREPARE}
    const tools = document.getElementById('info-tools');
    const opener = document.getElementById(${JSON.stringify(id)});
    if (!opener || opener.hidden || opener.closest('[hidden]:not(details)')) return { skipped: 'absent' };
    const wasOpen = tools?.open ?? null;
    if (tools && !tools.open) tools.open = true;`,
    trigger: 'opener',
    ready: DIALOG_READY,
    between: BACKDROP_SCROLL,
    close: DIALOG_CLOSE,
    closed: '!dialog.open',
    after: 'if (tools && wasOpen === false) tools.open = false;',
  });
  const taskToggle = (selector, match) => ({
    prepare: `const toggle = [...document.querySelectorAll(${JSON.stringify(selector)})].find(node => node.offsetParent !== null && !node.closest('dialog') && node.getAttribute('aria-expanded') !== 'true' && ${match});
    if (!toggle) return { skipped: 'no-task-row' };
    const panel = () => document.getElementById(toggle.getAttribute('aria-controls') || '');`,
    trigger: 'toggle',
    ready: `panel() && !panel().hidden && panel().getAttribute('aria-busy') !== 'true' && panel().childElementCount > 0 && !/Checking…|Loading|Working out|Calculating/i.test(panel().textContent || '')`,
    close: 'toggle.click();',
    closed: '!panel() || panel().hidden',
  });
  return [
    ['comparePool', {
      prepare: `const toggle = document.getElementById('pool-ranking-toggle');
    const panel = document.getElementById('pool-ranking-panel');
    if (!toggle || !panel || toggle.hidden || toggle.closest('[hidden]')) return { skipped: 'absent' };
    if (!panel.hidden) { toggle.click(); await B.waitUntil(() => panel.hidden, 2000); }
    const status = document.getElementById('pool-ranking-status');`,
      trigger: 'toggle',
      ready: `!panel.hidden && (panel.querySelector('.pool-ranking-row') || /\\S/.test(status?.textContent || '')) && !/Loading/i.test(status?.textContent || '')`,
      // First rows painted is clickToPaintMs; every row checked is completeMs.
      between: `const done = await B.waitUntil(() => !/Still checking|Loading/i.test(panel.textContent || ''), ${45000});
    return { completeMs: done === null ? null : r1((await B.afterPaint()) - t0), rows: panel.querySelectorAll('.pool-ranking-row').length, ...(done === null ? { completeTimeout: true, timeout: 'complete' } : {}) };`,
      close: 'toggle.click();',
      closed: 'panel.hidden',
    }],
    ['search', {
      prepare: `${DIALOG_PREPARE}
    const opener = document.getElementById('search-open');
    if (!opener) return { skipped: 'absent' };
    const input = () => dialog?.querySelector('input[type="search"], input');
    const settledResults = () => dialog.querySelector('.search-results')?.getAttribute('aria-busy') !== 'true';
    const signature = () => { const rows = [...dialog.querySelectorAll('.search-result')]; return rows.length + '|' + (rows[0]?.textContent || ''); };`,
      trigger: 'opener',
      ready: `dialog?.open && input() && settledResults()`,
      between: `const type = async value => {
      const before = signature();
      const start = performance.now();
      const field = input();
      field.value = value;
      field.dispatchEvent(new Event('input', { bubbles: true }));
      const hit = await B.waitUntil(() => settledResults() && signature() !== before, 3000);
      return hit === null ? null : r1((await B.afterPaint()) - start);
    };
    const filterToResultsMs = await type(${JSON.stringify(String(searchQuery))});
    const resultRows = dialog.querySelectorAll('.search-result').length;
    const clearToResultsMs = await type('');
    return { filterToResultsMs, clearToResultsMs, resultRows };`,
      close: DIALOG_CLOSE,
      closed: '!dialog.open',
    }],
    ['why', taskToggle('button.task-why', 'true')],
    ['how', taskToggle('button.task-how[aria-controls]', "/How\\?/.test(node.textContent || '')")],
    ['helper', {
      prepare: `const opener = document.getElementById('helper-open');
    if (!opener || opener.hidden || opener.closest('[hidden]')) return { skipped: 'absent' };
    const page = () => document.getElementById('helper-page');
    const content = () => document.getElementById('helper-content');`,
      trigger: 'opener',
      ready: `page() && !page().hidden && content() && content().getAttribute('aria-busy') !== 'true' && content().childElementCount > 0 && !B.loadingVisible()`,
      close: `[...(page()?.querySelectorAll('button') ?? [])].find(node => /Back to picker/i.test(node.textContent || ''))?.click();`,
      closed: '!page() || page().hidden',
    }],
    ['activity', infoTool('activity-open')],
    ['bis', infoTool('bis-open')],
  ];
}

/** Right-click a map chunk: context menu open/close time and frame smoothness. */
export async function measureChunkMenu(chrome, timeout = 5000) {
  const box = await chrome.evaluate(`(() => {
    const el = document.getElementById('map-hover');
    const menu = document.getElementById('map-menu');
    if (!el || !menu) return null;
    const r = el.getBoundingClientRect();
    if (r.width < 50 || r.height < 50) return null;
    if (!menu.hidden) { menu.hidden = true; menu.replaceChildren(); }
    globalThis.__benchMenuFrames = globalThis.__bench.startFrames();
    globalThis.__benchMenuT0 = performance.now();
    return { x: Math.round(r.left + r.width * 0.5), y: Math.round(r.top + r.height * 0.5) };
  })()`);
  if (!box) return { skipped: 'absent', primaryMs: null };
  await chrome.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, buttons: 0 });
  await chrome.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'right', buttons: 2, clickCount: 1 });
  await chrome.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'right', buttons: 0, clickCount: 1 });
  return chrome.evaluate(`(async () => {
    const B = globalThis.__bench;
    const r1 = v => Math.round(v * 10) / 10;
    const frameSummary = ${summarizeFrameTimes.toString()};
    const menu = document.getElementById('map-menu');
    const t0 = globalThis.__benchMenuT0;
    const open = await B.waitUntil(() => !menu.hidden && menu.querySelector('[role="menuitem"]'), ${Number(timeout)});
    if (open === null) { B.stopFrames(globalThis.__benchMenuFrames); return { timeout: 'open', skipped: 'no-chunk-under-pointer', primaryMs: null }; }
    const openMs = r1((await B.afterPaint()) - t0);
    await new Promise(resolve => setTimeout(resolve, 150));
    const openFrames = frameSummary(B.stopFrames(globalThis.__benchMenuFrames));
    const closeStart = performance.now();
    menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    let gone = await B.waitUntil(() => menu.hidden, 1000);
    const viaEscape = gone !== null;
    if (!viaEscape) { menu.hidden = true; menu.replaceChildren(); gone = performance.now(); }
    const closeMs = r1((await B.afterPaint()) - closeStart);
    return { clickToPaintMs: openMs, closeToGoneMs: closeMs, closedViaEscape: viaEscape, openFrames, primaryMs: openMs };
  })()`);
}

/** Reads the admin live-timings summary in the page; null-safe for non-admin sessions. */
export async function readLiveTimings(chrome) {
  return chrome.evaluate(`(async () => {
    try {
      const response = await fetch('/api/admin/live-timings', { credentials: 'same-origin', cache: 'no-store' });
      if (!response.ok) return { skipped: 'HTTP ' + response.status };
      const body = await response.json().catch(() => null);
      return body && body.windows ? { body } : { skipped: 'unreadable' };
    } catch (error) { return { skipped: 'fetch failed' }; }
  })()`).catch(() => ({ skipped: 'evaluate failed' }));
}

const LIVE_TIMING_FLAGS = ['cached', 'coalesced', 'calculatorStarted', 'superseded', 'aborted', 'failed'];

/**
 * Per-action deltas between two /api/admin/live-timings summaries (24h window):
 * request counts, flags and stage totals added during the run, with mean stage
 * time per counted stage. resetDetected marks a counter that went backwards
 * (process restart without persistence, or the window rolled past an hour).
 */
export function liveTimingsDelta(before, after, windowName = '24h') {
  if (!before?.windows || !after?.windows) return null;
  const rows = list => new Map((list?.windows?.[windowName] ?? []).map(row => [row.action, row]));
  const was = rows(before), now = rows(after);
  const actions = {};
  let resetDetected = false;
  for (const [action, row] of now) {
    const prior = was.get(action) ?? { count: 0, stages: {} };
    const count = (row.count ?? 0) - (prior.count ?? 0);
    if (count < 0) { resetDetected = true; continue; }
    if (!count) continue;
    const entry = { count };
    for (const flag of LIVE_TIMING_FLAGS) {
      const value = (row[flag] ?? 0) - (prior[flag] ?? 0);
      if (value) entry[flag] = Math.max(0, value);
    }
    const stages = {};
    for (const [key, stage] of Object.entries(row.stages ?? {})) {
      const base = prior.stages?.[key] ?? { count: 0, totalMs: 0 };
      const stageCount = (stage.count ?? 0) - (base.count ?? 0);
      const totalMs = round1((stage.totalMs ?? 0) - (base.totalMs ?? 0));
      if (stageCount < 0 || totalMs < 0) { resetDetected = true; continue; }
      if (stageCount > 0) stages[key] = { count: stageCount, totalMs, meanMs: round1(totalMs / stageCount) };
    }
    if (Object.keys(stages).length) entry.stages = stages;
    // Lifecycle causes (idle-sleep, capacity-eviction, ...) for calculator wake, start and retire rows.
    const reasons = {};
    for (const [cause, total] of Object.entries(row.reasons ?? {})) {
      const value = (total ?? 0) - (prior.reasons?.[cause] ?? 0);
      if (value < 0) resetDetected = true; else if (value) reasons[cause] = value;
    }
    if (Object.keys(reasons).length) entry.reasons = reasons;
    actions[action] = entry;
  }
  const requests = Object.values(actions).reduce((sum, entry) => sum + entry.count, 0);
  return { window: windowName, requests, actions, resetDetected };
}

// openChrome's default desktop override; the phone pass restores it so later steps keep the same viewport.
export const DESKTOP_VIEWPORT = Object.freeze({ width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });

/**
 * Phone pass (full suite): 390x844 mobile viewport with 4x CPU throttling.
 * Read-only: warm load, map pan/zoom, task search filter, tab switches, a Why?
 * advisory open and the Chunk Tasks tab. Viewport and throttle are always reset.
 */
export async function measurePhonePass(chrome, step, { appUrl, net, candidate = null, timeout = 45000 }) {
  const phone = {};
  try {
    await chrome.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
    await chrome.send('Emulation.setCPUThrottlingRate', { rate: 4 });
    phone.viewport = '390x844';
    phone.cpuThrottle = 4;
    phone.warm = await step('phone.warm', () => measureLoad(chrome, net, appUrl, { clearCache: false, timeout }), { navigation: true });
    const isPhone = await chrome.evaluate(`Boolean(document.getElementById('phone-tabs') && !document.getElementById('phone-tabs').hidden)`).catch(() => false);
    phone.phoneLayout = isPhone;
    const tabSwitch = tab => pageStopwatch(chrome, {
      setup: `const button = document.getElementById('phone-tab-${tab}');
      if (!button || button.offsetParent === null) return null;`,
      action: 'button.click();',
      phases: [['paint', `document.documentElement.dataset.phoneTab === '${tab}' || button.getAttribute('aria-selected') === 'true' || button.getAttribute('aria-current') === 'page'`]],
      timeoutMs: Math.min(timeout, 5000),
    });
    phone.tabMap = await step('phone.tabMap', async () => { const r = await tabSwitch('map'); return r ? { clickToPaintMs: r.paint?.ms ?? null, primaryMs: r.paint?.ms ?? null, ...(r.timeout ? { timeout: r.timeout } : {}) } : { skipped: 'no-phone-tabs', primaryMs: null }; });
    phone.mapSweep = await step('phone.mapSweep', async () => { const sweep = await measureMapSweep(chrome, { passes: 1 }); return sweep ? { ...sweep, primaryMs: sweep.p95Ms } : { skipped: 'map-hidden', primaryMs: null }; });
    phone.tabTasks = await step('phone.tabTasks', async () => { const r = await tabSwitch('tasks'); return r ? { clickToPaintMs: r.paint?.ms ?? null, primaryMs: r.paint?.ms ?? null, ...(r.timeout ? { timeout: r.timeout } : {}) } : { skipped: 'no-phone-tabs', primaryMs: null }; });
    phone.search = await step('phone.search', async () => (await measureSearchFilter(chrome, timeout)) ?? { skipped: 'no-task-filter', primaryMs: null });
    const [, why] = advisorySurfaces().find(([name]) => name === 'why');
    phone.why = await step('phone.why', async () => measureSurface(chrome, why, timeout));
    if (candidate) {
      phone.chunkTasks = await step('phone.chunkTasks', async () => {
        await openChunkBySearch(chrome, candidate, timeout);
        return (await measureChunkTab(chrome, 'tasks', timeout, { chunkId: candidate })) ?? { skipped: 'no-chunk-panel', primaryMs: null };
      });
    }
  } finally {
    await chrome.send('Emulation.setCPUThrottlingRate', { rate: 1 }).catch(() => {});
    await chrome.send('Emulation.setDeviceMetricsOverride', DESKTOP_VIEWPORT).catch(() => {});
  }
  return phone;
}

/** Run-level UX roll-up: CLS per load and advisory opens, loading dwell and flicker totals. */
export function summarizeUx(steps = {}) {
  const entries = Object.entries(steps).filter(([, step]) => step?.ux);
  const cls = name => steps[name]?.ux?.cls ?? null;
  const advisory = entries.filter(([name]) => name.startsWith('surfaces.') || name === 'chunkMenu').map(([, step]) => step.ux.cls).filter(Number.isFinite);
  const dwell = entries.map(([, step]) => step.ux.loadingDwellMs).filter(Number.isFinite);
  const flickers = entries.map(([, step]) => step.ux.loadingFlickers).filter(Number.isFinite);
  return {
    cls: { cold: cls('cold'), warm: cls('warm'), advisoryMax: advisory.length ? Math.max(...advisory) : null, phoneWarm: cls('phone.warm') },
    loadingDwellMs: dwell.length ? round1(dwell.reduce((sum, value) => sum + value, 0)) : null,
    loadingFlickers: flickers.length ? flickers.reduce((sum, value) => sum + value, 0) : null,
    worstLoadingStep: entries.reduce((worst, [name, step]) => (step.ux.loadingDwellMs ?? 0) > (worst?.ms ?? 0) ? { step: name, ms: step.ux.loadingDwellMs } : worst, null),
  };
}

export function applyCookies(chrome, cookie, origin) {
  return Promise.all(cookie.split(';').map(part => part.trim()).filter(Boolean).map(pair => {
    const eq = pair.indexOf('=');
    return eq > 0 ? chrome.send('Network.setCookie', { name: pair.slice(0, eq), value: pair.slice(eq + 1), url: origin }) : null;
  }));
}

async function runSingleIteration(cfg, opts) {
  const chromeExe = await findChrome(opts.chrome ?? cfg.chrome);
  const profile = await mkdtemp(path.join(os.tmpdir(), 'rs3-live-bench-'));
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const readOnly = opts.mode !== 'full';
  let chrome, net, worker;
  try {
    // Use native WebSocket without Undici's dispatcher hooks so Node 24 and Node 26 both work cleanly.
    class PlainWebSocket extends globalThis.WebSocket { constructor(url) { super(url); } }
    chrome = await openChrome(chromeExe, profile, { signal: controller.signal, extraArgs: ['--window-size=1440,900'] }, { WebSocket: PlainWebSocket });
    await chrome.send('Network.enable');
    await chrome.send('Page.enable');
    await chrome.send('Performance.enable');
    const targetUrl = opts.url ?? cfg.url;
    if (!targetUrl && !cfg.joinUrl) throw new Error('Provide --url or config.url / config.joinUrl.');

    // Install the silent perf runtime and read-only network guards BEFORE the very first navigation (including joinUrl).
    await chrome.send('Page.addScriptToEvaluateOnNewDocument', { source: `(${pageBenchRuntime.toString()})(${Boolean(readOnly)});` });
    net = attachNetworkTracker(chrome, { blockWrites: readOnly });
    worker = attachWorkerObserver(chrome);
    if (readOnly) {
      await chrome.send('Fetch.enable', { patterns: [{ urlPattern: '*/api/*', requestStage: 'Request' }] });
    }

    // Authenticate first without polluting cold-load cache.
    if (cfg.joinUrl) {
      await chrome.send('Page.navigate', { url: cfg.joinUrl });
      await sleep(1500);
    } else if (cfg.cookie) {
      await applyCookies(chrome, cfg.cookie, new URL(targetUrl).origin);
    }
    const appUrl = targetUrl ?? (await chrome.evaluate('location.href'));

    const ctx = { chrome, net, worker, steps: {}, errors: [] };
    const step = createStepRunner(ctx);
    const load = clearCache => measureLoad(chrome, net, appUrl, { clearCache, timeout: opts.timeout });
    const cold = await step('cold', () => load(true), { navigation: true, rethrow: true });
    const full = opts.suite === 'full';
    // Best-effort admin counters; a non-admin session records { skipped } and never fails the run.
    const timingsBefore = full ? await readLiveTimings(chrome) : null;
    const session = await readScopedJson(chrome, '/api/session');
    const environment = await captureEnvironment(chrome, session, worker);
    const warm = await step('warm', () => load(false), { navigation: true, rethrow: true });
    const warmRepeat = opts.suite === 'full' ? await step('warmRepeat', () => load(false), { navigation: true }) : undefined;
    const mapSweep = await step('mapSweep', async () => {
      const sweep = await measureMapSweep(chrome, { passes: opts.suite === 'full' ? 3 : 1 });
      return sweep ? { ...sweep, primaryMs: sweep.p95Ms } : null;
    });
    const search = await step('search', async () => measureSearchFilter(chrome, opts.timeout));

    // Pick 2 eligible candidate chunks from the displayed member's pool (using resolved session scope).
    const st = await readScopedJson(chrome, '/api/state?view=play-v1', session);
    // Counts only (no names or ids): says whether this save is progressed or a zero-level control.
    const fixture = fixtureShape(st?.state ?? st);
    const displayedMember = await chrome.evaluate(`document.getElementById('member')?.value || null`);
    const poolKeys = st?.pools ? Object.keys(st.pools) : [];
    const activeMember = (displayedMember && st?.pools?.[displayedMember]) ? displayedMember
      : (session?.memberId && st?.pools?.[session.memberId]) ? session.memberId
      : (poolKeys[0] ?? null);
    const candidates = activeMember ? (st.pools[activeMember]?.eligible ?? []).slice(0, 2).map(item => item.id ?? item) : [];
    let chunkTasks = null, previewFirst = null, previewSecond = null, previewRevisit = null;
    const resetChunkTabToNeutral = () => chrome.evaluate(`document.querySelector('#chunk-info [data-tab="contents"]')?.click()`).catch(() => {});
    // Settlement is verified against the chunk each tab was opened for.
    const tab = (name, tabId, chunkId) => step(name, () => measureChunkTab(chrome, tabId, opts.timeout, { chunkId }));
    if (candidates.length >= 1) {
      await openChunkBySearch(chrome, candidates[0], opts.timeout);
      chunkTasks = await tab('chunkTasks', 'tasks', candidates[0]);
      previewFirst = await tab('previewFirst', 'unlock', candidates[0]);
      await resetChunkTabToNeutral();
    }
    if (candidates.length >= 2) {
      await openChunkBySearch(chrome, candidates[1], opts.timeout);
      previewSecond = await tab('previewSecond', 'unlock', candidates[1]);
      await resetChunkTabToNeutral();
      await openChunkBySearch(chrome, candidates[0], opts.timeout);
      previewRevisit = await tab('previewRevisit', 'unlock', candidates[0]);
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
      // Write probes reopen the first candidate so post-burst Chunk Tasks has a panel.
      if (candidates.length >= 1) await openChunkBySearch(chrome, candidates[0], opts.timeout).catch(() => {});
      writes = await measureWrites(chrome, step, session, opts.timeout, { rollTwo: full, chunkId: candidates[0] ?? null });
    }

    let fullSuite = {};
    if (full) {
      const surfaces = {};
      for (const [name, spec] of advisorySurfaces({ searchQuery: candidates[0] ?? '1' })) {
        surfaces[name] = (await step(`surfaces.${name}`, () => measureSurface(chrome, spec, opts.timeout))) ?? { skipped: 'error' };
      }
      const chunkMenu = (await step('chunkMenu', () => measureChunkMenu(chrome, Math.min(opts.timeout, 5000)))) ?? { skipped: 'error' };
      const phone = await measurePhonePass(chrome, step, { appUrl, net, candidate: candidates[0] ?? null, timeout: opts.timeout });
      const timingsAfter = timingsBefore?.body ? await readLiveTimings(chrome) : null;
      const liveTimings = !timingsBefore?.body ? { skipped: timingsBefore?.skipped ?? 'unavailable' }
        : !timingsAfter?.body ? { skipped: timingsAfter?.skipped ?? 'unavailable' }
        : liveTimingsDelta(timingsBefore.body, timingsAfter.body);
      fullSuite = { surfaces, chunkMenu, phone, liveTimings };
    }
    return {
      environment, fixture, cold, warm, ...(warmRepeat !== undefined ? { warmRepeat } : {}), mapSweep, search,
      chunkTasks, previewFirst, previewSecond, previewRevisit, writes, ...fullSuite,
      ux: summarizeUx(ctx.steps),
      steps: ctx.steps, ...(ctx.errors.length ? { errors: ctx.errors } : {}),
    };
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    net?.detach();
    worker?.detach();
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
  const summary = buildReceipt(runs, { label: opts.label, mode: opts.mode, suite: opts.suite, expectedRuns: opts.runs, benchSource: sourceIdentity() });
  await mkdir(opts.outDir, { recursive: true });
  const stamp = summary.capturedAt.replace(/[:.]/g, '-');
  const outFile = path.join(opts.outDir, `${opts.label}-${stamp}.json`);
  await writeFile(outFile, JSON.stringify(summary, null, 2) + '\n', { mode: 0o600 });
  console.log(`Saved live benchmark receipt (schemaVersion ${SCHEMA_VERSION}, ${runs.length} run(s), medians): ${outFile}`);
  console.log(`\nGoal (≤${summary.verdict.goalMs} ms ${summary.verdict.statistic}): ${summary.verdict.verdict.toUpperCase()}${summary.verdict.reasons.length ? `\n  - ${summary.verdict.reasons.join('\n  - ')}` : ''}`);
  if (summary.severeStallCount) console.log(`\nWARNING: ${summary.severeStallCount} severe stall(s) recorded; see the stall list below.`);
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
