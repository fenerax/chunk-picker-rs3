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
//   supersession  Preview clicked, then Chunk Tasks before Preview settles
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

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SERVER_ENTRY = path.join(ROOT, 'scripts/perf/real-shape-browser-server.mjs');
const DEFAULT_OUT = path.join(ROOT, '.local/perf/real-shape-runs');
export const DISCLAIMER = 'synthetic fixture, ~75 ms RTT, not live';
export const RECEIPT_KIND = 'real-shape-browser';
export const SCENARIOS = Object.freeze(['cold', 'warm', 'idle-wake', 'supersession', 'break-reload']);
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
  const pending = new Map(), lifecycle = [];
  const failAll = error => { for (const { reject } of pending.values()) reject(error); pending.clear(); };
  child.on('exit', code => failAll(new Error(`Real-shape server exited (${code}). ${stderr.slice(-600)}`)));
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Real-shape server startup timed out. ${stderr.slice(-600)}`)), timeoutMs);
    child.once('message', message => { clearTimeout(timer); resolve(message); });
    child.once('exit', code => { clearTimeout(timer); reject(new Error(`Real-shape server exited during startup (${code}). ${stderr.slice(-600)}`)); });
  });
  child.on('message', message => {
    if (message?.type === 'lifecycle') { lifecycle.push({ at: message.at, event: message.event, initiator: message.initiator ?? null, reason: message.reason ?? null }); return; }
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
    child, lifecycle,
    start: config => call('start', { config }),
    stop: () => call('stop'),
    warmStore: () => call('warm-store', {}, 10000).catch(() => ({ packs: null })),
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

/** Pure: running calculators implied by IPC start/exit events up to `at`. */
export function liveCalculators(events, at = Infinity) {
  let live = 0;
  for (const event of events) if (event.at <= at) { if (event.event === 'start') live++; else if (event.event === 'exit') live = Math.max(0, live - 1); }
  return live;
}

/**
 * Pure: calculator state for a step window from IPC lifecycle events. A start
 * inside the window is a cold start; a start after `since` (a confirmed
 * retirement) but before the window means the calculator was woken for this
 * visit; calculators already running mean ready; nothing started means unknown.
 */
export function ipcWorkerState(events, from, to, since = undefined) {
  if (events.some(event => event.event === 'start' && event.at >= from && event.at <= to)) return 'cold-start';
  if (Number.isFinite(since) && events.some(event => event.event === 'start' && event.at >= since && event.at < from) && liveCalculators(events, from) > 0) return 'woken';
  if (liveCalculators(events, from) > 0) return 'ready';
  // Every calculator had exited and none started: the step ran without one.
  if (events.some(event => event.event === 'exit' && event.at <= from)) return 'retired';
  return 'unknown';
}

/** Pure: the retirement causes seen in a window, by closed reason. */
export function retirementsBetween(events, from, to) {
  const out = {};
  for (const event of events) if (event.event === 'retirement' && event.at >= from && event.at <= to) out[event.reason ?? 'unknown'] = (out[event.reason ?? 'unknown'] ?? 0) + 1;
  return out;
}

/** Pure: one verdict sample from a measureChunkTab step result. */
export function clickSample(step, { lifecycle = [], from, to, since, attempt = 1 } = {}) {
  if (!step) return { ms: null, ackMs: null, attempt, ok: false, failure: 'step-error', cacheState: 'unknown', workerState: 'unknown' };
  const ok = step.outcome === 'settled' && Number.isFinite(step.clickToPaintMs);
  const sse = stepWorkerState(step.worker), ipc = ipcWorkerState(lifecycle, from, to, since);
  return { ms: ok ? step.clickToPaintMs : null, ackMs: step.ackMs ?? null, attempt, ok, ...(ok ? {} : { failure: step.failed ?? step.timeout ?? step.outcome ?? 'failed' }),
    cacheState: stepCacheState(step), workerState: ipc !== 'unknown' ? ipc : sse, sseWorkerState: sse, source: step.source ?? null,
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

const SCENARIO_ROWS = [
  ['chunkTasks', 'cold', 'Chunk Tasks click → rows settled'], ['preview', 'cold', 'Preview first click → settled'],
  ['chunkTasks', 'warm', 'Chunk Tasks click → rows settled'], ['preview', 'warm', 'Preview first click → settled'],
  ['chunkTasks', 'idle-wake', 'Chunk Tasks click → rows settled'], ['preview', 'idle-wake', 'Preview first click → settled'],
  ['chunkTasks', 'supersession', 'Chunk Tasks after Preview → rows settled'], ['load', 'break-reload', 'Load after a break → task list'],
];

/** Pure: verdict evidence from per-fixture scenario samples. */
export function realShapeEvidence(results) {
  const scenarios = [];
  for (const [fixture, byScenario] of Object.entries(results)) for (const [metric, scenario] of SCENARIO_ROWS) {
    const entry = byScenario[scenario];
    if (!entry) continue;
    const samples = entry[metric] ?? [];
    scenarios.push({ id: `${metric}:${scenario}:${fixture}`, fixture, required: true, ...(entry.skipped ? { skipped: entry.skipped } : !samples.length ? { skipped: 'no samples' } : {}), samples });
  }
  return { scope: 'synthetic-local', scenarios };
}

export function formatMarkdown(receipt) {
  const lines = [`## Real-shape browser bench (${DISCLAIMER})`, '',
    `Label \`${receipt.label}\`, ${receipt.capturedAt}. Chrome ${receipt.emulation.latencyMs} ms added latency, ${receipt.emulation.cpuThrottle}x CPU slowdown; calculator idle deadline ${receipt.idleMs} ms.`, '',
    `**Goal verdict (≤${receipt.verdict.goalMs} ms ${receipt.verdict.statistic}): ${receipt.verdict.verdict}.** ${receipt.verdict.note}`];
  if (receipt.verdict.reasons.length) lines.push('', ...receipt.verdict.reasons.map(reason => `- ${reason}`));
  lines.push('', '| Fixture | Scenario | Measure | n | fail | p50 ms | p90 ms | ack p50 ms |', '| --- | --- | --- | ---: | ---: | ---: | ---: | ---: |');
  for (const [fixture, byScenario] of Object.entries(receipt.results)) for (const [metric, scenario, label] of SCENARIO_ROWS) {
    const entry = byScenario[scenario];
    if (!entry) continue;
    if (entry.skipped) { lines.push(`| ${fixture} | ${scenario} | ${label} | 0 | — | skipped: ${entry.skipped} | — | — |`); continue; }
    const row = summarizeSamples(entry[metric] ?? []);
    lines.push(`| ${fixture} | ${scenario} | ${label} | ${row.n} | ${row.failures} | ${row.p50 ?? '—'} | ${row.p90 ?? '—'} | ${row.ackP50 ?? '—'} |`);
  }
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
 * process of this server has exited after an idle retirement (IPC-confirmed).
 */
async function takeBreak(run, browser, server) {
  const since = now(), deadline = since + run.opts.idleMs * 4 + 60000;
  await browser.chrome.send('Page.navigate', { url: 'about:blank' });
  while (now() < deadline) {
    const retired = retirementsBetween(server.lifecycle, since, now());
    if (liveCalculators(server.lifecycle) === 0 && Object.keys(retired).length) return { confirmed: true, at: since, waitedMs: round1(now() - since), retirements: retired };
    await sleep(250);
  }
  return { confirmed: false, at: since, waitedMs: round1(now() - since), live: liveCalculators(server.lifecycle), retirements: retirementsBetween(server.lifecycle, since, now()) };
}

// ---------------------------------------------------------------- scenarios

async function withServer(run, config, fn) {
  // Each server's calculator events stand alone.
  run.server.lifecycle.length = 0;
  const startedAt = now();
  const started = await run.server.start({ idleMs: 3600000, predictionPrewarm: run.opts.predictionPrewarm, ...config });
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

async function scenarioWarmAndSupersession(run, fixture, { warm, supersession }) {
  const out = { warm: warm ? { chunkTasks: [], preview: [], loads: [] } : null, supersession: supersession ? { chunkTasks: [] } : null };
  const name = `warm-${fixture}`;
  try {
    await withServer(run, { name, fixture }, async (started, browser) => {
      run.fixtures[fixture] ??= started.shape;
      await join(browser, started.inviteUrl, run.opts.timeout);
      const [chunk, ...others] = started.candidates;
      // Warm-up (not a sample): the first computation of this chunk on this server.
      await measureChunk(run, browser, run.server, `${name}:warmup`, chunk);
      if (warm) for (let i = 0; i < run.opts.runs; i++) {
        const load = await browser.step(`${name}:reload-${i + 1}`, () => measureLoad(browser.chrome, browser.net, browser.appUrl, { clearCache: false, timeout: run.opts.timeout }), { navigation: true });
        out.warm.loads.push({ tasksShownMs: load?.tasksShownMs ?? load?.duoTasksShownMs ?? null });
        await setGroupView(browser.chrome, false, run.opts.timeout);
        const sample = await measureChunk(run, browser, run.server, `${name}:${i + 1}`, chunk);
        out.warm.chunkTasks.push(sample.chunkTasks); out.warm.preview.push(sample.preview);
      }
      if (supersession) for (let i = 0; i < run.opts.runs; i++) {
        const target = others[i % others.length];
        await openChunkBySearch(browser.chrome, target, run.opts.timeout);
        // Preview starts, then the player switches to Chunk Tasks before it settles.
        await browser.chrome.evaluate(`document.querySelector('#chunk-info [data-tab="unlock"]')?.click()`);
        await sleep(40);
        const from = now();
        const tasks = await browser.step(`supersession-${fixture}:${i + 1}:chunkTasks`, () => measureChunkTab(browser.chrome, 'tasks', run.opts.timeout, { chunkId: target }));
        out.supersession.chunkTasks.push(clickSample(tasks, { lifecycle: run.server.lifecycle, from, to: now() }));
        await browser.chrome.evaluate(`document.getElementById('chunk-close')?.click()`).catch(() => {});
      }
    });
  } catch (error) {
    run.errors.push({ step: name, message: String(error?.message ?? error).slice(0, 300) });
    if (out.warm) while (out.warm.chunkTasks.length < run.opts.runs) { out.warm.chunkTasks.push(clickSample(null)); out.warm.preview.push(clickSample(null)); }
    if (out.supersession) while (out.supersession.chunkTasks.length < run.opts.runs) out.supersession.chunkTasks.push(clickSample(null));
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
          const cached = (network.http304 ?? 0) + (network.fromDiskCache ?? 0) > 0;
          out.breakReload.load.push({ ms: Number.isFinite(ms) ? ms : null, ackMs: load?.stateAdoptedMs ?? null, attempt: 1, ok: Number.isFinite(ms), ...(Number.isFinite(ms) ? {} : { failure: 'no-task-list' }),
            cacheState: !load ? 'unknown' : cached ? 'warm' : 'cold', workerState: ipcWorkerState(run.server.lifecycle, from, now(), pause.at) });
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
    while (out.breaks.length < run.opts.runs) { out.breaks.push({ confirmed: false, error: true }); fail('scenario-error'); }
  }
  if (out.wake) out.wake.breaks = out.breaks;
  if (out.breakReload) out.breakReload.breaks = out.breaks;
  return out;
}

// ---------------------------------------------------------------- main

export async function runBench(opts) {
  const chromeExe = await findChrome(opts.chrome);
  const workspace = assertIsolatedWorkspace(await mkdtemp(path.join(os.tmpdir(), 'rs3-real-shape-browser-')), { prefix: 'rs3-real-shape-browser-' });
  const run = { opts, chromeExe, workspace, browsers: new Set(), server: null, current: null, fixtures: {}, liveTimings: {}, warmStore: {}, lifecycle: {}, errors: [] };
  const capturedAt = new Date().toISOString();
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
      if (has('warm') || has('supersession')) await phase('warm/supersession', async () => {
        const result = await scenarioWarmAndSupersession(run, fixture, { warm: has('warm'), supersession: has('supersession') });
        if (result.warm) out.warm = result.warm;
        if (result.supersession) out.supersession = result.supersession;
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
  const verdict = evaluateGoal(realShapeEvidence(results), { minSamples: 3 });
  return {
    kind: RECEIPT_KIND, schemaVersion: 1, label: opts.label, capturedAt, disclaimer: DISCLAIMER,
    emulation: { latencyMs: opts.latencyMs, cpuThrottle: opts.cpuThrottle }, idleMs: opts.idleMs, predictionPrewarm: opts.predictionPrewarm, runs: opts.runs,
    environment: { node: process.version, platform: process.platform, cpuCount: os.cpus().length, chrome: path.basename(chromeExe) },
    fixtures: run.fixtures, verdict, results, liveTimings: run.liveTimings, warmStore: run.warmStore, lifecycle: run.lifecycle, errors: run.errors,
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
