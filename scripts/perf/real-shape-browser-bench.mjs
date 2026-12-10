#!/usr/bin/env node
// Real-shape browser bench: the Chunk Tasks and Preview clicks a progressed duo
// player makes, measured from click to the current result on screen, on an
// isolated local server. Synthetic fixture, ~75 ms RTT, not live.
//
// Every server runs on 127.0.0.1:0 in a fresh temp workspace removed in
// `finally`, from a scrubbed environment, with synthetic saves only: the
// progressed real-shape duo (skills, quests, completions, travel rules and
// overrides) and a zero-level control with the same map. Headless Chrome can
// resolve 127.0.0.1 only and runs with ~75 ms added latency and a 4x CPU slowdown.
//
// Scenarios (each per fixture):
//   cold          fresh server and calculator, empty warm store, fresh browser profile
//   warm          the same chunk again after a reload, server cache warm
//   break-reload  the tab leaves, every calculator retires (confirmed over IPC), then the
//                 reload: first task list, revalidations, module waterfall
//   idle-wake     the first Chunk Tasks and Preview clicks after that reload, on a new chunk
//   supersession  an uncached Preview the server confirms is in flight is abandoned by a
//                 reload (the server must report that same request closed unfinished),
//                 then Chunk Tasks on that chunk; without that evidence the sample fails
//   tab-switch    an uncached Preview the server confirms is in flight, then Chunk Tasks
//                 while it keeps running (a tab switch does not cancel a Preview)
// supersession and tab-switch run on their own server with Preview prewarm off, so
// the Preview they hold is uncached; the receipt records that.
// An open tab's event stream keeps its calculator resident, so a calculator only
// idle-retires after the tab closes or loses its stream; the break models that.
//
// What this proves and does not: see docs/perf/real-shape-browser-bench.md.
import { fork } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleep, until } from './cdp.mjs';
import { findChrome, measureLoad, openChunkBySearch, measureChunkTab, liveTimingsDelta } from './live-site-bench.mjs';
import { openBenchBrowser, joinPicker, setGroupView, scrubbedServerEnv, assertIsolatedWorkspace } from './synthetic-scale-bench.mjs';
import { evaluateGoal, percentile, stepCacheState, stepWorkerState } from './bench-verdict.mjs';
import { sourceIdentity } from './source-identity.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER_ENTRY = path.join(ROOT, 'scripts/perf/real-shape-browser-server.mjs');
const DEFAULT_OUT = path.join(ROOT, '.local/perf/real-shape-runs');
export const DISCLAIMER = 'synthetic fixture, ~75 ms RTT, not live';
export const RECEIPT_KIND = 'real-shape-browser';
export const SCENARIOS = Object.freeze(['cold', 'warm', 'idle-wake', 'supersession', 'tab-switch', 'break-reload']);
export const FIXTURES = Object.freeze(['progressed', 'zero-level']);

const USAGE = `Usage: node scripts/perf/real-shape-browser-bench.mjs [options]

Real-shape browser bench (${DISCLAIMER}). Isolated 127.0.0.1 server, synthetic saves only.

Options:
  --runs <n>            Samples per scenario and fixture (default 3; the verdict needs 3)
  --scenarios <csv>     Subset of: ${SCENARIOS.join(', ')} (default: all)
  --fixtures <csv>      Subset of: ${FIXTURES.join(', ')} (default: both)
  --idle-ms <ms>        Calculator idle deadline for idle-wake/break-reload
                        (default: RS3_WORKER_IDLE_MS or 5000)
  --latency-ms <ms>     Added request latency (default 75)
  --cpu-throttle <x>    Chrome CPU slowdown (default 4)
  --no-prediction-prewarm  Diagnostic only: start servers without Preview prewarm
                        (production prewarms; receipts record the setting)
  --label <name>        Receipt label (default: real-shape)
  --out-dir <dir>       Receipt directory (default: .local/perf/real-shape-runs)
  --timeout <ms>        Per-wait timeout (default 120000)
  --chrome <path>       Chrome/Edge executable (default: auto-detect)
  --help                Show this help`;

const round1 = value => Number.isFinite(value) ? Math.round(value * 10) / 10 : null;
const now = () => performance.timeOrigin + performance.now();

export function parseCli(args, env = process.env) {
  const envIdle = Number(env.RS3_WORKER_IDLE_MS);
  const opts = { runs: 3, scenarios: [...SCENARIOS], fixtures: [...FIXTURES], idleMs: Number.isSafeInteger(envIdle) && envIdle > 0 ? envIdle : 5000,
    latencyMs: 75, cpuThrottle: 4, predictionPrewarm: true, label: 'real-shape', outDir: DEFAULT_OUT, timeout: 120000, chrome: null };
  const list = (value, allowed, name) => {
    const items = String(value ?? '').split(',').map(item => item.trim()).filter(Boolean);
    const bad = items.filter(item => !allowed.includes(item));
    if (!items.length || bad.length) throw new TypeError(`${name} must be a subset of ${allowed.join(', ')}`);
    // A repeated name would run that pass twice, and the second pass would replace the first's results (failures included).
    const repeated = items.filter((item, index) => items.indexOf(item) !== index);
    if (repeated.length) throw new TypeError(`${name} lists ${[...new Set(repeated)].join(', ')} more than once`);
    return items;
  };
  const positive = (value, name) => { const number = Number(value); if (!Number.isFinite(number) || number <= 0) throw new TypeError(`${name} must be a positive number`); return number; };
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') return { help: true };
    if (arg === '--runs') opts.runs = Math.round(positive(args[++i], '--runs'));
    else if (arg === '--scenarios') opts.scenarios = list(args[++i], SCENARIOS, '--scenarios');
    else if (arg === '--fixtures') opts.fixtures = list(args[++i], FIXTURES, '--fixtures');
    else if (arg === '--idle-ms') opts.idleMs = Math.round(positive(args[++i], '--idle-ms'));
    else if (arg === '--latency-ms') opts.latencyMs = positive(args[++i], '--latency-ms');
    else if (arg === '--cpu-throttle') opts.cpuThrottle = positive(args[++i], '--cpu-throttle');
    else if (arg === '--no-prediction-prewarm') opts.predictionPrewarm = false;
    else if (arg === '--label') opts.label = String(args[++i] ?? '').replace(/[^\w.-]/g, '') || 'real-shape';
    else if (arg === '--out-dir') opts.outDir = path.resolve(String(args[++i]));
    else if (arg === '--timeout') opts.timeout = Math.round(positive(args[++i], '--timeout'));
    else if (arg === '--chrome') opts.chrome = args[++i];
    else throw new TypeError(`Unknown argument: ${arg}`);
  }
  return opts;
}

// ---------------------------------------------------------------- server child

async function startServerProcess(workspace, timeoutMs = 180000) {
  const child = fork(SERVER_ENTRY, [workspace], { cwd: workspace, execArgv: [], windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe', 'ipc'], env: scrubbedServerEnv(process.env, workspace) });
  let stderr = '', nextId = 0;
  child.stderr.on('data', chunk => { stderr = (stderr + chunk.toString()).slice(-4000); });
  const pending = new Map(), lifecycle = [], requests = [];
  const failAll = error => { for (const { reject } of pending.values()) reject(error); pending.clear(); };
  child.on('exit', code => failAll(new Error(`Real-shape server exited (${code}). ${stderr.slice(-600)}`)));
  try {
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Real-shape server startup timed out. ${stderr.slice(-600)}`)), timeoutMs);
      child.once('message', message => { clearTimeout(timer); resolve(message); });
      child.once('exit', code => { clearTimeout(timer); reject(new Error(`Real-shape server exited during startup (${code}). ${stderr.slice(-600)}`)); });
    });
  } catch (error) {
    // The caller never gets this child, so stop it here; an open IPC channel
    // would otherwise keep the bench process alive after the error.
    if (child.exitCode === null && child.signalCode === null) {
      const exited = new Promise(resolve => child.once('exit', resolve));
      child.kill();
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, 5000))]);
    }
    if (child.connected) child.disconnect();
    throw error;
  }
  child.on('message', message => {
    if (message?.type === 'lifecycle') {
      lifecycle.push({ at: message.at, event: message.event, worker: message.worker ?? null, initiator: message.initiator ?? null, reason: message.reason ?? null,
        ...(message.event === 'start' ? { previous: message.previous ?? null } : {}) });
      return;
    }
    if (message?.type === 'request') { requests.push({ at: message.at, event: message.event, request: message.request, chunkId: message.chunkId ?? null, finished: message.finished ?? null, status: message.status ?? null }); return; }
    const entry = pending.get(message?.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error)); else entry.resolve(message.value);
  });
  const call = (type, payload = {}, waitMs = timeoutMs) => new Promise((resolve, reject) => {
    if (!child.connected) { reject(new Error('Real-shape server is not connected.')); return; }
    const id = ++nextId;
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`Real-shape server ${type} timed out.`)); }, waitMs);
    pending.set(id, { resolve: value => { clearTimeout(timer); resolve(value); }, reject: error => { clearTimeout(timer); reject(error); } });
    child.send({ id, type, ...payload });
  });
  return {
    child, lifecycle, requests,
    start: config => call('start', { config }),
    stop: () => call('stop'),
    warmStore: () => call('warm-store', {}, 10000).catch(() => ({ packs: null })),
    clock: () => call('clock', {}, 5000),
    async exit() {
      if (child.exitCode !== null) return;
      const exited = new Promise(resolve => child.once('exit', resolve));
      await call('exit', {}, 20000).catch(() => {});
      await Promise.race([exited, sleep(5000)]);
      if (child.exitCode === null) { child.kill(); await Promise.race([exited, sleep(3000)]); }
    },
  };
}

function adminTimings(base, token) {
  return new Promise(resolve => {
    const request = httpRequest(`${base}/api/admin/live-timings`, { headers: { Authorization: `Bearer ${token}` }, agent: false }, response => {
      const chunks = [];
      response.on('data', chunk => chunks.push(chunk));
      response.on('end', () => { try { resolve(response.statusCode === 200 ? JSON.parse(Buffer.concat(chunks).toString()) : null); } catch { resolve(null); } });
      response.on('error', () => resolve(null));
    });
    request.on('error', () => resolve(null));
    request.end();
  });
}

// ---------------------------------------------------------------- pure helpers

/**
 * Pure: per-calculator state at `at` from IPC start/ready/exit events, as a
 * Map of worker id -> { startedAt, readyAt }. readyAt is null while the
 * calculator is still loading. Exited calculators are absent.
 */
export function calculatorStates(events, at = Infinity) {
  const states = new Map();
  for (const event of events) {
    if (!(event.at <= at) || event.worker == null) continue;
    if (event.event === 'start') states.set(event.worker, { startedAt: event.at, readyAt: null });
    else if (event.event === 'ready' && states.has(event.worker)) states.get(event.worker).readyAt ??= event.at;
    else if (event.event === 'exit') states.delete(event.worker);
  }
  return states;
}

/** Pure: running calculators (loading or ready) implied by IPC events up to `at`. */
export function liveCalculators(events, at = Infinity) {
  return calculatorStates(events, at).size;
}

/**
 * Pure: calculator state for a step window [from, to] from per-calculator IPC
 * events. A calculator started in the window that reported ready by `to`, or
 * one still loading at `from` that became ready in the window, is a cold
 * start; a calculator that became ready after `since` (a confirmed idle
 * retirement) and before the window was woken for this visit; a calculator
 * ready at `from` is ready; every calculator exited and none running is
 * retired. Anything else is unknown: a spawn alone does not prove readiness,
 * so a start in the window with no ready event makes the step unknown.
 */
export function ipcWorkerState(events, from, to, since = undefined) {
  const atFrom = calculatorStates(events, from);
  const started = events.filter(event => event.event === 'start' && event.at >= from && event.at <= to);
  if (started.length) return started.every(start => events.some(event => event.event === 'ready' && event.worker === start.worker && event.at >= start.at && event.at <= to)) ? 'cold-start' : 'unknown';
  const ready = [...atFrom.values()].filter(state => state.readyAt !== null);
  const loading = [...atFrom.entries()].filter(([, state]) => state.readyAt === null).map(([worker]) => worker);
  if (loading.some(worker => events.some(event => event.event === 'ready' && event.worker === worker && event.at > from && event.at <= to))) return 'cold-start';
  if (Number.isFinite(since) && ready.some(state => state.readyAt >= since)) return 'woken';
  if (ready.length) return 'ready';
  if (!atFrom.size && events.some(event => event.event === 'exit' && event.at <= from)) return 'retired';
  return 'unknown';
}

/** Pure: the retirement causes seen in a window, by closed reason. */
export function retirementsBetween(events, from, to) {
  const out = {};
  for (const event of events) if (event.event === 'retirement' && event.at >= from && event.at <= to) out[event.reason ?? 'unknown'] = (out[event.reason ?? 'unknown'] ?? 0) + 1;
  return out;
}

/** Pure: an idle retirement (not a failure, restart or eviction). */
export const isIdleRetirement = event => event.event === 'retirement' && (event.initiator === 'idle' || event.reason === 'pool-idle' || event.reason === 'idle-sleep');

/**
 * Pure: a break is confirmed only when no calculator is left running and every
 * calculator that exited in the window exited because it idle-retired: its own
 * last retirement or failure before the exit is an idle retirement. One
 * calculator idling out while another crashed, restarted or was evicted is not
 * a player's break, and neither is a window with no idle retirement at all.
 */
export function breakConfirmed(events, since, at) {
  if (liveCalculators(events, at) !== 0) return false;
  const window = events.filter(event => event.at >= since && event.at <= at);
  const exits = window.filter(event => event.event === 'exit');
  if (!exits.length || !window.some(isIdleRetirement)) return false;
  return exits.every(exit => {
    const cause = events.filter(event => (event.event === 'retirement' || event.event === 'failure' || event.event === 'restart') && event.worker === exit.worker && event.at <= exit.at).at(-1);
    return Boolean(cause) && isIdleRetirement(cause) && cause.at >= since;
  });
}

/**
 * Pure: what supplied the task list on a reload, from the Server-Timing of its
 * 2xx /api/tasks replies. Asset caching (304s, disk cache) is reported apart
 * and never makes the task result 'warm'. Mixed or missing labels are unknown.
 */
export function loadTaskCacheState(serverTiming) {
  const labels = [...new Set((Array.isArray(serverTiming) ? serverTiming : []).filter(entry => entry?.route === '/api/tasks' && entry.status >= 200 && entry.status < 300).map(entry => entry.desc ?? null))];
  if (labels.length !== 1) return 'unknown';
  return { computed: 'computed', wasm: 'computed', coalesced: 'coalesced', cache: 'server-cache' }[labels[0]] ?? 'unknown';
}

/**
 * Pure: cancellation evidence for one Preview request from the server's IPC
 * request events. The request is the first in-flight Preview for `chunkId`
 * after `since`. 'cancelled' needs that same request to have closed unfinished
 * after `cancelAt`; 'completed' means it finished; otherwise it is still in
 * flight (or was never seen).
 */
export function previewRequestOutcome(requests, { chunkId, since, cancelAt = since }) {
  const start = requests.find(event => event.event === 'predict-in-flight' && event.at >= since && String(event.chunkId) === String(chunkId));
  if (!start) return { outcome: 'not-sent', request: null };
  const end = requests.find(event => event.event === 'predict-end' && event.request === start.request);
  if (!end) return { outcome: 'in-flight', request: start.request, inFlightAt: start.at };
  const base = { request: start.request, inFlightAt: start.at, endedAt: end.at, status: end.status };
  if (end.finished) return { ...base, outcome: end.at <= cancelAt ? 'finished-before-cancel' : 'completed' };
  return { ...base, outcome: end.at >= cancelAt ? 'cancelled' : 'closed-before-cancel' };
}

/**
 * Pure: offset of a remote clock from the local one, from one round trip.
 * The remote reading happened between `before` and `after` (local clock), so
 * offset = remote - midpoint, uncertain by half the round trip.
 */
export function clockOffset({ before, remote, after }) {
  if (![before, remote, after].every(Number.isFinite) || after < before) return null;
  return { offset: remote - (before + after) / 2, uncertainty: (after - before) / 2 };
}
/** Pure: the tightest of several round trips. */
export const bestOffset = readings => readings.filter(Boolean).sort((a, b) => a.uncertainty - b.uncertainty)[0] ?? null;

/**
 * Pure: whether the held Preview really ran across the Chunk Tasks click, on
 * the server's clock. Only 'completed' (the same request finished after the
 * click) is what tab-switch measures; a Preview that ended or was cancelled
 * before the click, never ended, or whose span cannot be separated from the
 * click by more than the clock uncertainty does not qualify.
 */
export function previewSpansClick(requests, { chunkId, since, clickAt, uncertainty }) {
  if (!Number.isFinite(clickAt) || !Number.isFinite(uncertainty)) return { ok: false, reason: 'click-time-unknown', evidence: previewRequestOutcome(requests, { chunkId, since }) };
  const evidence = previewRequestOutcome(requests, { chunkId, since, cancelAt: clickAt });
  if (evidence.outcome !== 'completed') return { ok: false, reason: evidence.outcome, evidence };
  // A Preview that failed (e.g. 504) did not run to a result, so it proves nothing.
  if (!(evidence.status >= 200 && evidence.status < 300)) return { ok: false, reason: 'preview-failed', evidence };
  if (!(evidence.inFlightAt < clickAt - uncertainty)) return { ok: false, reason: 'started-after-click', evidence };
  if (!(evidence.endedAt > clickAt + uncertainty)) return { ok: false, reason: 'ended-before-click', evidence };
  return { ok: true, reason: null, evidence };
}

/**
 * Pure: hands out each chunk once. When none is left it returns null, so a
 * scenario that needs an unopened (uncached) chunk records a missing sample
 * instead of reusing one.
 */
export function freshChunks(chunks) {
  let next = 0;
  return () => next < chunks.length ? chunks[next++] : null;
}

/** Pure: one verdict sample from a measureChunkTab step result. */
export function clickSample(step, { lifecycle = [], from, to, since, attempt = 1 } = {}) {
  if (!step) return { ms: null, ackMs: null, attempt, ok: false, failure: 'step-error', cacheState: 'unknown', workerState: 'unknown' };
  const ok = step.outcome === 'settled' && Number.isFinite(step.clickToPaintMs);
  // When IPC saw a calculator spawn in the step but no readiness, it says
  // 'unknown'; the SSE summary must not upgrade that to a cold start.
  const sse = stepWorkerState(step.worker), ipc = ipcWorkerState(lifecycle, from, to, since);
  const ipcSawSpawn = lifecycle.some(event => event.event === 'start' && event.at >= from && event.at <= to);
  return { ms: ok ? step.clickToPaintMs : null, ackMs: step.ackMs ?? null, attempt, ok, ...(ok ? {} : { failure: step.failed ?? step.timeout ?? step.outcome ?? 'failed' }),
    cacheState: stepCacheState(step), workerState: ipc !== 'unknown' ? ipc : ipcSawSpawn ? 'unknown' : sse, sseWorkerState: sse, source: step.source ?? null, applied: step.applied ?? null,
    revisionOk: step.revisionOk ?? null, sawStale: step.sawStale ?? false, states: step.states ?? [], serverTiming: (step.serverTiming ?? []).map(entry => ({ route: entry.route, status: entry.status, totalMs: entry.totalMs, desc: entry.desc })) };
}

/** Pure: per-scenario table rows (p50/p90 over all samples; failures count as misses). */
export function summarizeSamples(samples) {
  const values = samples.map(sample => sample.ok ? sample.ms : Infinity);
  const show = value => value === Infinity ? 'failed' : round1(value);
  return { n: samples.length, failures: samples.filter(sample => !sample.ok).length,
    p50: show(percentile(values, 50)), p90: show(percentile(values, 90)),
    ackP50: round1(percentile(samples.map(sample => sample.ackMs).filter(Number.isFinite), 50)) };
}

export const SCENARIO_ROWS = Object.freeze([
  ['chunkTasks', 'cold', 'Chunk Tasks click → rows settled'], ['preview', 'cold', 'Preview first click → settled'],
  ['chunkTasks', 'warm', 'Chunk Tasks click → rows settled'], ['preview', 'warm', 'Preview first click → settled'],
  ['chunkTasks', 'idle-wake', 'Chunk Tasks click → rows settled'], ['preview', 'idle-wake', 'Preview first click → settled'],
  ['chunkTasks', 'supersession', 'Chunk Tasks after a cancelled Preview → rows settled'],
  ['chunkTasks', 'tab-switch', 'Chunk Tasks while Preview runs → rows settled'],
  ['load', 'break-reload', 'Load after a break → task list'],
]);

const missingSample = failure => ({ ms: null, ackMs: null, attempt: 1, ok: false, missing: true, failure, cacheState: 'unknown', workerState: 'unknown' });

/**
 * Pure: verdict evidence over the full required matrix, every fixture ×
 * scenario row × run. An absent scenario, a skipped one, or one with fewer
 * samples than runs is padded with missing attempts that carry the reason, so
 * missing coverage blocks the verdict instead of dropping out of it.
 */
export function realShapeEvidence(results, { runs = 3 } = {}) {
  const scenarios = [];
  const fixtures = [...new Set([...FIXTURES, ...Object.keys(results ?? {})])];
  for (const fixture of fixtures) for (const [metric, scenario] of SCENARIO_ROWS) {
    const entry = results?.[fixture]?.[scenario];
    const id = `${metric}:${scenario}:${fixture}`;
    if (entry?.skipped) { scenarios.push({ id, fixture, required: true, skipped: entry.skipped, samples: Array.from({ length: runs }, () => missingSample(`skipped: ${entry.skipped}`)) }); continue; }
    const samples = [...(entry?.[metric] ?? [])];
    while (samples.length < runs) samples.push(missingSample(entry ? 'not-run' : 'scenario not run'));
    scenarios.push({ id, fixture, required: true, samples });
  }
  return { scope: 'synthetic-local', scenarios };
}

export function formatMarkdown(receipt) {
  const lines = [`## Real-shape browser bench (${DISCLAIMER})`, '',
    `Label \`${receipt.label}\`, ${receipt.capturedAt}. Chrome ${receipt.emulation.latencyMs} ms added latency, ${receipt.emulation.cpuThrottle}x CPU slowdown; calculator idle deadline ${receipt.idleMs} ms.`, '',
    receipt.source?.sourceSha256 ? `Measured source: commit \`${receipt.source.commit.slice(0, 12)}\`${receipt.source.dirty ? ' with local changes' : ''}, ${receipt.source.paths.join(' + ')} SHA-256 \`${receipt.source.sourceSha256.slice(0, 16)}\` (${receipt.source.files} files${!Array.isArray(receipt.source.untracked) ? '; tracked files only, untracked files were not hashed' : receipt.source.untracked.length ? `, ${receipt.source.untracked.length} untracked` : ''}).`
      : `Measured source: unknown${receipt.source?.error ? ` (${receipt.source.error})` : ''}.`, '',
    ...(receipt.appSource?.sourceSha256 ? [`App code: ${receipt.appSource.dirty ? 'local changes against' : 'unchanged from'} commit \`${receipt.appSource.commit.slice(0, 12)}\`, SHA-256 \`${receipt.appSource.sourceSha256.slice(0, 16)}\` (${receipt.appSource.files} files).${receipt.retirementObserver ? ` Retirements reported by the ${receipt.retirementObserver} observer.` : ''}`, ''] : []),
    `**Goal verdict (≤${receipt.verdict.goalMs} ms ${receipt.verdict.statistic}): ${receipt.verdict.verdict}.** ${receipt.verdict.note}`];
  if (receipt.verdict.reasons.length) lines.push('', ...receipt.verdict.reasons.map(reason => `- ${reason}`));
  lines.push('', '| Fixture | Scenario | Measure | n | fail | p50 ms | p90 ms | ack p50 ms |', '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const fixture of new Set([...FIXTURES, ...Object.keys(receipt.results)])) for (const [metric, scenario, label] of SCENARIO_ROWS) {
    const entry = receipt.results[fixture]?.[scenario];
    if (!entry) { lines.push(`| ${fixture} | ${scenario} | ${label} | 0 | — | not run | — | — |`); continue; }
    if (entry.skipped) { lines.push(`| ${fixture} | ${scenario} | ${label} | 0 | — | skipped: ${entry.skipped} | — | — |`); continue; }
    const row = summarizeSamples(entry[metric] ?? []);
    lines.push(`| ${fixture} | ${scenario} | ${label} | ${row.n} | ${row.failures} | ${row.p50 ?? '—'} | ${row.p90 ?? '—'} | ${row.ackP50 ?? '—'} |`);
  }
  const held = Object.entries(receipt.results).flatMap(([fixture, byScenario]) => ['supersession', 'tab-switch'].filter(scenario => Array.isArray(byScenario[scenario]?.chunkTasks))
    .map(scenario => {
      const counts = {};
      for (const sample of byScenario[scenario].chunkTasks) { const outcome = sample.preview?.outcome ?? 'no evidence'; counts[outcome] = (counts[outcome] ?? 0) + 1; }
      return `| ${fixture} | ${scenario} | ${Object.entries(counts).map(([outcome, count]) => `${outcome} ×${count}`).join(', ')} |`;
    }));
  if (held.length) lines.push('', 'Held Preview request, as the server reported it (supersession needs `cancelled`):', '', '| Fixture | Scenario | Preview request outcomes |', '| --- | --- | --- |', ...held);
  const loads = Object.entries(receipt.results).flatMap(([fixture, byScenario]) => (byScenario['break-reload']?.loads ?? []).map(load => ({ fixture, ...load })));
  if (loads.length) {
    lines.push('', '| Fixture | Load after a break | task list ms | 304s | JS waterfall depth | disk cache hits |', '| --- | ---: | ---: | ---: | ---: | ---: |');
    loads.forEach((load, index) => lines.push(`| ${load.fixture} | #${index + 1} | ${load.tasksShownMs ?? '—'} | ${load.http304 ?? '—'} | ${load.jsWaterfallDepth ?? '—'} | ${load.fromDiskCache ?? '—'} |`));
  }
  return lines.join('\n');
}

// ---------------------------------------------------------------- browser steps

async function openEmulatedBrowser(run, name) {
  const browser = await openBenchBrowser(run, name);
  await browser.chrome.send('Network.emulateNetworkConditions', { offline: false, latency: run.opts.latencyMs, downloadThroughput: -1, uploadThroughput: -1 });
  await browser.chrome.send('Emulation.setCPUThrottlingRate', { rate: run.opts.cpuThrottle });
  return browser;
}

async function closeBrowser(run, browser) {
  if (!browser) return;
  run.browsers.delete(browser);
  await browser.close();
}

/** Joins through the invite link; returns the first (cold) load marks of that document. */
async function join(browser, inviteUrl, timeout) {
  await joinPicker(browser, inviteUrl, timeout);
  await setGroupView(browser.chrome, false, timeout);
  return browser.chrome.evaluate(`(() => { const first = name => { const m = (globalThis.__rs3Perf?.events ?? []).find(e => e.name === name); return m ? Math.round(m.time * 10) / 10 : null; };
    return { tasksShownMs: first('tasks-shown') ?? first('duo-tasks-shown'), stateAdoptedMs: first('state-adopted') }; })()`);
}

/** Chunk Tasks then Preview on one chunk, as two measured steps. */
async function measureChunk(run, browser, server, scope, chunkId, { preview = true, since } = {}) {
  const { chrome, step } = browser, timeout = run.opts.timeout;
  await openChunkBySearch(chrome, chunkId, timeout);
  let from = now();
  const tasks = await step(`${scope}:chunkTasks`, () => measureChunkTab(chrome, 'tasks', timeout, { chunkId }));
  const chunkTasks = clickSample(tasks, { lifecycle: server.lifecycle, from, to: now(), since });
  let previewSample = null;
  if (preview) {
    from = now();
    const result = await step(`${scope}:preview`, () => measureChunkTab(chrome, 'unlock', timeout, { chunkId }));
    previewSample = clickSample(result, { lifecycle: server.lifecycle, from, to: now(), since });
  }
  await chrome.evaluate(`document.getElementById('chunk-close')?.click()`).catch(() => {});
  return { chunkTasks, preview: previewSample };
}

/**
 * A break: the tab leaves the site, which closes its event stream. An open
 * stream keeps the calculator resident (session-residency), so idle retirement
 * can only follow a closed tab or a lost stream. Waits until every calculator
 * process of this server has exited after an idle retirement (IPC-confirmed);
 * a failure, restart or eviction alone does not confirm a break.
 */
async function takeBreak(run, browser, server) {
  const since = now(), deadline = since + run.opts.idleMs * 4 + 60000;
  await browser.chrome.send('Page.navigate', { url: 'about:blank' });
  while (now() < deadline) {
    const at = now();
    if (breakConfirmed(server.lifecycle, since, at)) return { confirmed: true, at: since, waitedMs: round1(at - since), retirements: retirementsBetween(server.lifecycle, since, at) };
    await sleep(250);
  }
  return { confirmed: false, at: since, waitedMs: round1(now() - since), live: liveCalculators(server.lifecycle), retirements: retirementsBetween(server.lifecycle, since, now()) };
}

// ---------------------------------------------------------------- scenarios

/** Pads one metric's samples with failed attempts up to the run count. */
function padTo(samples, runs, failure) {
  while (samples && samples.length < runs) samples.push({ ...clickSample(null), failure });
}

async function withServer(run, config, fn) {
  // Each server's calculator events stand alone.
  run.server.lifecycle.length = 0;
  run.server.requests.length = 0;
  const startedAt = now();
  const started = await run.server.start({ idleMs: 3600000, predictionPrewarm: run.opts.predictionPrewarm, ...config });
  run.retirementObserver ??= started.retirementObserver ?? null;
  const before = await adminTimings(started.privateBase, started.accessToken);
  let browser;
  try {
    browser = await openEmulatedBrowser(run, config.name);
    return await fn(started, browser);
  } finally {
    const after = await adminTimings(started.privateBase, started.accessToken);
    run.liveTimings[config.name] = before && after ? liveTimingsDelta(before, after) : { skipped: 'live timings unavailable' };
    run.warmStore[config.name] = await run.server.warmStore();
    // Calculator transitions for this server, relative to its start (closed reasons only).
    run.lifecycle[config.name] = run.server.lifecycle.map(event => ({ ...event, at: round1(event.at - startedAt) }));
    // Preview request in-flight/end events (request id and chunk id only), relative to server start.
    run.previewRequests[config.name] = run.server.requests.map(event => ({ ...event, at: round1(event.at - startedAt) }));
    if (browser) { run.errors.push(...browser.ctx.errors.map(error => ({ ...error, server: config.name }))); }
    await closeBrowser(run, browser);
    await run.server.stop();
  }
}

async function scenarioCold(run, fixture) {
  const out = { chunkTasks: [], preview: [], loads: [] };
  for (let i = 0; i < run.opts.runs; i++) {
    const name = `cold-${fixture}-${i + 1}`;
    try {
      await withServer(run, { name, fixture }, async (started, browser) => {
        run.fixtures[fixture] ??= started.shape;
        const load = await join(browser, started.inviteUrl, run.opts.timeout);
        out.loads.push(load);
        const sample = await measureChunk(run, browser, run.server, name, started.candidates[0]);
        out.chunkTasks.push(sample.chunkTasks); out.preview.push(sample.preview);
      });
    } catch (error) {
      run.errors.push({ step: name, message: String(error?.message ?? error).slice(0, 300) });
      out.chunkTasks.push(clickSample(null)); out.preview.push(clickSample(null));
    }
  }
  return out;
}

async function scenarioWarm(run, fixture) {
  const out = { warm: { chunkTasks: [], preview: [], loads: [] } };
  const name = `warm-${fixture}`;
  try {
    await withServer(run, { name, fixture }, async (started, browser) => {
      run.fixtures[fixture] ??= started.shape;
      await join(browser, started.inviteUrl, run.opts.timeout);
      const [chunk] = started.candidates;
      // Warm-up (not a sample): the first computation of this chunk on this server.
      await measureChunk(run, browser, run.server, `${name}:warmup`, chunk);
      for (let i = 0; i < run.opts.runs; i++) {
        const load = await browser.step(`${name}:reload-${i + 1}`, () => measureLoad(browser.chrome, browser.net, browser.appUrl, { clearCache: false, timeout: run.opts.timeout }), { navigation: true });
        out.warm.loads.push({ tasksShownMs: load?.tasksShownMs ?? load?.duoTasksShownMs ?? null });
        await setGroupView(browser.chrome, false, run.opts.timeout);
        const sample = await measureChunk(run, browser, run.server, `${name}:${i + 1}`, chunk);
        out.warm.chunkTasks.push(sample.chunkTasks); out.warm.preview.push(sample.preview);
      }
    });
  } catch (error) {
    run.errors.push({ step: name, message: String(error?.message ?? error).slice(0, 300) });
    padTo(out.warm?.chunkTasks, run.opts.runs, 'scenario-error'); padTo(out.warm?.preview, run.opts.runs, 'scenario-error');
  }
  return out;
}

/**
 * Opens `chunkId`, clicks Preview and waits until the server reports that
 * chunk's Preview request in flight. Opening a chunk already starts its Preview
 * request (chunk planning asks for the unlock delta) and the Preview tab reuses
 * it, so the request is tracked from the open, not from the tab click. Returns
 * the request outcome so far (not-sent, in-flight, or already ended).
 */
async function startHeldPreview(run, browser, server, chunkId) {
  const since = now();
  await openChunkBySearch(browser.chrome, chunkId, run.opts.timeout);
  await browser.chrome.evaluate(`document.querySelector('#chunk-info [data-tab="unlock"]')?.click()`);
  await until(() => previewRequestOutcome(server.requests, { chunkId, since }).outcome !== 'not-sent', 15000, 10, 'Preview request in flight').catch(() => {});
  return { since, ...previewRequestOutcome(server.requests, { chunkId, since }) };
}

// Added to the measured clock uncertainty: timer resolution and drift between readings.
const CLOCK_MARGIN_MS = 5;
/** Page and server clock offsets from the bench clock, each the tightest of three round trips. */
async function calibrateClocks(chrome, server) {
  const page = [], remote = [];
  for (let i = 0; i < 3; i++) {
    let before = now();
    const pageAt = await chrome.evaluate('performance.timeOrigin + performance.now()').catch(() => null);
    page.push(clockOffset({ before, remote: pageAt, after: now() }));
    before = now();
    const serverAt = (await server.clock().catch(() => null))?.at;
    remote.push(clockOffset({ before, remote: serverAt, after: now() }));
  }
  const best = { page: bestOffset(page), server: bestOffset(remote) };
  return best.page && best.server ? best : null;
}

/** A Chunk Tasks sample that failed because its precondition was not met. */
function unprovenSample(sample, failure, evidence) {
  return { ...sample, ok: false, ms: null, failure, preview: evidence };
}

/**
 * supersession and tab-switch, on one server with Preview prewarm off so each
 * held Preview is uncached, each run on a chunk not opened before.
 * supersession: the page reloads while the Preview is in flight (the browser
 * aborts it); the server must report that same request closed unfinished after
 * the reload began, or the sample fails. Then Chunk Tasks on that chunk.
 * tab-switch: Chunk Tasks is clicked while the Preview is in flight; the
 * Preview keeps running (the client does not cancel it on a tab switch). The
 * sample counts only if the server shows that same request in flight before
 * the page's real click time and finishing after it (clocks calibrated, outside
 * their uncertainty). Each run needs a chunk not opened before; when none is
 * left the sample is missing rather than reusing a possibly cached chunk.
 */
async function scenarioContention(run, fixture, { supersession, tabSwitch }) {
  const out = { supersession: supersession ? { chunkTasks: [], predictionPrewarm: false } : null, tabSwitch: tabSwitch ? { chunkTasks: [], predictionPrewarm: false } : null };
  const name = `contention-${fixture}`;
  const timeout = run.opts.timeout;
  try {
    await withServer(run, { name, fixture, predictionPrewarm: false }, async (started, browser) => {
      run.fixtures[fixture] ??= started.shape;
      await join(browser, started.inviteUrl, timeout);
      const [warmup, ...others] = started.candidates;
      // Warm-up (not a sample): start the calculator so runs measure contention, not startup.
      await measureChunk(run, browser, run.server, `${name}:warmup`, warmup);
      const fresh = freshChunks(others);
      if (supersession) for (let i = 0; i < run.opts.runs; i++) {
        const target = fresh();
        if (!target) { out.supersession.chunkTasks.push(missingSample('no-unopened-chunk')); continue; }
        const held = await startHeldPreview(run, browser, run.server, target);
        if (held.outcome !== 'in-flight') { out.supersession.chunkTasks.push({ ...clickSample(null), failure: `preview-${held.outcome}`, preview: held }); continue; }
        // Cancel: reloading the page aborts the in-flight Preview request.
        const cancelAt = now();
        const load = await browser.step(`${name}:supersession-${i + 1}:reload`, () => measureLoad(browser.chrome, browser.net, browser.appUrl, { clearCache: false, timeout }), { navigation: true });
        await until(() => previewRequestOutcome(run.server.requests, { chunkId: target, since: held.since, cancelAt }).outcome !== 'in-flight', 15000, 20, 'Preview request end').catch(() => {});
        const evidence = previewRequestOutcome(run.server.requests, { chunkId: target, since: held.since, cancelAt });
        if (!load) { out.supersession.chunkTasks.push({ ...clickSample(null), failure: 'reload-failed', preview: evidence }); continue; }
        await setGroupView(browser.chrome, false, timeout);
        await openChunkBySearch(browser.chrome, target, timeout);
        const from = now();
        const tasks = await browser.step(`${name}:supersession-${i + 1}:chunkTasks`, () => measureChunkTab(browser.chrome, 'tasks', timeout, { chunkId: target }));
        const sample = { ...clickSample(tasks, { lifecycle: run.server.lifecycle, from, to: now() }), preview: evidence };
        out.supersession.chunkTasks.push(evidence.outcome === 'cancelled' ? sample : unprovenSample(sample, `preview-not-cancelled (${evidence.outcome})`, evidence));
        await browser.chrome.evaluate(`document.getElementById('chunk-close')?.click()`).catch(() => {});
      }
      if (tabSwitch) for (let i = 0; i < run.opts.runs; i++) {
        const target = fresh();
        if (!target) { out.tabSwitch.chunkTasks.push(missingSample('no-unopened-chunk')); continue; }
        const held = await startHeldPreview(run, browser, run.server, target);
        if (held.outcome !== 'in-flight') { out.tabSwitch.chunkTasks.push({ ...clickSample(null), failure: `preview-${held.outcome}`, preview: held }); continue; }
        // Clock calibration: the click time comes from the page, the request span from the server.
        const clocks = await calibrateClocks(browser.chrome, run.server);
        const from = now();
        const tasks = await browser.step(`${name}:tab-switch-${i + 1}:chunkTasks`, () => measureChunkTab(browser.chrome, 'tasks', timeout, { chunkId: target }));
        const to = now();
        const clickAt = clocks && Number.isFinite(tasks?.clickedAtEpoch) ? tasks.clickedAtEpoch - clocks.page.offset + clocks.server.offset : null;
        const uncertainty = clocks ? clocks.page.uncertainty + clocks.server.uncertainty + CLOCK_MARGIN_MS : null;
        // The Preview keeps running; record how it ended without cancelling it.
        await until(() => previewRequestOutcome(run.server.requests, { chunkId: target, since: held.since }).outcome !== 'in-flight', timeout, 50, 'Preview request end').catch(() => {});
        const span = previewSpansClick(run.server.requests, { chunkId: target, since: held.since, clickAt, uncertainty });
        const evidence = { ...span.evidence, clickAt: round1(clickAt), uncertaintyMs: round1(uncertainty) };
        const sample = { ...clickSample(tasks, { lifecycle: run.server.lifecycle, from, to }), preview: evidence };
        out.tabSwitch.chunkTasks.push(span.ok ? sample : unprovenSample(sample, `preview-not-running-at-click (${span.reason})`, evidence));
        await browser.chrome.evaluate(`document.getElementById('chunk-close')?.click()`).catch(() => {});
      }
    });
  } catch (error) {
    run.errors.push({ step: name, message: String(error?.message ?? error).slice(0, 300) });
    padTo(out.supersession?.chunkTasks, run.opts.runs, 'scenario-error'); padTo(out.tabSwitch?.chunkTasks, run.opts.runs, 'scenario-error');
  }
  return out;
}

/**
 * Per run: a break with confirmed retirement, then the reload that brings the
 * player back (break-reload: first task list, 304s, module waterfall), then the
 * first Chunk Tasks and Preview clicks on a chunk not opened before (idle-wake).
 */
async function scenarioIdle(run, fixture, { wake, breakReload }) {
  const out = { wake: wake ? { chunkTasks: [], preview: [] } : null, breakReload: breakReload ? { load: [], loads: [] } : null, breaks: [] };
  const name = `idle-${fixture}`;
  const fail = failure => {
    if (out.wake) { out.wake.chunkTasks.push({ ...clickSample(null), failure }); out.wake.preview.push({ ...clickSample(null), failure }); }
    if (out.breakReload) out.breakReload.load.push({ ...clickSample(null), failure });
  };
  try {
    await withServer(run, { name, fixture, idleMs: run.opts.idleMs, sessionMs: run.opts.idleMs }, async (started, browser) => {
      run.fixtures[fixture] ??= started.shape;
      await join(browser, started.inviteUrl, run.opts.timeout);
      const chunks = started.candidates.slice(-run.opts.runs);
      for (let i = 0; i < run.opts.runs; i++) {
        const pause = await takeBreak(run, browser, run.server);
        out.breaks.push(pause);
        if (!pause.confirmed) { fail('no-idle-retirement'); continue; }
        const from = now();
        const load = await browser.step(`${name}:break-reload-${i + 1}`, () => measureLoad(browser.chrome, browser.net, browser.appUrl, { clearCache: false, timeout: run.opts.timeout }), { navigation: true });
        const ms = load?.tasksShownMs ?? load?.duoTasksShownMs ?? null;
        const network = load?.network ?? {};
        if (out.breakReload) {
          out.breakReload.loads.push({ tasksShownMs: ms, stateAdoptedMs: load?.stateAdoptedMs ?? null, http304: network.http304 ?? null, jsWaterfallDepth: network.jsWaterfallDepth ?? null, fromDiskCache: network.fromDiskCache ?? null, transferKb: network.transferKb ?? null });
          // Task-result cache from the task list's own replies; asset caching is reported separately.
          out.breakReload.load.push({ ms: Number.isFinite(ms) ? ms : null, ackMs: load?.stateAdoptedMs ?? null, attempt: 1, ok: Number.isFinite(ms), ...(Number.isFinite(ms) ? {} : { failure: 'no-task-list' }),
            cacheState: load ? loadTaskCacheState(load.serverTiming) : 'unknown', assetCache: { http304: network.http304 ?? null, fromDiskCache: network.fromDiskCache ?? null },
            workerState: ipcWorkerState(run.server.lifecycle, from, now(), pause.at) });
        }
        if (!out.wake) continue;
        if (!load) { out.wake.chunkTasks.push({ ...clickSample(null), failure: 'reload-failed' }); out.wake.preview.push({ ...clickSample(null), failure: 'reload-failed' }); continue; }
        await setGroupView(browser.chrome, false, run.opts.timeout);
        // A chunk not opened before, so neither tab can come from browser memory.
        const sample = await measureChunk(run, browser, run.server, `${name}:wake-${i + 1}`, chunks[i], { since: pause.at });
        out.wake.chunkTasks.push(sample.chunkTasks); out.wake.preview.push(sample.preview);
      }
    });
  } catch (error) {
    run.errors.push({ step: name, message: String(error?.message ?? error).slice(0, 300) });
    // Each metric pads on its own: a run can fail after the reload sample but
    // before the wake clicks, so the break count says nothing about them.
    while (out.breaks.length < run.opts.runs) out.breaks.push({ confirmed: false, error: true });
    padTo(out.wake?.chunkTasks, run.opts.runs, 'scenario-error'); padTo(out.wake?.preview, run.opts.runs, 'scenario-error');
    padTo(out.breakReload?.load, run.opts.runs, 'scenario-error');
  }
  if (out.wake) out.wake.breaks = out.breaks;
  if (out.breakReload) out.breakReload.breaks = out.breaks;
  return out;
}

// ---------------------------------------------------------------- main

export async function runBench(opts) {
  const chromeExe = await findChrome(opts.chrome);
  const workspace = assertIsolatedWorkspace(await mkdtemp(path.join(os.tmpdir(), 'rs3-real-shape-browser-')), { prefix: 'rs3-real-shape-browser-' });
  const run = { opts, chromeExe, workspace, browsers: new Set(), server: null, current: null, fixtures: {}, liveTimings: {}, warmStore: {}, lifecycle: {}, previewRequests: {}, errors: [] };
  const capturedAt = new Date().toISOString();
  // What actually ran: commit, local changes and a hash of app/ and scripts/perf/.
  // The app alone, too: a baseline on an older commit can run this branch's
  // bench (scripts/perf dirty) while app/ stays exactly as committed.
  const source = sourceIdentity(), appSource = sourceIdentity({ paths: ['app'] });
  const results = {};
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    for (const browser of [...run.browsers]) await browser.close().catch(() => {});
    await run.server?.exit().catch(() => {});
    await rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }).catch(() => {});
  };
  const onSignal = () => { process.exitCode = 130; void cleanup().finally(() => process.exit(130)); };
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);
  const has = name => opts.scenarios.includes(name);
  try {
    run.server = await startServerProcess(workspace);
    for (const fixture of opts.fixtures) {
      const out = results[fixture] = {};
      const phase = async (label, fn) => {
        const started = performance.now();
        console.log(`[real-shape] ${fixture} ${label}…`);
        await fn();
        if (run.server.child.exitCode !== null) run.server = await startServerProcess(workspace);
        console.log(`[real-shape] ${fixture} ${label} done in ${((performance.now() - started) / 1000).toFixed(1)} s.`);
      };
      if (has('cold')) await phase('cold', async () => { out.cold = await scenarioCold(run, fixture); });
      if (has('warm')) await phase('warm', async () => { out.warm = (await scenarioWarm(run, fixture)).warm; });
      if (has('supersession') || has('tab-switch')) await phase('supersession/tab-switch', async () => {
        const result = await scenarioContention(run, fixture, { supersession: has('supersession'), tabSwitch: has('tab-switch') });
        if (result.supersession) out.supersession = result.supersession;
        if (result.tabSwitch) out['tab-switch'] = result.tabSwitch;
      });
      if (has('idle-wake') || has('break-reload')) await phase('idle-wake/break-reload', async () => {
        const result = await scenarioIdle(run, fixture, { wake: has('idle-wake'), breakReload: has('break-reload') });
        if (result.wake) out['idle-wake'] = result.wake;
        if (result.breakReload) out['break-reload'] = result.breakReload;
      });
    }
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    await cleanup();
  }
  for (const fixture of FIXTURES) if (!opts.fixtures.includes(fixture)) results[fixture] = Object.fromEntries(opts.scenarios.map(scenario => [scenario, { skipped: 'fixture not selected' }]));
  for (const byScenario of Object.values(results)) for (const scenario of SCENARIOS) if (!opts.scenarios.includes(scenario)) byScenario[scenario] = { skipped: 'scenario not selected' };
  const verdict = evaluateGoal(realShapeEvidence(results, { runs: Math.max(3, opts.runs) }), { minSamples: 3 });
  return {
    kind: RECEIPT_KIND, schemaVersion: 2, label: opts.label, capturedAt, disclaimer: DISCLAIMER, source, appSource,
    emulation: { latencyMs: opts.latencyMs, cpuThrottle: opts.cpuThrottle }, idleMs: opts.idleMs, predictionPrewarm: opts.predictionPrewarm, runs: opts.runs,
    environment: { node: process.version, platform: process.platform, cpuCount: os.cpus().length, chrome: path.basename(chromeExe) },
    fixtures: run.fixtures, verdict, results, liveTimings: run.liveTimings, warmStore: run.warmStore, retirementObserver: run.retirementObserver ?? null, lifecycle: run.lifecycle, previewRequests: run.previewRequests, errors: run.errors,
  };
}

async function main() {
  const opts = parseCli(process.argv.slice(2));
  if (opts.help) { console.log(USAGE); return; }
  const receipt = await runBench(opts);
  await mkdir(opts.outDir, { recursive: true });
  const base = path.join(opts.outDir, `${opts.label}-${receipt.capturedAt.replace(/[:.]/g, '-')}`);
  const markdown = formatMarkdown(receipt);
  await writeFile(`${base}.json`, JSON.stringify(receipt, null, 2) + '\n', { mode: 0o600 });
  await writeFile(`${base}.md`, markdown + '\n', { mode: 0o600 });
  console.log(`\nSaved ${DISCLAIMER} receipt: ${base}.json\n\n${markdown}`);
  if (receipt.errors.length) console.log(`\n${receipt.errors.length} error(s):\n${receipt.errors.map(error => `- ${error.step}: ${error.message}`).join('\n')}`);
  if (receipt.verdict.verdict !== 'meets-goal') process.exitCode = 1;
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch(error => {
    console.error('Real-shape browser bench failed:', error?.message ?? error);
    process.exitCode = 1;
  });
}
