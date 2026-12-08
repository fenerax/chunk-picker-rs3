import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openLiveTimings, formatServerTiming, clientActions, serverActions } from '../app/live-timings.mjs';
import { createServer } from '../app/server.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { surfaceCoordinates, SURFACE_GRID } from '../app/data/surface-grid.mjs';
import { emptyMetadataDataset } from './helpers/server-dataset.mjs';
import { parseServerTiming, classifyApiRequest, summarizeResources, createScreenPerfHud } from '../app/web/perf-hud.mjs';
import { parseServerTimingHeader, summarizeFrameTimes, assertWriteSafety, parseCli, scopedHeadersFromUrl, extractCommandReceiptRevision, selectSurfaceSearchRowIndex, attachNetworkTracker, compareSummaries, formatComparisonMarkdown } from '../scripts/perf/live-site-bench.mjs';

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
