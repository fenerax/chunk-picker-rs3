import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openLiveTimings, formatServerTiming, clientActions, serverActions, noteTiming, noteTimingAccess } from '../app/live-timings.mjs';
import { createTaskScheduler } from '../app/tasks/scheduler.mjs';
import { manualClock } from './helpers/process-lifecycle.mjs';
import { createServer } from '../app/server.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { surfaceCoordinates, SURFACE_GRID } from '../app/data/surface-grid.mjs';
import { emptyMetadataDataset } from './helpers/server-dataset.mjs';
import { parseServerTiming, classifyApiRequest, summarizeResources, createScreenPerfHud, perfSilentRequested } from '../app/web/perf-hud.mjs';
import { parseServerTimingHeader, summarizeFrameTimes, assertWriteSafety, parseCli, scopedHeadersFromUrl, extractCommandReceiptRevision, selectSurfaceSearchRowIndex, attachNetworkTracker, compareSummaries, formatComparisonMarkdown,
  SAFE_POSTS, isSafeReadOnlyRequest, canonicalApiRoute, spread, aggregateRuns, buildReceipt, normalizeReceipt, detectStalls, STEP_BUDGETS, summarizeWorkerTransitions, attachWorkerObserver,
  workDelta, metricDeltas, moduleWaterfallDepth, median, SCHEMA_VERSION, rollSettledEvent, rollTwoSkipReason, liveTimingsDelta, summarizeUx, advisorySurfaces } from '../scripts/perf/live-site-bench.mjs';

const first = surfaceCoordinates('12344') ? 12341 : SURFACE_GRID.startId - 3;
const ids = [String(first), String(first + 1)];
const definitions = {
  chunks: { [ids[0]]: {}, [ids[1]]: {} },
  walkableChunks: [ids[0], ids[1]],
  walkableChunksF2P: [ids[0], ids[1]],
  challenges: { Extra: { 'Synthetic task': { Chunks: [ids[0]] } } },
};

test('formatServerTiming and parseServerTiming round-trip cleanly with zero PII', () => {
  const computed = formatServerTiming(842.34, {
    source: 'computed',
    coldSolverHit: true,
    stages: { engineMs: 698.12, collectionMs: 42.0, saveMs: 12.5, secretField: 999 },
  });
  assert.match(computed, /^total;dur=842\.3;desc="wasm"/);
  assert.match(computed, /engine;dur=698\.1/);
  assert.match(computed, /collection;dur=42\.0/);
  assert.match(computed, /save;dur=12\.5/);
  assert.ok(!computed.includes('secretField'));

  const parsedWeb = parseServerTiming(computed);
  assert.equal(parsedWeb.totalMs, 842.3);
  assert.equal(parsedWeb.desc, 'wasm');
  assert.equal(parsedWeb.stages.engine, 698.1);
  assert.equal(parsedWeb.stages.save, 12.5);

  const parsedCli = parseServerTimingHeader(computed);
  assert.deepEqual(parsedCli, parsedWeb);

  const cached = formatServerTiming(1.2, { source: 'cache', stages: { engineMs: 500 } });
  assert.equal(cached, 'total;dur=1.2;desc="cache"');
});

test('recordClientBatch enforces strict closed schema and rejects unknown keys, server actions, and PII', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'client-timings-unit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const timings = await openLiveTimings(dir, { now: () => 1800000000000 });
  const poison = 'PRIVATE-PLAYER-NAME-SECRET';
  assert.throws(() => timings.recordClientBatch({ samples: [], extra: poison }), /samples array/);
  const result = timings.recordClientBatch({
    samples: [
      { action: 'client-load-tasks', durationMs: 1120.4, cached: false, stages: { moduleCount: 220, transferKb: 412.5 } },
      { action: 'client-lcp', durationMs: 650, cached: true },
      { action: 'client-load-tasks', durationMs: 500, extra: poison }, // extra key rejected!
      { action: 'client-load-tasks', durationMs: 500, stages: { [poison]: 99 } }, // unknown stage rejected!
      { action: 'tasks-full', durationMs: 5 }, // server action rejected!
      { action: poison, durationMs: 10 },
      { action: 'client-lcp', durationMs: -5 },
      { action: 'client-lcp', durationMs: 9999999 },
    ],
  });
  assert.equal(result.accepted, 2);
  assert.equal(result.rejected, 6);
  await timings.flush();
  const raw = await readFile(path.join(dir, 'live-timings.json'), 'utf8');
  assert.ok(!raw.includes(poison));
  const summary = timings.summary();
  const loadRow = summary.windows['24h'].find(r => r.action === 'client-load-tasks');
  assert.equal(loadRow.count, 1);
  assert.equal(loadRow.stages.moduleCount.totalMs, 220);
  const lcpRow = summary.windows['24h'].find(r => r.action === 'client-lcp');
  assert.equal(lcpRow.count, 1);
  assert.equal(lcpRow.cached, 1);
  assert.equal(summary.windows['24h'].find(r => r.action === 'tasks-full').count, 0);
  await timings.close();
  assert.ok(clientActions.length > 0 && serverActions.length > 0);
});

test('HTTP server emits Server-Timing with real saveMs on /api/command and enforces auth/origin/schema on POST /api/client-timings', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'live-timings-rum-http-'));
  let app;
  t.after(async () => { await app?.close(); await rm(dataDir, { recursive: true, force: true }); });
  const initialState = createGroupState([{ id: 'p1', name: 'Player One', unlocked: [ids[0]] }]);
  app = await createServer({
    dataDir,
    liveTimingOptions: { now: () => 1800000000000 },
    dataset: await emptyMetadataDataset(),
    definitions,
    taskMap: {},
    initialState,
    port: 0,
    predictionPrewarm: false,
  });
  await app.listen();
  const origin = `http://127.0.0.1:${app.address().port}`;
  const admin = { Authorization: `Bearer ${app.store.getAccessToken()}` };

  // 1. Timed API endpoints emit a clean Server-Timing header; /api/command records real saveMs.
  const stateResp = await fetch(`${origin}/api/state`, { headers: admin });
  assert.equal(stateResp.status, 200);
  const parsedState = parseServerTiming(stateResp.headers.get('server-timing'));
  assert.ok(parsedState && parsedState.totalMs >= 0);

  const cmdResp = await fetch(`${origin}/api/command`, {
    method: 'POST',
    headers: { ...admin, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ expectedRevision: 0, command: { type: 'set-note', memberId: 'p1', chunkId: ids[0], note: 'Synthetic' } }),
  });
  assert.equal(cmdResp.status, 200);
  const parsedCmd = parseServerTiming(cmdResp.headers.get('server-timing'));
  assert.ok(parsedCmd && parsedCmd.totalMs >= 0 && typeof parsedCmd.stages.save === 'number');

  // 2. POST /api/client-timings requires auth & same-origin, enforces closed schema, denies read-only viewers, rejects GET & plugin keys.
  assert.equal((await fetch(`${origin}/api/client-timings`, { method: 'POST', headers: { Origin: origin, 'Content-Type': 'application/json' }, body: '{"samples":[]}' })).status, 401);
  assert.equal((await fetch(`${origin}/api/client-timings`, { method: 'GET', headers: admin })).status, 405);
  assert.equal((await fetch(`${origin}/api/client-timings`, { method: 'POST', headers: { ...admin, Origin: 'https://evil.example', 'Content-Type': 'application/json' }, body: '{"samples":[]}' })).status, 403);
  assert.equal((await fetch(`${origin}/api/client-timings`, { method: 'POST', headers: { ...admin, Origin: origin, 'Content-Type': 'application/json' }, body: '{"samples":[],"unexpected":1}' })).status, 400);

  const okPost = await fetch(`${origin}/api/client-timings`, {
    method: 'POST',
    headers: { ...admin, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ samples: [{ action: 'client-load-tasks', durationMs: 420, stages: { moduleCount: 220, transferKb: 380 } }] }),
  });
  assert.equal(okPost.status, 200);
  assert.deepEqual(await okPost.json(), { accepted: 1, rejected: 0 });

  // Viewer invite can submit anonymous browser timings too.
  const inviteResp = await fetch(`${origin}/api/invites`, {
    method: 'POST',
    headers: { ...admin, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Viewer', viewer: true }),
  });
  const invite = await inviteResp.json();
  const joined = await fetch(invite.link, { redirect: 'manual' });
  const viewerCookie = joined.headers.get('set-cookie').split(';')[0];
  const viewerPost = await fetch(`${origin}/api/client-timings`, {
    method: 'POST',
    headers: { cookie: viewerCookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ samples: [{ action: 'client-lcp', durationMs: 610 }] }),
  });
  assert.equal(viewerPost.status, 403);

  // Regular writable editor invite CAN submit client timings.
  const editorResp = await fetch(`${origin}/api/invites`, {
    method: 'POST',
    headers: { ...admin, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ label: 'Editor', memberId: 'p1' }),
  });
  const editorInvite = await editorResp.json();
  const joinedEditor = await fetch(editorInvite.link, { redirect: 'manual' });
  const editorCookie = joinedEditor.headers.get('set-cookie').split(';')[0];
  const editorPost = await fetch(`${origin}/api/client-timings`, {
    method: 'POST',
    headers: { cookie: editorCookie, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ samples: [{ action: 'client-lcp', durationMs: 610 }] }),
  });
  assert.equal(editorPost.status, 200);
  assert.deepEqual(await editorPost.json(), { accepted: 1, rejected: 0 });

  // Plugin key cannot submit client timings.
  const keyResp = await fetch(`${origin}/api/game-plugin/keys`, {
    method: 'POST',
    headers: { ...admin, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ memberId: 'p1', label: 'Key' }),
  });
  const { key } = await keyResp.json();
  assert.equal((await fetch(`${origin}/api/client-timings`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ samples: [{ action: 'client-lcp', durationMs: 500 }] }),
  })).status, 401);

  const summary = await (await fetch(`${origin}/api/admin/live-timings`, { headers: admin })).json();
  assert.equal(summary.windows['24h'].find(r => r.action === 'client-load-tasks').count, 1);
  assert.equal(summary.windows['24h'].find(r => r.action === 'client-lcp').count, 1);
  assert.ok(summary.windows['24h'].find(r => r.action === 'command').stages.saveMs.count >= 1);
});

test('perf-hud helpers classify API routes and command types accurately and stay disabled in guest mode', t => {
  assert.deepEqual(classifyApiRequest('/api/pickers/abc/predict?memberId=secret&chunkId=123'), { label: 'Preview' });
  assert.deepEqual(classifyApiRequest('/api/chunk-planning?memberId=secret&chunkId=123'), { label: 'Chunk tasks' });
  assert.deepEqual(classifyApiRequest('/api/command', 'POST', JSON.stringify({ command: { type: 'roll' } })), { label: 'Roll' });
  assert.deepEqual(classifyApiRequest('/api/command', 'POST', JSON.stringify({ command: { type: 'set-task-status', challengeCompleted: true } })), { label: 'Tick' });
  assert.deepEqual(classifyApiRequest('/api/command', 'POST', JSON.stringify({ command: { type: 'set-task-status', note: 'hello' } })), { label: 'Task note' });
  assert.deepEqual(classifyApiRequest('/api/command', 'POST', JSON.stringify({ command: { type: 'set-task-status', backlogged: true } })), { label: 'Backlog' });
  assert.deepEqual(classifyApiRequest('/api/command', 'POST', JSON.stringify({ command: { type: 'undo' } })), { label: 'Undo' });
  assert.equal(classifyApiRequest('/api/client-timings', 'POST'), null);
  assert.equal(classifyApiRequest('/assets/map/tile.webp'), null);

  const prevLocation = globalThis.location;
  globalThis.location = { pathname: '/guest/', search: '?perf=1' };
  t.after(() => { if (prevLocation === undefined) delete globalThis.location; else globalThis.location = prevLocation; });
  const stubContext = {};
  const hud = createScreenPerfHud(stubContext);
  assert.equal(hud.isOpen(), false);
  hud.setOpen(true);
  assert.equal(hud.isOpen(), false);

  const warm = summarizeResources([
    { name: 'https://example.com/main.mjs', initiatorType: 'script', transferSize: 0, decodedBodySize: 1000 },
    { name: 'https://example.com/map.mjs', initiatorType: 'script', transferSize: 0, decodedBodySize: 2000 },
    { name: 'https://example.com/app.css', initiatorType: 'link', transferSize: 10240, decodedBodySize: 30000 },
  ]);
  assert.equal(warm.moduleCount, 2);
  assert.equal(warm.transferKb, 10);
  assert.equal(warm.warmReload, true);
});

test('live-site-bench CLI and write safety fences require explicit CLI flags and matching picker/character', () => {
  assert.throws(() => parseCli(['--mode', 'full']), /--allow-writes/);
  assert.throws(() => parseCli(['--mode', 'full', '--allow-writes']), /--expect-picker/);
  assert.doesNotThrow(() => parseCli(['--mode', 'full', '--allow-writes', '--expect-picker', 'bench-1']));
  assert.deepEqual(scopedHeadersFromUrl('https://example.invalid/pickers/p_0123456789abcdef0123456789abcdef/?character=c_1'), {
    'X-Character-Id': 'c_1',
    'X-Picker-Id': 'p_0123456789abcdef0123456789abcdef',
  });
  assert.deepEqual(scopedHeadersFromUrl('https://example.invalid/', { multiPicker: true, pickerRoute: 'legacy', pickerId: 'p_0123456789abcdef0123456789abcdef', characterId: 'c_2' }), {
    'X-Picker-Id': 'legacy',
    'X-Character-Id': 'c_2',
  });
  assert.deepEqual(scopedHeadersFromUrl('https://example.invalid/'), {});

  assert.equal(extractCommandReceiptRevision({ state: { revision: 12 }, receipt: { revision: 11 } }), 11);
  assert.equal(extractCommandReceiptRevision({ state: { revision: 12 } }), 12);
  assert.equal(selectSurfaceSearchRowIndex([
    { title: 'Lumbridge', subtitle: 'Surface chunk · In roll pool' },
    { title: '12850-1 · Lumbridge Cellar', subtitle: 'Interior or connected area · 12850-1' },
  ], '12850'), 0);
  assert.equal(selectSurfaceSearchRowIndex([
    { title: '12850-1 · Lumbridge Cellar', subtitle: 'Interior or connected area · 12850-1' },
    { title: '12850 · Lumbridge', subtitle: 'Surface chunk · In roll pool' },
  ], '12850'), 1);

  assert.doesNotThrow(() => assertWriteSafety({ mode: 'readonly', allowWrites: false, expectPicker: null, actualPickerId: 'real-group' }));
  assert.throws(() => assertWriteSafety({ mode: 'full', allowWrites: true, expectPicker: 'bench-1', actualPickerId: 'real-group' }), /does not match/);
  assert.throws(() => assertWriteSafety({ mode: 'full', allowWrites: true, expectPicker: 'bench-1', actualPickerId: 'bench-1', expectCharacter: 'c1', actualCharacterId: 'c2' }), /--expect-character/);
  assert.doesNotThrow(() => assertWriteSafety({ mode: 'full', allowWrites: true, expectPicker: 'bench-1', actualPickerId: 'bench-1', expectCharacter: 'c1', actualCharacterId: 'c1' }));

  const frames = summarizeFrameTimes([16, 16.5, 17, 25, 42]);
  assert.equal(frames.frames, 5);
  assert.equal(frames.droppedOver16ms, 2);
  assert.equal(frames.droppedOver33ms, 1);

  const md = formatComparisonMarkdown(
    { label: 'rel64', cold: { tasksShownMs: 1200 }, mapSweep: { p95Ms: 28, layoutDelta: 90 } },
    { label: 'rel65', cold: { tasksShownMs: 800 }, mapSweep: { p95Ms: 16.7, layoutDelta: 2 } },
  );
  assert.match(md, /\| Metric \| rel64 \| rel65 \| Delta \|/);
  assert.match(md, /Cold: Tasks shown \(ms\) \| 1200 \| 800 \| -400 \(-33\.3%\)/);
  assert.equal(compareSummaries({ cold: { ttfbMs: 100 } }, { cold: { ttfbMs: 80 } })[0].delta, -20);

  // Wire 304 from Network.responseReceivedExtraInfo must win over cached 200 in either event order.
  const fakeChrome = { listeners: new Set(), send: async () => {} };
  const tracker = attachNetworkTracker(fakeChrome, { blockWrites: false });
  const emit = msg => { for (const fn of fakeChrome.listeners) fn(msg); };
  emit({ method: 'Network.requestWillBeSent', params: { requestId: 'r1', request: { url: 'https://example.invalid/main.mjs' } } });
  emit({ method: 'Network.responseReceived', params: { requestId: 'r1', response: { url: 'https://example.invalid/main.mjs', status: 200, headers: {} } } });
  emit({ method: 'Network.responseReceivedExtraInfo', params: { requestId: 'r1', statusCode: 304 } });
  emit({ method: 'Network.responseReceivedExtraInfo', params: { requestId: 'r2', statusCode: 304 } });
  emit({ method: 'Network.requestWillBeSent', params: { requestId: 'r2', request: { url: 'https://example.invalid/map.mjs' } } });
  emit({ method: 'Network.responseReceived', params: { requestId: 'r2', response: { url: 'https://example.invalid/map.mjs', status: 200, headers: {} } } });
  emit({ method: 'Network.requestWillBeSent', params: { requestId: 'r3', request: { url: 'https://example.invalid/api/state' } } });
  emit({ method: 'Network.responseReceived', params: { requestId: 'r3', response: { url: 'https://example.invalid/api/state', status: 200, headers: {} } } });
  const snap = tracker.snapshot();
  assert.equal(snap.http304, 2);
  assert.equal(snap.http200, 1);
  assert.equal(snap.jsModules, 2);
  tracker.detach();
});

// One request through the live-timings wrapper with a fake response; returns its Server-Timing header.
async function timedRequest(timings, url, operation) {
  const response = Object.assign(new EventEmitter(), {
    headers: {}, headersSent: false, statusCode: 200, writableFinished: true,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    getHeader(name) { return this.headers[name.toLowerCase()]; },
    writeHead() { this.headersSent = true; return this; },
  });
  await timings.request({ url, method: 'GET' }, response, async () => { await operation?.(); response.writeHead(200); response.emit('finish'); });
  return response.headers['server-timing'] ?? null;
}

test('queue and wake Server-Timing stages are emitted only for aggregate (admin) access', async t => {
  const stages = { engineMs: 40, queueMs: 812.34, wakeMs: 640 };
  const admin = formatServerTiming(900, { source: 'computed', stages, aggregate: true });
  assert.match(admin, /queue;dur=812\.3/);
  assert.match(admin, /wake;dur=640\.0;desc="cold"/);
  assert.equal(parseServerTimingHeader(admin).stages.queue, 812.3);
  const redacted = formatServerTiming(900, { source: 'computed', stages });
  assert.doesNotMatch(redacted, /queue|wake/);
  assert.match(redacted, /engine;dur=40\.0/);
  assert.equal(formatServerTiming(1, { source: 'cache', stages, aggregate: true }), 'total;dur=1.0;desc="cache"');

  const dir = await mkdtemp(path.join(tmpdir(), 'live-timings-queue-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const timings = await openLiveTimings(dir, { now: () => 1800000000000 });
  t.after(() => timings.close());
  const work = aggregate => () => {
    noteTiming({ source: 'computed', queueMs: 120, wakeMs: 75, timingMs: { engineMs: 30 } });
    noteTiming({ source: 'computed', queueMs: 90 }); // the longest wait wins, not the sum
    noteTiming({ source: 'cache', queueMs: 9999 }); // cache replies never waited
    noteTimingAccess(aggregate);
  };
  const adminHeader = await timedRequest(timings, '/api/tasks?view=play-v1', work(true));
  assert.equal(parseServerTimingHeader(adminHeader).stages.queue, 120);
  assert.equal(parseServerTimingHeader(adminHeader).stages.wake, 75);
  const editorHeader = await timedRequest(timings, '/api/pickers/p_0123456789abcdef0123456789abcdef/tasks?view=play-v1', work(false));
  assert.ok(editorHeader, 'non-admin requests still get Server-Timing');
  assert.doesNotMatch(editorHeader, /queue|wake/);
  const unmarked = await timedRequest(timings, '/api/tasks?view=play-v1', () => noteTiming({ source: 'computed', queueMs: 50 }));
  assert.doesNotMatch(unmarked, /queue/, 'access defaults to redacted');
  // Administrators still see the aggregate queue and wake stages in /admin/live-timings.
  const row = timings.summary().windows['24h'].find(entry => entry.action === 'tasks-play');
  assert.equal(row.count, 3);
  assert.ok(row.stages.queueMs.count >= 2 && row.stages.wakeMs.count >= 1);
});

test('advisory routes carry Server-Timing under their own live-timings actions', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'live-timings-advisory-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const timings = await openLiveTimings(dir, { now: () => 1800000000000 });
  t.after(() => timings.close());
  const routes = { '/api/area-check': 'area-check', '/api/death-estimates': 'death-estimates', '/api/training-plan': 'training-plan', '/api/history': 'history', '/api/backlog-search': 'backlog-search' };
  for (const [route, action] of Object.entries(routes)) {
    assert.ok(serverActions.includes(action), action);
    assert.match(await timedRequest(timings, `${route}?memberId=m1`), /^total;dur=/);
    assert.match(await timedRequest(timings, route.replace('/api/', '/api/pickers/p_0123456789abcdef0123456789abcdef/')), /^total;dur=/);
    assert.equal(timings.summary().windows['24h'].find(entry => entry.action === action).count, 2);
  }
  assert.equal(await timedRequest(timings, '/api/feedback'), null, 'untimed routes stay untimed');
});

for (const maxCalculators of [undefined, 1]) test(`the scheduler reports queue and calculator wake time (${maxCalculators ? `pooled maxCalculators=${maxCalculators}` : 'non-pooled'})`, async t => {
  const clock = manualClock(), workers = [];
  let holdReady = false;
  const scheduler = await createTaskScheduler({ eligibilityProofSeeding: false, deadlineClock: clock, idleClock: clock, idleMs: 1000, maxRestarts: 3,
    ...(maxCalculators ? { maxCalculators } : {}),
    workerFactory() {
      const worker = new EventEmitter();
      worker.messages = [];
      worker.postMessage = message => worker.messages.push(message);
      worker.terminate = async () => { worker.terminated = true; worker.emit('exit', 0); };
      worker.ready = () => worker.emit('message', { type: 'ready', catalogue: [], supports: ['evaluate', 'predict', 'roll-pool', 'death-estimates'] });
      workers.push(worker);
      if (!holdReady) queueMicrotask(worker.ready);
      return worker;
    } });
  t.after(() => scheduler.close(50));
  const settle = async predicate => { for (let i = 0; i < 400 && !predicate(); i++) await new Promise(resolve => setImmediate(resolve)); assert.ok(predicate()); };
  const evaluations = () => workers.flatMap(worker => worker.messages.filter(message => message.type === 'evaluate').map(message => ({ worker, message })));
  const state = createGroupState([{ id: 'actor1', name: 'Synth 1', unlocked: [ids[0]] }]);

  const warm = scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'warm');
  await settle(() => evaluations().length === 1);
  evaluations()[0].worker.emit('message', { id: evaluations()[0].message.id, result: { tasks: [] }, evaluationMs: 1 });
  const warmValue = await warm;
  assert.ok(!Object.keys(warmValue).includes('queueMs'), 'metadata stays out of serialized payloads');
  assert.equal(warmValue.wakeMs ?? 0, 0);

  // The idle calculator sleeps; the next request pays the wake before it starts.
  holdReady = true;
  await clock.advance(1000);
  await settle(() => workers[0].terminated === true);
  const next = { ...structuredClone(state), revision: state.revision + 1 };
  const woken = scheduler.evaluate(next, 'actor1', 'evaluate', undefined, 'woken');
  await settle(() => workers.length === 2);
  await clock.advance(250);
  workers[1].ready();
  await settle(() => evaluations().length === 2);
  evaluations()[1].worker.emit('message', { id: evaluations()[1].message.id, result: { tasks: [] }, evaluationMs: 1 });
  const value = await woken;
  assert.equal(value.queueMs, 250);
  assert.equal(value.wakeMs, 250);
  assert.ok(!Object.keys(value).includes('wakeMs'));
});

test('coalesced and queued followers report their wait as admin-only queue/coalesce Server-Timing', async t => {
  const clock = manualClock(), workers = [];
  const scheduler = await createTaskScheduler({ eligibilityProofSeeding: false, deadlineClock: clock, idleClock: clock, idleMs: 60000, maxRestarts: 3,
    workerFactory() {
      const worker = new EventEmitter();
      worker.messages = [];
      worker.postMessage = message => worker.messages.push(message);
      worker.terminate = async () => { worker.terminated = true; worker.emit('exit', 0); };
      workers.push(worker);
      queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [], supports: ['evaluate', 'predict', 'roll-pool', 'death-estimates'] }));
      return worker;
    } });
  t.after(() => scheduler.close(50));
  const settle = async predicate => { for (let i = 0; i < 400 && !predicate(); i++) await new Promise(resolve => setImmediate(resolve)); assert.ok(predicate()); };
  const evaluations = () => workers.flatMap(worker => worker.messages.filter(message => message.type === 'evaluate').map(message => ({ worker, message })));
  const reply = index => evaluations()[index].worker.emit('message', { id: evaluations()[index].message.id, result: { tasks: [] }, evaluationMs: 1, timingMs: { engineMs: 5 } });
  const state = createGroupState([{ id: 'actor1', name: 'Synth 1', unlocked: [ids[0]] }]);

  // A follower joins a calculation that is already running (prewarm-like work).
  const owner = scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'shared');
  await settle(() => evaluations().length === 1);
  await clock.advance(300);
  const follower = scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'shared');
  await clock.advance(700);
  reply(0);
  const [ownerValue, followerValue] = await Promise.all([owner, follower]);
  assert.equal(ownerValue.coalesceMs, undefined, 'the owner ran its own calculation');
  assert.equal(followerValue.coalesced, true);
  assert.equal(followerValue.queueMs, 0);
  assert.equal(followerValue.coalesceMs, 700, 'the in-flight wait is reported, not hidden behind engine stages');
  assert.ok(!Object.keys(followerValue).includes('coalesceMs'), 'metadata stays out of serialized payloads');

  // A follower that joins queued work behind another calculation reports the queue.
  const next = { ...structuredClone(state), revision: state.revision };
  const blocker = scheduler.evaluate(next, 'actor1', 'evaluate', undefined, 'blocker');
  await settle(() => evaluations().length === 2);
  const queued = scheduler.evaluate(next, 'actor1', 'evaluate', 'c2', 'queued', undefined, undefined, [], 'full');
  await clock.advance(100);
  const queuedFollower = scheduler.evaluate(next, 'actor1', 'evaluate', 'c2', 'queued', undefined, undefined, [], 'full');
  await clock.advance(400);
  reply(1);
  await blocker;
  await settle(() => evaluations().length === 3);
  await clock.advance(50);
  reply(2);
  const [queuedValue, queuedFollowerValue] = await Promise.all([queued, queuedFollower]);
  assert.equal(queuedValue.queueMs, 500);
  assert.equal(queuedFollowerValue.queueMs, 400);
  assert.equal(queuedFollowerValue.coalesceMs, undefined, 'a follower that joined before dispatch is accounted as queue');

  // Request-level Server-Timing: admin sees queue and coalesce; others see neither.
  const dir = await mkdtemp(path.join(tmpdir(), 'live-timings-coalesce-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const timings = await openLiveTimings(dir, { now: () => 1800000000000 });
  t.after(() => timings.close());
  const work = aggregate => () => {
    noteTimingAccess(aggregate);
    noteTiming({ source: 'computed', coalesced: true, timingMs: { engineMs: 3010, predictionMs: 2346, presentationMs: 211 }, queueMs: 4100, coalesceMs: 3500 });
  };
  const adminHeader = await timedRequest(timings, '/api/predict?memberId=m1&chunkId=1', work(true));
  const parsed = parseServerTimingHeader(adminHeader);
  assert.equal(parsed.desc, 'coalesced');
  assert.equal(parsed.stages.queue, 4100);
  assert.equal(parsed.stages.coalesce, 3500);
  assert.match(adminHeader, /coalesce;dur=3500\.0;desc="in-flight"/);
  const editorHeader = await timedRequest(timings, '/api/predict?memberId=m1&chunkId=1', work(false));
  assert.doesNotMatch(editorHeader, /queue|coalesce;/);
  assert.match(editorHeader, /engine;dur=3010\.0/);
  const row = timings.summary().windows['24h'].find(entry => entry.action === 'preview-first');
  assert.ok(row.stages.coalesceMs.count >= 2, 'live timings keep the coalesce stage');
});

test('perf=silent keeps marks recording without HUD painting or uploads', t => {
  const prevLocation = globalThis.location, prevSilent = globalThis.__rs3PerfSilent;
  t.after(() => {
    if (prevLocation === undefined) delete globalThis.location; else globalThis.location = prevLocation;
    if (prevSilent === undefined) delete globalThis.__rs3PerfSilent; else globalThis.__rs3PerfSilent = prevSilent;
  });
  delete globalThis.__rs3PerfSilent;
  globalThis.location = { pathname: '/', search: '?perf=silent' };
  assert.equal(perfSilentRequested(), true);
  globalThis.location = { pathname: '/', search: '?perf=1' };
  assert.equal(perfSilentRequested(), false, 'the human HUD flag is unchanged');
  globalThis.__rs3PerfSilent = true;
  assert.equal(perfSilentRequested(), true, 'the benchmark runtime flag also silences the HUD');
});

test('read-only bench guard allows only the closed SAFE_POSTS list, pinned to picker-context advisory POST routes', async () => {
  const source = await readFile(new URL('../app/picker-context.mjs', import.meta.url), 'utf8');
  const advisory = /const expensiveWrite = request\.method === 'POST'\s*&& \[([^\]]+)\]/.exec(source);
  assert.ok(advisory, 'picker-context still lists its rate-limited advisory POST routes');
  const advisoryRoutes = [...advisory[1].matchAll(/'([^']+)'/g)].map(match => match[1]);
  assert.deepEqual([...SAFE_POSTS].sort(), ['/api/pool-ranking-intent', '/api/prediction-intent', '/api/sandbox/evaluate']);
  for (const route of SAFE_POSTS) {
    assert.ok(advisoryRoutes.includes(route), `${route} is an advisory POST in picker-context`);
    assert.match(source, new RegExp(`if \\(route === '${route.replace(/[/.]/g, '\\$&')}'\\)`), `${route} has its own non-command handler`);
  }
  const picker = 'p_0123456789abcdef0123456789abcdef';
  for (const route of SAFE_POSTS) {
    assert.equal(isSafeReadOnlyRequest('POST', `https://example.invalid${route}`), true);
    assert.equal(isSafeReadOnlyRequest('POST', `https://example.invalid/pickers/${picker}${route}?x=1`), true);
    assert.equal(isSafeReadOnlyRequest('POST', `https://example.invalid${route.replace('/api/', `/api/pickers/${picker}/`)}`), true);
    assert.equal(isSafeReadOnlyRequest('PUT', `https://example.invalid${route}`), false);
  }
  for (const route of ['/api/command', '/api/restore', '/api/import', '/api/member-restore', '/api/client-timings', '/api/worker-restart', '/api/invites', '/api/feedback', '/api/profile/preview', '/api/prediction-intent/extra', '/api/sandbox']) {
    assert.equal(isSafeReadOnlyRequest('POST', `https://example.invalid${route}`), false, route);
    assert.equal(isSafeReadOnlyRequest('POST', `https://example.invalid/pickers/${picker}${route}`), false, route);
    assert.equal(isSafeReadOnlyRequest('DELETE', `https://example.invalid${route}`), false, route);
  }
  assert.equal(isSafeReadOnlyRequest('GET', 'https://example.invalid/api/command'), true);
  assert.equal(canonicalApiRoute(`https://example.invalid/api/pickers/${picker}/session`), '/api/session');

  // The CDP guard aborts blocked writes and continues SAFE_POSTS.
  const sent = [];
  const fakeChrome = { listeners: new Set(), send: async (method, params) => { sent.push([method, params.requestId]); } };
  const tracker = attachNetworkTracker(fakeChrome, { blockWrites: true });
  const emit = msg => { for (const fn of fakeChrome.listeners) fn(msg); };
  emit({ method: 'Fetch.requestPaused', params: { requestId: 'a', request: { method: 'POST', url: 'https://example.invalid/api/command' } } });
  emit({ method: 'Fetch.requestPaused', params: { requestId: 'b', request: { method: 'POST', url: 'https://example.invalid/api/prediction-intent' } } });
  emit({ method: 'Fetch.requestPaused', params: { requestId: 'c', request: { method: 'GET', url: 'https://example.invalid/api/state' } } });
  assert.deepEqual(sent, [['Fetch.failRequest', 'a'], ['Fetch.continueRequest', 'b'], ['Fetch.continueRequest', 'c']]);
  const snap = tracker.snapshot();
  assert.equal(snap.blockedWrites, 1);
  assert.equal(snap.allowedSafePosts, 1);
  tracker.detach();
});

test('schemaVersion 2 receipts report medians, spread and stalls across runs', () => {
  assert.deepEqual(spread([10, 30, 20]), { min: 10, max: 30, mad: 10, n: 3 });
  assert.equal(spread([]), null);
  const run = (tasks, chunk, extra = {}) => ({
    environment: { rttMedianMs: tasks / 100, gpuRenderer: 'Synthetic GPU' },
    cold: { tasksShownMs: tasks, network: { jsModules: 40 } },
    chunkTasks: { clickToPaintMs: chunk, serverTiming: [{ route: '/api/chunk-planning', totalMs: 5 }] },
    steps: { chunkTasks: { ms: chunk, worker: { coldStart: false, restartsDelta: 0 }, ...extra } },
  });
  const runs = [run(1000, 300), run(5000, 9000, { worker: { coldStart: true, restartsDelta: 1 } }), run(1200, 1600)];
  const receipt = buildReceipt(runs, { label: 'rel66', mode: 'read-only', capturedAt: '2026-01-01T00:00:00.000Z' });
  assert.equal(receipt.schemaVersion, SCHEMA_VERSION);
  assert.equal(receipt.mode, 'readonly');
  assert.equal(receipt.suite, 'quick');
  assert.equal(receipt.cold.tasksShownMs, 1200, 'median, not the last run');
  assert.equal(receipt.chunkTasks.clickToPaintMs, 1600);
  assert.equal(receipt.environment.gpuRenderer, 'Synthetic GPU');
  assert.ok(Array.isArray(receipt.chunkTasks.serverTiming), 'lists are kept, not medianed');
  assert.deepEqual(receipt.spread['cold.tasksShownMs'], { min: 1000, max: 5000, mad: 200, n: 3 });
  assert.equal(receipt.stallCount, 2);
  assert.equal(receipt.severeStallCount, 1);
  assert.deepEqual(receipt.stalls.map(stall => [stall.run, stall.step, stall.severe]), [[1, 'chunkTasks', true], [2, 'chunkTasks', false]]);
  assert.deepEqual(receipt.stalls[0].reasons, ['over-budget', 'cold-start', 'restart']);
  assert.equal(receipt.runs.length, 3);
  // Literal dotted step keys (e.g. "writes.singleTick") stay flat inside steps{} and still median cleanly.
  const dotted = buildReceipt([
    { steps: { 'writes.singleTick': { ms: 100 } } },
    { steps: { 'writes.singleTick': { ms: 300 } } },
  ], { label: 'dotted' });
  assert.equal(dotted.steps['writes.singleTick'].ms, 200);
  assert.equal(dotted.steps.writes, undefined);
  assert.deepEqual(dotted.spread['steps.writes.singleTick.ms'], { min: 100, max: 300, mad: 100, n: 2 });
  assert.equal(detectStalls([{ steps: { search: { ms: STEP_BUDGETS.search - 1, worker: {} } } }]).stallCount, 0);
  assert.equal(detectStalls([{ steps: { search: { ms: null, timeout: 'filter', worker: {} } } }]).severeStallCount, 1);
  assert.equal(median([3, 1, 2, 10]), 2.5);
  const md = formatComparisonMarkdown({ label: 'base', cold: {} }, receipt);
  assert.match(md, /\*\*Stalls: 2 \(1 severe\)\*\*/);
  assert.match(md, /\*\*SEVERE\*\* run 2 `chunkTasks`: 9000 ms/);
});

test('compare reads schemaVersion 1 (last-run) and schemaVersion 2 (median) receipts alike', () => {
  const v1 = {
    schemaVersion: 1, label: 'rel64', cold: { tasksShownMs: 3000 }, // v1 kept the last run at top level
    runs: [{ cold: { tasksShownMs: 1000 } }, { cold: { tasksShownMs: 1400 } }, { cold: { tasksShownMs: 3000 } }],
  };
  const normalized = normalizeReceipt(v1);
  assert.equal(normalized.cold.tasksShownMs, 1400);
  assert.equal(normalized.normalizedFrom, 1);
  const v2 = buildReceipt([{ cold: { tasksShownMs: 900 } }, { cold: { tasksShownMs: 1100 } }], { label: 'rel66' });
  const row = compareSummaries(v1, v2).find(entry => entry.label === 'Cold: Tasks shown (ms)');
  assert.deepEqual(row, { label: 'Cold: Tasks shown (ms)', before: 1400, after: 1000, delta: -400, pct: -28.6 });
  assert.match(formatComparisonMarkdown(v1, v2), /\| Metric \| rel64 \| rel66 \| Delta \|/);
  // A v1 receipt without runs[] is compared as saved.
  assert.equal(normalizeReceipt({ schemaVersion: 1, cold: { tasksShownMs: 700 } }).cold.tasksShownMs, 700);
  assert.equal(normalizeReceipt(v2), v2);
});

test('bench step helpers: worker SSE transitions, work counters, main-thread deltas and module waterfall', () => {
  assert.deepEqual(summarizeWorkerTransitions([{ status: 'ready', restarts: 1 }, { status: 'sleeping', restarts: 1 }, { status: 'waking', restarts: 1 }, { status: 'ready', restarts: 1, queuedMs: 40 }], 'ready'),
    { coldStart: true, restartsDelta: 0, statusTransitions: ['sleeping', 'waking', 'ready'], lastStatus: 'ready', maxQueuedMs: 40 });
  assert.equal(summarizeWorkerTransitions([{ status: 'restarting', restarts: 2 }, { status: 'ready', restarts: 3 }], 'ready').restartsDelta, 1);
  assert.deepEqual(summarizeWorkerTransitions([], 'ready'), { coldStart: false, restartsDelta: 0, statusTransitions: [], lastStatus: 'ready' });

  const fakeChrome = { listeners: new Set() };
  const observer = attachWorkerObserver(fakeChrome);
  const emit = msg => { for (const fn of fakeChrome.listeners) fn(msg); };
  emit({ method: 'Network.eventSourceMessageReceived', params: { eventName: 'worker', data: JSON.stringify({ status: 'ready', restarts: 0 }) } });
  const mark = observer.mark();
  emit({ method: 'Network.eventSourceMessageReceived', params: { eventName: 'state', data: '{}' } });
  emit({ method: 'Network.eventSourceMessageReceived', params: { eventName: 'worker', data: JSON.stringify({ status: 'starting', restarts: 0 }) } });
  emit({ method: 'Network.eventSourceMessageReceived', params: { eventName: 'worker', data: 'not json' } });
  assert.deepEqual(observer.since(mark).statusTransitions, ['starting']);
  assert.equal(observer.since(mark).coldStart, true);
  assert.equal(observer.first().status, 'ready');
  observer.detach();
  assert.equal(fakeChrome.listeners.size, 0);

  assert.deepEqual(workDelta({ taskRebuilds: 2, mapPaintBase: 1 }, { taskRebuilds: 3, taskRows: 40, mapSetModels: 1, mapPaintBase: 1, mapPaintState: 2 }),
    { taskRebuilds: 1, taskRows: 40, mapSetModels: 1, mapPaints: { base: 0, state: 2, pins: 0, hover: 0 } });
  assert.deepEqual(metricDeltas({ ScriptDuration: 1, TaskDuration: 2, LayoutDuration: 0.5 }, { ScriptDuration: 1.25, TaskDuration: 2.5, LayoutDuration: 0.1, RecalcStyleDuration: 0.01 }),
    { scriptMs: 250, taskMs: 500, layoutMs: 100, styleMs: 10 }, 'a navigation reset counts from zero');

  assert.equal(moduleWaterfallDepth([
    { url: 'a/main.mjs', initiatorUrl: 'a/' }, { url: 'a/screen.mjs', initiatorUrl: 'a/main.mjs' },
    { url: 'a/map.mjs', initiatorUrl: 'a/screen.mjs' }, { url: 'a/util.mjs', initiatorUrl: 'a/main.mjs' },
  ]), 3);

  // 304s that finished before the first useful screen are critical; later ones are not.
  const chrome = { listeners: new Set(), send: async () => {} };
  const tracker = attachNetworkTracker(chrome);
  const send = msg => { for (const fn of chrome.listeners) fn(msg); };
  const load = (id, url, start, end, status, initiator = 'https://example.invalid/main.mjs') => {
    send({ method: 'Network.requestWillBeSent', params: { requestId: id, request: { url }, timestamp: start, wallTime: 1000 + start, initiator: { url: initiator } } });
    send({ method: 'Network.responseReceived', params: { requestId: id, response: { url, status: 200, headers: {} } } });
    send({ method: 'Network.responseReceivedExtraInfo', params: { requestId: id, statusCode: status } });
    send({ method: 'Network.loadingFinished', params: { requestId: id, timestamp: end, encodedDataLength: 0 } });
  };
  load('m', 'https://example.invalid/main.mjs', 10, 10.1, 304, 'https://example.invalid/');
  load('s', 'https://example.invalid/screen.mjs', 10.1, 10.3, 304);
  load('i', 'https://example.invalid/assets/late.webp', 11, 12, 304);
  const snap = tracker.snapshot({ criticalBeforeMs: 500, timeOrigin: (1000 + 10) * 1000 });
  assert.equal(snap.http304, 3);
  assert.equal(snap.http304Critical, 2);
  assert.equal(snap.jsWaterfallDepth, 2);
  assert.equal(snap.jsLoadWindowMs, 300);
  assert.equal('http304Critical' in tracker.snapshot(), false, 'without a cutoff the critical split is omitted');
  tracker.detach();
});

test('bench CLI accepts --suite and the read-only mode alias', () => {
  assert.equal(parseCli([]).suite, 'quick');
  assert.equal(parseCli(['--suite', 'full']).suite, 'full');
  assert.equal(parseCli(['--mode', 'read-only']).mode, 'readonly');
  assert.throws(() => parseCli(['--suite', 'slow']), /--suite/);
  assert.throws(() => parseCli(['--mode', 'writes']), /--mode/);
});

test('roll settledMs only counts a task list painted for the committed roll revision', () => {
  const events = [
    { name: 'tasks-shown', time: 100, revision: 40 },      // lingering pre-roll paint
    { name: 'state-adopted', time: 150, revision: 41 },
    { name: 'duo-tasks-shown', time: 160, revision: 40 },  // stale group paint after the click
    { name: 'tasks-shown', time: 210, revision: 41 },      // the roll's own task list
    { name: 'tasks-shown', time: 260, revision: 42 },
  ];
  assert.equal(rollSettledEvent(events, 0, 4, 41).time, 210, 'a revision match wins even before the commit was observed');
  assert.equal(rollSettledEvent(events, 0, 0, 41).time, 210, 'pre-commit revisions never match, wherever they sit');
  assert.equal(rollSettledEvent(events.slice(0, 3), 0, 0, 41), null, 'no task list for the committed revision yet');
  const unrevisioned = [{ name: 'tasks-shown', time: 100 }, { name: 'tasks-shown', time: 300 }];
  assert.equal(rollSettledEvent(unrevisioned, 0, 1, 41).time, 300, 'without revisions only events at or after the commit index count');
  assert.equal(rollSettledEvent(unrevisioned, 0, null, null), null, 'nothing counts before the commit is observed');
  assert.equal(rollSettledEvent(events, 0, 1, null).time, 160, 'an unknown committed revision falls back to the commit index');
  assert.equal(rollSettledEvent(events, 4, 0, 41).time, 260, 'events before the start index are ignored');
  // The function is injected into the page with toString(); it must be self-contained.
  const injected = new Function(`return (${rollSettledEvent.toString()})`)();
  assert.equal(injected(events, 0, 0, 41).time, 210);
});

test('two-choice roll skips cleanly on single-chunk-roll pickers', () => {
  assert.equal(rollTwoSkipReason({ present: true }), null);
  assert.equal(rollTwoSkipReason({ present: false }), 'single-chunk-roll');
  assert.equal(rollTwoSkipReason({ present: true, hidden: true }), 'single-chunk-roll');
  assert.equal(rollTwoSkipReason({ present: true, disabled: true, pickDisabled: false }), 'single-chunk-roll', 'one candidate: a one-chunk roll is still possible');
  assert.equal(rollTwoSkipReason({ present: true, disabled: true, pickDisabled: true }), 'roll-blocked');
  assert.equal(rollTwoSkipReason({ present: true, pendingChoice: true, disabled: true }), 'pending-roll');
  assert.equal(new Function(`return (${rollTwoSkipReason.toString()})`)()({ present: true }), null);
});

test('full-suite helpers: live-timings deltas, UX roll-up, surface specs and budgets', () => {
  const window = (count, stages, extra = {}) => ({ windows: { '24h': [{ action: 'preview-first', count, cached: 0, coalesced: 0, stages, ...extra }, { action: 'command', count: 5, stages: {} }] } });
  const before = window(10, { engine: { count: 8, totalMs: 800, maxMs: 200 } });
  const after = window(13, { engine: { count: 10, totalMs: 1400, maxMs: 400 }, queue: { count: 1, totalMs: 4100, maxMs: 4100 } }, { coalesced: 2 });
  assert.deepEqual(liveTimingsDelta(before, after), {
    window: '24h', requests: 3, resetDetected: false,
    actions: { 'preview-first': { count: 3, coalesced: 2, stages: { engine: { count: 2, totalMs: 600, meanMs: 300 }, queue: { count: 1, totalMs: 4100, meanMs: 4100 } } } },
  });
  assert.equal(liveTimingsDelta(after, before).resetDetected, true, 'a counter going backwards marks a reset');
  assert.equal(liveTimingsDelta(null, after), null);

  const ux = summarizeUx({
    cold: { ux: { cls: 0.02 } }, warm: { ux: { cls: 0 } },
    'surfaces.why': { ux: { cls: 0.004, loadingDwellMs: 420, loadingFlickers: 1 } },
    'surfaces.helper': { ux: { cls: 0.1, loadingDwellMs: 80, loadingFlickers: 1 } },
    search: { ux: { cls: 0, loadingDwellMs: 0, loadingFlickers: 0 } },
  });
  assert.deepEqual(ux.cls, { cold: 0.02, warm: 0, advisoryMax: 0.1, phoneWarm: null });
  assert.equal(ux.loadingDwellMs, 500);
  assert.equal(ux.loadingFlickers, 2);
  assert.deepEqual(ux.worstLoadingStep, { step: 'surfaces.why', ms: 420 });

  const surfaces = advisorySurfaces({ searchQuery: '12345' });
  assert.deepEqual(surfaces.map(([name]) => name), ['comparePool', 'search', 'why', 'how', 'helper', 'activity', 'bis']);
  for (const [name, spec] of surfaces) {
    for (const key of ['trigger', 'ready', 'close', 'closed']) assert.equal(typeof spec[key], 'string', `${name}.${key}`);
    assert.match(spec.prepare, /skipped/, `${name} records { skipped } when its surface is absent`);
    assert.ok(STEP_BUDGETS[`surfaces.${name}`] > 0, `${name} has a stall budget`);
  }
  assert.match(surfaces.find(([name]) => name === 'search')[1].between, /"12345"/);
  assert.ok(STEP_BUDGETS['writes.rollTwo'] && STEP_BUDGETS.chunkMenu && STEP_BUDGETS['phone.search']);

  // Full-suite rows compare against a quick v1 receipt without inventing values.
  const v1 = { schemaVersion: 1, label: 'rel64', runs: [{ cold: { tasksShownMs: 1000 } }] };
  const v2 = buildReceipt([{ cold: { tasksShownMs: 900 }, surfaces: { search: { clickToPaintMs: 40 } }, ux: { cls: { cold: 0.01 } } }], { label: 'rel67', suite: 'full' });
  const rows = compareSummaries(v1, v2);
  assert.deepEqual(rows.find(row => row.label === 'Search dialog: open (ms)'), { label: 'Search dialog: open (ms)', before: null, after: 40, delta: null, pct: null });
  assert.equal(rows.find(row => row.label === 'CLS: cold').after, 0.01);
  assert.equal(detectStalls([{ steps: { 'surfaces.search': { ms: null, skipped: 'absent', worker: {} } } }]).stallCount, 0, 'a skipped surface is not a stall');
  assert.match(surfaces.find(([name]) => name === 'comparePool')[1].between, /timeout:\s*'complete'/, 'comparePool completion timeout propagates through standard timeout field');
  const poolTimeoutStalls = detectStalls([{ steps: { 'surfaces.comparePool': { ms: 100, timeout: 'complete', worker: {} } } }]);
  assert.equal(poolTimeoutStalls.stallCount, 1, 'comparePool completion timeout is flagged as a stall even when initial open was fast');
  assert.equal(poolTimeoutStalls.severeStallCount, 1);
  assert.deepEqual(poolTimeoutStalls.stalls[0].reasons, ['timeout']);
});
