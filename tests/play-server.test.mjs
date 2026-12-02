import { emptyMetadataDataset } from './helpers/server-dataset.mjs';
import { genericWorkerData } from './helpers/worker-dataset.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { EventEmitter } from 'node:events';
import { createServer } from '../app/server.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { partnerConnections } from '../app/core/rules.mjs';
import { mergeCommandState } from '../app/web/command-state.mjs';
import { projectPlayState } from '../app/play-view.mjs';
import { hydratePlayV2 } from '../app/play-v2-hydrate.mjs';

const definitions = { chunks: { '12341': {}, '12342': {} }, walkableChunks: ['12341', '12342'], walkableChunksF2P: ['12341', '12342'],
  sections: { '12341': { '0': [] }, '12342': { '0': [] } }, challenges: { Quest: { Example: { Chunks: ['12341'] } } } };
async function fixture(t, options = {}) {
  const { beforeListen, ...serverOptions } = options;
  const dataDir = await mkdtemp(path.join(tmpdir(), 'rs3-play-server-'));
  const state = createGroupState([{ id: 'one', name: 'One', unlocked: ['12341'] }, { id: 'two', name: 'Two', unlocked: ['12342'] }]);
  state.provenance = { retainedArchive: { original: 'archived '.repeat(2000) }, restore: { previousHistory: [{ id: 'archived-event', revision: 0, type: 'import', at: '2026-10-01T00:00:00.000Z' }] } };
  let app = await createServer({ dataset: await emptyMetadataDataset(), dataDir, definitions, taskMap: {}, initialState: state, port: 0, predictionPrewarm: false, shutdownDeadlineMs: 500,
    mapAssetsDir: path.join(dataDir, 'assets'), gameDataDir: path.join(dataDir, 'game-data'), ...serverOptions });
  t.after(async () => {
    try { await app?.close(); }
    finally { app = undefined; await rm(dataDir, { recursive: true, force: true }); }
  });
  beforeListen?.(app);
  await app.listen(); const invite = new URL(app.inviteUrl), origin = invite.origin;
  const auth = { Authorization: `Bearer ${invite.pathname.slice('/join/'.length)}` };
  const request = (route, { headers = {}, body, method } = {}) => fetch(origin + route, { method: method ?? (body ? 'POST' : 'GET'),
    headers: { ...auth, ...headers, ...(body ? { Origin: origin, 'Content-Type': 'application/json' } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { app, origin, request };
}
test('play state, acknowledgement and conflict retain coherent revisions and exact personal connections', async t => {
  const { app, request } = await fixture(t), world = buildWorld(definitions);
  const full = await (await request('/api/state')).json(), play = await (await request('/api/state?view=play-v1')).json();
  assert.equal(play.format, 'play-v1'); assert.equal(play.state.provenance, undefined); assert.ok(full.state.provenance.retainedArchive);
  for (const field of ['members', 'tasks', 'rules', 'legacy', 'history']) assert.deepEqual(play.state[field], projectPlayState(full.state)[field]);
  for (const owner of full.state.members) assert.deepEqual(play.pools[owner.id].partnerConnections, partnerConnections(world, full.state, owner.id));
  assert.deepEqual((await (await request('/api/history')).json()).previousHistory, full.state.provenance.restore.previousHistory);
  const calculation = app.store.getCalculationState(); assert.deepEqual(calculation.history, []);
  assert.equal(calculation.provenance, undefined);
  assert.deepEqual(calculation.identityRegistry, full.state.identityRegistry); assert.deepEqual(app.store.getRules(), full.state.rules);
  const body = { expectedRevision: full.state.revision, command: { type: 'set-note', memberId: 'one', chunkId: '12341', note: 'Saved' } };
  const saved = await (await request('/api/command?view=play-v1', { body })).json();
  assert.equal(saved.format, 'play-v1'); assert.equal(saved.state.revision, full.state.revision + 1);
  assert.equal(saved.baseRevision, play.state.revision); assert.ok(saved.unchangedFields.includes('tasks')); assert.ok(saved.unchangedFields.includes('identityRegistry'));
  const merged = mergeCommandState(play.state, saved);
  const conflict = await request('/api/command?view=play-v1', { body }); assert.equal(conflict.status, 409);
  const latest = await conflict.json(); assert.deepEqual(latest.state, merged); assert.deepEqual(latest.pools, saved.pools);
  assert.equal((await (await request('/api/backup')).json()).state.provenance.retainedArchive.original, full.state.provenance.retainedArchive.original);
  const taskPlay = await (await request('/api/tasks?memberId=one&view=play-v1')).json();
  const taskFull = await (await request('/api/tasks?memberId=one')).json();
  assert.equal(taskPlay.format, 'play-v1'); assert.deepEqual(taskPlay.tasks.map(row => row.id), taskFull.tasks.map(row => row.id));
  assert.deepEqual(taskPlay.presentation.tasks.map(row => row.id), taskFull.presentation.tasks.map(row => row.id));
  const metrics = ({ elapsedMs, ...counts }) => counts;
  assert.deepEqual(metrics(taskPlay.metrics), metrics(taskFull.metrics)); assert.equal(taskPlay.tasks[0].record, undefined); assert.ok(taskFull.tasks[0].record);
  assert.equal(taskPlay.stateRevision, saved.state.revision);
  assert.equal((await (await request('/api/tasks?memberId=one')).json()).cache.hit, true);
});
test('cached GET, conditional GET and HEAD all authenticate before returning representation bytes', async t => {
  const { request, origin } = await fixture(t);
  const routes = ['/api/state?view=play-v1', '/api/display-world', '/api/rules', '/api/definitions', '/api/definitions?view=display-v1', '/main.mjs', '/style.css', '/display-world.mjs'];
  for (const route of routes) {
    const headers = { 'Accept-Encoding': 'identity' }, first = await request(route, { headers });
    assert.equal(first.status, 200, route); const etag = first.headers.get('etag'); assert.ok(etag, route);
    assert.match(first.headers.get('cache-control'), /^private/); await first.arrayBuffer();
    for (const method of ['GET', 'HEAD']) {
      const conditional = await request(route, { method, headers: { ...headers, 'If-None-Match': etag } });
      assert.equal(conditional.status, 304, `${method} ${route}`); assert.equal((await conditional.arrayBuffer()).byteLength, 0);
      assert.match(conditional.headers.get('cache-control'), /^private/); assert.equal(conditional.headers.get('vary'), 'Accept-Encoding');
      const anonymous = await fetch(origin + route, { method, headers: { ...headers, 'If-None-Match': etag } });
      assert.equal(anonymous.status, 401, route); assert.equal(anonymous.headers.get('cache-control'), 'private, no-store');
    }
  }
  const created = await (await request('/api/invites', { body: { label: 'Temporary' } })).json();
  const joined = await fetch(created.link, { redirect: 'manual' }), cookie = joined.headers.get('set-cookie').split(';')[0];
  const authenticatedCached = [];
  for (const route of ['/api/display-world', '/api/state?view=play-v1']) {
    const before = await fetch(origin + route, { headers: { Cookie: cookie, 'Accept-Encoding': 'identity' } });
    assert.equal(before.status, 200); authenticatedCached.push([route, before.headers.get('etag')]); await before.arrayBuffer();
  }
  await request(`/api/invites/${created.invite.id}/revoke`, { body: {} });
  for (const [route, etag] of authenticatedCached) for (const method of ['GET', 'HEAD']) assert.equal((await fetch(origin + route, { method, headers: { Cookie: cookie, 'If-None-Match': etag } })).status, 401);
});
test('readiness prepares only the play response, authenticated compressed cache reads reuse it and the next revision remains exact', async t => {
  const views = []; let originalSnapshot;
  const { app, request } = await fixture(t, { beforeListen(application) {
    originalSnapshot = application.store.getStateSnapshot;
    application.store.getStateSnapshot = options => { views.push(options.view); return originalSnapshot(options); };
  } });
  assert.deepEqual(views, ['play-v1']);
  app.store.getStateSnapshot = () => { throw new Error('Initial play response was not prepared'); };
  let initialETag;
  for (const encoding of ['br', 'gzip']) {
    const response = await request('/api/state?view=play-v1', { headers: { 'Accept-Encoding': encoding } });
    assert.equal(response.status, 200); assert.equal(response.headers.get('content-encoding'), encoding); assert.match(response.headers.get('cache-control'), /^private/);
    assert.equal((await response.json()).state.revision, 0);
    if (encoding === 'br') initialETag = response.headers.get('etag');
    const head = await request('/api/state?view=play-v1', { method: 'HEAD', headers: { 'Accept-Encoding': encoding, 'If-None-Match': response.headers.get('etag') } });
    assert.equal(head.status, 304); assert.equal(await head.text(), ''); assert.equal(head.headers.get('vary'), 'Accept-Encoding');
  }
  app.store.getStateSnapshot = originalSnapshot;
  await request('/api/command?view=play-v1', { body: { expectedRevision: 0, command: { type: 'set-note', memberId: 'one', chunkId: '12341', note: 'New revision' } } });
  const next = await request('/api/state?view=play-v1', { headers: { 'Accept-Encoding': 'br', 'If-None-Match': initialETag } });
  assert.equal(next.status, 200); assert.notEqual(next.headers.get('etag'), initialETag);
  assert.deepEqual((await next.json()).state, projectPlayState(app.store.getState()));
  const diagnostics = await (await request('/api/diagnostics')).json();
  assert.ok(diagnostics.startupTimingMs.variantMs >= 0); assert.ok(diagnostics.startupTimingMs.stateResponseMs >= 0);
});
test('display definitions contain exactly full-definition chunks and have independent encoded validators', async t => {
  const { request } = await fixture(t), identity = { 'Accept-Encoding': 'identity' };
  const fullResponse = await request('/api/definitions', { headers: identity }), full = await fullResponse.json();
  const displayResponse = await request('/api/definitions?view=display-v1', { headers: identity }), display = await displayResponse.json();
  assert.deepEqual(Object.keys(display), ['chunks']); assert.deepEqual(display.chunks, full.chunks); assert.ok(full.challenges);
  assert.notEqual(displayResponse.headers.get('etag'), fullResponse.headers.get('etag'));
  const compressed = await request('/api/definitions?view=display-v1', { headers: { 'Accept-Encoding': 'gzip' } });
  assert.deepEqual(await compressed.json(), display); assert.equal(compressed.headers.get('content-encoding'), 'gzip');
  assert.notEqual(compressed.headers.get('etag'), displayResponse.headers.get('etag'));
  const cached = await request('/api/definitions?view=display-v1', { headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': compressed.headers.get('etag') } });
  assert.equal(cached.status, 304); assert.match(cached.headers.get('cache-control'), /^private/); assert.equal(cached.headers.get('vary'), 'Accept-Encoding');
});
test('refused identity encoding on error bodies cannot reject the HTTP handler or stop the server', async t => {
  const { request, origin } = await fixture(t), headers = { 'Accept-Encoding': 'gzip, identity;q=0' };
  const missing = await request('/missing', { headers });
  assert.equal(missing.status, 404); assert.equal(missing.headers.get('content-encoding'), 'gzip');
  assert.equal((await missing.json()).message, 'Not found.');
  const anonymous = await fetch(origin + '/api/state', { headers });
  assert.equal(anonymous.status, 401); assert.equal(anonymous.headers.get('content-encoding'), 'gzip'); await anonymous.json();
  for (const route of ['/missing', '/api/session']) {
    const refused = await request(route, { headers: { 'Accept-Encoding': '*;q=0' } });
    assert.equal(refused.status, 406); assert.equal(await refused.text(), ''); assert.equal(refused.headers.get('cache-control'), 'private, no-store');
  }
  assert.equal((await request('/api/health')).status, 200);
});
test('chunk planning is authenticated, bounded and revision scoped without returning the full task result', async t => {
  const { request, origin } = await fixture(t), route = '/api/chunk-planning?memberId=one&chunkId=12341';
  const anonymous = await fetch(origin + route); assert.equal(anonymous.status, 401);
  assert.equal(anonymous.headers.get('cache-control'), 'private, no-store');
  for (const suffix of ['memberId=one', 'memberId=missing&chunkId=12341', 'memberId=one&chunkId=unknown', `memberId=one&chunkId=${'1'.repeat(257)}`]) {
    assert.equal((await request('/api/chunk-planning?' + suffix)).status, 400, suffix);
  }
  const response = await request(route), planning = await response.json();
  assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'private, no-store');
  assert.equal(planning.format, 'chunk-planning-v1'); assert.equal(planning.chunkId, '12341');
  assert.equal(planning.memberId, 'one'); assert.equal(planning.stateRevision, 0); assert.equal(planning.cache.worker, true);
  assert.ok(planning.rows.length); assert.equal(planning.tasks, undefined); assert.equal(planning.currentBiS, undefined);
  assert.ok(planning.rows.every(row => !row.task.record || Object.keys(row.task.record).every(key => key === 'ClueTier')));
  const head = await request(route, { method: 'HEAD' }); assert.equal(head.status, 200); assert.equal(await head.text(), '');
  assert.equal((await request('/tasks/chunk-planning-index.mjs')).status, 200);
  await request('/api/command?view=play-v1', { body: { expectedRevision: 0, command: { type: 'set-note', memberId: 'one', chunkId: '12341', note: 'Saved' } } });
  assert.equal((await (await request(route)).json()).stateRevision, 1);
});
test('native task and planning routes validate captured metadata and dispatch serialized state without materializing the full object', async t => {
  const { app, request, origin } = await fixture(t, { taskWorkerOptions: { serializedStateInput: true,
    workerFactory: data => new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), { workerData: genericWorkerData(data) }) } }), original = app.store.getCalculationSnapshot;
  let snapshots = 0, bytesReads = 0;
  app.store.getCalculationSnapshot = () => {
    snapshots++;
    return new Proxy(original(), { get(target, key, receiver) {
      if (key === 'state') throw new Error('Native route materialized the calculation object');
      if (key === 'stateJSON') bytesReads++;
      return Reflect.get(target, key, receiver);
    } });
  };
  assert.equal((await fetch(origin + '/api/tasks?memberId=one')).status, 401); assert.equal(snapshots, 0);
  assert.equal((await request('/api/tasks?memberId=missing')).status, 400); assert.equal(bytesReads, 0);
  const compact = await (await request('/api/tasks?memberId=one&view=play-v1')).json();
  const full = await (await request('/api/tasks?memberId=two')).json();
  const planning = await (await request('/api/chunk-planning?memberId=one&chunkId=12341')).json();
  assert.equal(compact.memberId, 'one'); assert.equal(full.memberId, 'two'); assert.equal(planning.memberId, 'one');
  assert.ok(full.tasks[0].record); assert.equal(compact.stateRevision, 0); assert.equal(full.stateRevision, 0); assert.equal(planning.stateRevision, 0);
  assert.equal(snapshots, 1); assert.equal(compact.stateJSON, undefined); assert.equal(full.stateJSON, undefined);
  await request('/api/command?view=play-v1', { body: { expectedRevision: 0, command: { type: 'set-note', memberId: 'one', chunkId: '12341', note: 'Next revision' } } });
  const next = await (await request('/api/tasks?memberId=one&view=play-v1')).json();
  assert.equal(next.stateRevision, 1); assert.equal(snapshots, 2);
});
test('custom worker factories retain full object input unless they explicitly support serialized native state', async t => {
  const messages = [], workerFactory = () => {
    const worker = new EventEmitter(); worker.terminate = async () => {};
    worker.postMessage = message => {
      messages.push(message);
      if (message.type === 'evaluate') queueMicrotask(() => worker.emit('message', { id: message.id, result: { tasks: [], metrics: {} }, evaluationMs: 1 }));
    };
    queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [] })); return worker;
  };
  const { app, request } = await fixture(t, { taskWorkerOptions: { workerFactory } });
  assert.equal((await request('/api/tasks?memberId=one&view=play-v1')).status, 200);
  const input = messages.find(message => message.type === 'evaluate');
  assert.deepEqual(input.state, app.store.getCalculationState()); assert.equal(input.stateJSON, undefined); assert.equal(input.stateTransport, undefined);
});
test('optional startup preparation failure leaves degraded worker diagnostics and durable saves available', async t => {
  let preparationRequests = 0;
  const workerFactory = () => {
    const worker = new EventEmitter(); worker.terminate = async () => {};
    worker.postMessage = message => {
      if (message.type === 'prepare-rules') {
        preparationRequests++;
        queueMicrotask(() => worker.emit('error', new Error('Injected preparation interruption')));
      }
    };
    queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [] })); return worker;
  };
  const { app, request } = await fixture(t, { taskWorkerOptions: { workerFactory, serializedStateInput: true, maxRestarts: 0 } });
  assert.equal(preparationRequests, 1); assert.equal(app.server.listening, true);
  const health = await (await request('/api/health')).json();
  assert.equal(health.ready, false); assert.equal(health.savesReady, true); assert.equal(health.worker.status, 'restart-required');
  const diagnostics = await (await request('/api/diagnostics')).json();
  assert.equal(diagnostics.startupPrepared.variant, false); assert.equal(diagnostics.startupPrepared.stateResponse, true);
  assert.ok(Number.isFinite(diagnostics.startupTimingMs.variantMs));
  const timing = app.getStartupTimingMs(); timing.variantMs = -1;
  assert.ok(app.getStartupTimingMs().variantMs >= 0); assert.deepEqual(Object.keys(app.getStartupTimingMs()), ['cataloguesMs', 'workerAndReferencesMs', 'storeMs', 'authMs', 'variantMs', 'stateResponseMs']);
  const saved = await request('/api/command?view=play-v1', { body: { expectedRevision: 0, command: { type: 'set-note', memberId: 'one', chunkId: '12341', note: 'Still durable' } } });
  assert.equal(saved.status, 200); assert.equal((await saved.json()).state.revision, 1);
  assert.equal(app.store.getState().members[0].notes['12341'], 'Still durable');
  assert.equal((await request('/api/tasks?memberId=one')).status, 503);
});
test('two authenticated clients receive each play commit over SSE and merge coherent own and peer revisions', async t => {
  const { request, origin } = await fixture(t), clients = [];
  const readRevision = async (reader, revision) => {
    let text = ''; const deadline = setTimeout(() => { for (const client of clients) client.controller.abort(); }, 5000);
    try {
      while (!new RegExp(`data: \\{"revision":${revision}[,}]`).test(text)) {
        const chunk = await reader.read(); assert.equal(chunk.done, false); text += new TextDecoder().decode(chunk.value);
        assert.ok(text.length < 65536);
      }
    } finally { clearTimeout(deadline); }
  };
  try {
    for (const label of ['Client one', 'Client two']) {
      const created = await (await request('/api/invites', { body: { label } })).json();
      const joined = await fetch(created.link, { redirect: 'manual' }), cookie = joined.headers.get('set-cookie').split(';')[0];
      const controller = new AbortController(), events = await fetch(origin + '/api/events', { headers: { Cookie: cookie }, signal: controller.signal });
      assert.equal(events.status, 200); assert.equal(events.headers.get('cache-control'), 'private, no-store');
      const reader = events.body.getReader(); clients.push({ cookie, controller, reader }); await readRevision(reader, 0);
    }
    const get = client => fetch(origin + '/api/state?view=play-v1', { headers: { Cookie: client.cookie } }).then(response => response.json());
    let state = (await get(clients[0])).state;
    for (let revision = 1; revision <= 2; revision++) {
      const client = clients[revision - 1];
      const saved = await fetch(origin + '/api/command?view=play-v1', { method: 'POST', headers: { Cookie: client.cookie, Origin: origin, 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision: revision - 1, command: { type: 'set-note', memberId: revision === 1 ? 'one' : 'two', chunkId: revision === 1 ? '12341' : '12342', note: 'Own committed note' } }) });
      assert.equal(saved.status, 200); state = mergeCommandState(state, await saved.json()); assert.equal(state.revision, revision);
      await Promise.all(clients.map(value => readRevision(value.reader, revision)));
      for (const value of clients) assert.deepEqual((await get(value)).state, state);
    }
  } finally {
    for (const client of clients) { client.controller.abort(); await client.reader.cancel().catch(() => {}); }
  }
});

test('oversized full-state gzip uses immutable parts without reading joined JSON', async t => {
  const previous = process.env.RS3_FULL_STATE_GZIP_PARTS; process.env.RS3_FULL_STATE_GZIP_PARTS = '1';
  t.after(() => { if (previous === undefined) delete process.env.RS3_FULL_STATE_GZIP_PARTS; else process.env.RS3_FULL_STATE_GZIP_PARTS = previous; });
  const { app, request, origin } = await fixture(t);
  const snapshot = app.store.getStateSnapshot;
  let captures = 0;
  const payload = 'x'.repeat(49 * 1024 * 1024);
  app.store.getStateSnapshot = async options => {
    if (options?.view) return snapshot(options);
    captures++;
    return { revision: app.store.getInfo().revision,
      stateJSONParts: ['{"payload":"', payload, '","unicode":"🦊 Île"}'], pools: { one: { eligible: [] }, two: { eligible: ['synthetic'] } },
      get stateJSON() { throw new Error('Full-state JSON must not be joined for oversized gzip'); } };
  };
  assert.equal((await fetch(origin + '/api/state', { headers: { 'Accept-Encoding': 'gzip' } })).status, 401);
  let fullRawBuffers = 0;
  const originalFrom = Buffer.from, originalConcat = Buffer.concat;
  const observedFrom = t.mock.method(Buffer, 'from', function(value, ...args) {
    if (typeof value === 'string' && Buffer.byteLength(value) > 48 * 1024 * 1024) fullRawBuffers++;
    return originalFrom.call(this, value, ...args);
  });
  const observedConcat = t.mock.method(Buffer, 'concat', function(chunks, length) {
    if ((length ?? chunks.reduce((sum, chunk) => sum + chunk.length, 0)) > 48 * 1024 * 1024) fullRawBuffers++;
    return originalConcat.call(this, chunks, length);
  });
  const first = await request('/api/state', { headers: { 'Accept-Encoding': 'gzip, identity;q=0' } });
  observedFrom.mock.restore(); observedConcat.mock.restore();
  assert.equal(first.status, 200); assert.equal(fullRawBuffers, 0);
  const decoded = await first.text();
  assert.equal(JSON.parse(decoded).state.payload.length, payload.length);
  assert.equal(JSON.parse(decoded).state.unicode, '🦊 Île');
  assert.deepEqual(JSON.parse(decoded).pools.two.eligible, ['synthetic']);
  const etag = first.headers.get('etag');
  const head = await request('/api/state', { method: 'HEAD', headers: { 'Accept-Encoding': 'gzip', 'If-None-Match': `"other", W/${etag}` } });
  assert.equal(head.status, 304); assert.equal(await head.text(), '');
  assert.equal(head.headers.get('vary'), 'Accept-Encoding');
  assert.match(head.headers.get('cache-control'), /^private/);
  assert.equal(captures, 1, 'compressed-only cache retains no joined state');
});

test('opted-in small state preserves identity, Brotli, wildcard and refusal negotiation', async t => {
  const previous = process.env.RS3_FULL_STATE_GZIP_PARTS; process.env.RS3_FULL_STATE_GZIP_PARTS = '1';
  t.after(() => { if (previous === undefined) delete process.env.RS3_FULL_STATE_GZIP_PARTS; else process.env.RS3_FULL_STATE_GZIP_PARTS = previous; });
  const { app, request } = await fixture(t);
  const { createRepresentation } = await import('../app/http-response.mjs');
  const saved = await app.store.getStateSnapshot({});
  const plain = Buffer.from(`{"state":${saved.stateJSON},"pools":${JSON.stringify(saved.pools)},"store":${JSON.stringify(app.store.getInfo())}}`);
  const control = createRepresentation(plain);
  for (const [accept, encoding] of [['gzip;q=0', 'identity'], ['gzip;q=0.5', 'identity'], ['gzip, identity;q=0', 'gzip'],
    ['br, gzip', 'br'], ['*;q=0.5, identity;q=0', 'br'], ['br;q=0, gzip, identity;q=0', 'gzip']]) {
    const expected = await control.encoded(encoding);
    const response = await request('/api/state', { headers: { 'Accept-Encoding': accept } });
    assert.equal(response.status, 200); assert.equal(response.headers.get('content-encoding'), encoding === 'identity' ? null : encoding);
    assert.equal(response.headers.get('etag'), expected.etag); assert.equal(Number(response.headers.get('content-length')), expected.bytes.length);
    assert.equal(await response.text(), plain.toString());
    const head = await request('/api/state', { method: 'HEAD', headers: { 'Accept-Encoding': accept } });
    assert.equal(head.status, 200); assert.equal(Number(head.headers.get('content-length')), expected.bytes.length); assert.equal(await head.text(), '');
  }
  assert.equal((await request('/api/state', { headers: { 'Accept-Encoding': '*;q=0' } })).status, 406);
});

test('compact play evaluation then full hydration preserves deferred views and unlock reuses play task projection', async t => {
  const { request } = await fixture(t);
  const initial = await (await request('/api/state?view=play-v1')).json();
  const unlocked = await (await request('/api/command?view=play-v1', {
    body: { expectedRevision: initial.state.revision, command: { type: 'set-chunk', memberId: 'one', chunkId: '12342', status: 'unlocked' } },
  })).json();
  assert.equal(unlocked.format, 'play-v1');
  assert.ok(unlocked.unchangedFields.includes('tasks'));
  assert.ok(unlocked.unchangedFields.includes('identityRegistry'));
  const fullState = await (await request('/api/state')).json();
  const playState = await (await request('/api/state?view=play-v1')).json();
  assert.deepEqual(playState.state.tasks, projectPlayState(fullState.state).tasks);
  assert.deepEqual(playState.state.identityRegistry, projectPlayState(fullState.state).identityRegistry);

  const playTasks = await (await request(`/api/tasks?memberId=one&view=play-v1&revision=${unlocked.state.revision}`)).json();
  assert.equal(playTasks.format, 'play-v1');
  const fullTasks = await (await request(`/api/tasks?memberId=one&revision=${unlocked.state.revision}`)).json();
  assert.ok(fullTasks.currentBiS && fullTasks.activityInfo, 'deferred views hydrate from compact viewContextState');
  assert.equal(fullTasks.currentBiS.memberId, 'one');
  assert.equal(fullTasks.activityInfo.memberId, 'one');
});

// Inline command task lists: a writable browser may ask a gameplay save for its
// active play-v1 list in the same reply instead of a second GET /api/tasks.
async function actionSession(request, clientId) {
  const session = await (await request('/api/action-session', { body: { clientId } })).json();
  let sequence = 0;
  return () => { sequence++; return { requestId: `v3.${session.scope}.${session.slot}.${session.generation}.${sequence}`, requestAck: sequence - 1 }; };
}
const note = (memberId, text) => ({ type: 'set-note', memberId, chunkId: '12341', note: text });
const inlineRoute = (memberId, projection) => `/api/command?view=play-v1&tasks=play-v1&tasksMemberId=${memberId}${projection ? `&tasksProjection=${projection}` : ''}`;
// The reply is the ordinary command JSON with one trailing `tasks` member.
function splitInline(text) {
  const { tasks, ...rest } = JSON.parse(text), head = JSON.stringify(rest);
  assert.equal(text.slice(0, head.length - 1), head.slice(0, -1));
  assert.equal(text.slice(head.length - 1, head.length - 1 + ',"tasks":'.length), ',"tasks":');
  return { rest, raw: text.slice(head.length - 1 + ',"tasks":'.length, -1), tasks };
}
const beforeCache = text => text.slice(0, text.lastIndexOf(',"cache":'));
const settle = () => new Promise(resolve => setTimeout(resolve, 5));
function gatedWorker() {
  const held = [], gate = { open: false, evaluations: 0, messages: [], release() { gate.open = true; for (const answer of held.splice(0)) answer(); } };
  const workerFactory = () => {
    const worker = new EventEmitter(); worker.terminate = async () => {};
    worker.postMessage = message => {
      if (message.type !== 'evaluate') return;
      gate.evaluations++; gate.messages.push(message);
      const answer = () => worker.emit('message', { id: message.id, evaluationMs: 1, ...(gate.bytes ? gate.bytes(message) : { result: { tasks: [], metrics: {} } }) });
      if (gate.open) queueMicrotask(answer); else held.push(answer);
    };
    queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [] })); return worker;
  };
  return { gate, workerFactory };
}

test('inline command task lists equal GET /api/tasks bytes for Personal and Group views and replay safely', async t => {
  const { app, request } = await fixture(t), next = await actionSession(request, '50000000-0000-4000-8000-000000000001');
  let revision = (await (await request('/api/state?view=play-v1')).json()).state.revision;
  for (const projection of [undefined, 'duo-sidebar-v1']) {
    const ids = next(), body = { ...ids, expectedRevision: revision, command: note('one', `Inline ${projection ?? 'personal'}`) };
    const response = await request(inlineRoute('one', projection), { body }); assert.equal(response.status, 200);
    const { rest, raw, tasks } = splitInline(await response.text());
    revision++; assert.equal(rest.state.revision, revision); assert.equal(rest.receipt.requestId, ids.requestId); assert.equal(rest.format, 'play-v1');
    const read = await request(`/api/tasks?memberId=one&view=play-v1${projection ? `&projection=${projection}&revision=${revision}` : ''}`, { headers: { 'Accept-Encoding': 'identity' } });
    assert.equal(read.status, 200); const text = await read.text();
    assert.equal(beforeCache(raw), beforeCache(text), `${projection ?? 'Personal'} list bytes match the GET reply`);
    assert.equal(tasks.stateRevision, revision); assert.equal(tasks.memberId, 'one'); assert.equal(tasks.format, 'play-v1');
    assert.equal(tasks.projection, JSON.parse(text).projection); assert.equal(typeof tasks.cache, 'object');
    // An idempotent replay keeps its receipt and lists the current revision; without opt-in it has no list.
    const replay = await request(inlineRoute('one', projection), { body }); assert.equal(replay.status, 200);
    const replayed = splitInline(await replay.text());
    assert.equal(replayed.rest.receipt.requestId, ids.requestId); assert.equal(replayed.rest.state.revision, revision);
    assert.equal(beforeCache(replayed.raw), beforeCache(text));
    const plainReplay = await (await request('/api/command?view=play-v1', { body })).json();
    assert.equal(plainReplay.receipt.requestId, ids.requestId); assert.equal(Object.hasOwn(plainReplay, 'tasks'), false);
  }
  // Without the opt-in a save reply is unchanged.
  const plain = await (await request('/api/command?view=play-v1', { body: { ...next(), expectedRevision: revision, command: note('one', 'Plain') } })).json();
  revision++; assert.equal(plain.state.revision, revision); assert.equal(Object.hasOwn(plain, 'tasks'), false); assert.ok(plain.receipt);
  // An unknown player is not an error: the save commits and the list is omitted.
  const unknown = await request(inlineRoute('nobody'), { body: { ...next(), expectedRevision: revision, command: note('one', 'Unknown list') } });
  revision++; assert.equal(unknown.status, 200); const unknownValue = await unknown.json();
  assert.equal(unknownValue.state.revision, revision); assert.equal(Object.hasOwn(unknownValue, 'tasks'), false);
  // A malformed opt-in is refused before anything is saved.
  for (const route of ['/api/command?view=play-v1&tasks=full&tasksMemberId=one', '/api/command?view=play-v1&tasks=play-v1',
    '/api/command?tasks=play-v1&tasksMemberId=one', `${inlineRoute('one')}&tasksProjection=duo-inspection-v1`, `${inlineRoute('one')}&tasksMemberId=two`]) {
    const refused = await request(route, { body: { expectedRevision: revision, command: note('one', 'Refused') } });
    assert.equal(refused.status, 400, route); await refused.arrayBuffer();
    assert.equal(app.store.getInfo().revision, revision, route);
  }
  // A conflict keeps its ordinary 409 reply.
  const conflict = await request(inlineRoute('one'), { body: { expectedRevision: revision - 1, command: note('one', 'Stale') } });
  assert.equal(conflict.status, 409); assert.equal(Object.hasOwn(await conflict.json(), 'tasks'), false);
});

test('a Group inline list carries the same sidebar projection bytes as GET /api/tasks', async t => {
  const { gate, workerFactory } = gatedWorker(), shared = value => { const bytes = Buffer.from(JSON.stringify(value)), buffer = new SharedArrayBuffer(bytes.length); bytes.copy(Buffer.from(buffer)); return buffer; };
  gate.open = true;
  gate.bytes = message => ({ resultCache: { key: 'synthetic' }, playJSON: shared({ format: 'play-v1', tasks: [], view: 'play' }),
    ...(message.duoSidebarProjection ? { duoSidebarJSON: shared({ format: 'play-v1', projection: 'duo-sidebar-v1', tasks: [], view: 'sidebar' }) } : {}) });
  const { app, request } = await fixture(t, { taskWorkerOptions: { workerFactory } }), revision = app.store.getInfo().revision;
  const response = await request(inlineRoute('one', 'duo-sidebar-v1'), { body: { expectedRevision: revision, command: note('one', 'Sidebar') } });
  const { raw, tasks } = splitInline(await response.text());
  assert.equal(tasks.view, 'sidebar'); assert.equal(tasks.projection, 'duo-sidebar-v1'); assert.equal(tasks.stateRevision, revision + 1);
  const text = await (await request(`/api/tasks?memberId=one&view=play-v1&projection=duo-sidebar-v1&revision=${revision + 1}`, { headers: { 'Accept-Encoding': 'identity' } })).text();
  assert.equal(beforeCache(raw), beforeCache(text));
  const personal = splitInline(await (await request(inlineRoute('one'), { body: { expectedRevision: revision + 1, command: note('one', 'Personal') } })).text());
  assert.equal(personal.tasks.view, 'play'); assert.equal(personal.tasks.projection, undefined);
});

test('play-v2 GET and inline command lists hydrate to the exact play-v1 bytes for Personal, Group sidebar, peer and inspection reads', async t => {
  const { app, request } = await fixture(t), next = await actionSession(request, '50000000-0000-4000-8000-000000000003');
  const digest = (await (await request('/api/dataset-runtime')).json()).dataset.digest;
  const catalogue = await (await request(`/api/task-catalogue?digest=${digest}`)).json();
  const plain = { headers: { 'Accept-Encoding': 'identity' } };
  const same = async (compact, v1Route, label) => {
    assert.equal(compact.format, 'play-v2', label); assert.equal(compact.catalogueDigest, catalogue.catalogueDigest, label);
    const text = await (await request(v1Route, plain)).text();
    assert.equal(beforeCache(JSON.stringify(hydratePlayV2(compact, catalogue))), beforeCache(text), label);
  };
  let revision = app.store.getInfo().revision;
  for (const projection of [undefined, 'duo-sidebar-v1']) {
    const route = `/api/command?view=play-v1&tasks=play-v2&tasksMemberId=one${projection ? `&tasksProjection=${projection}` : ''}`;
    const response = await request(route, { body: { ...next(), expectedRevision: revision, command: note('one', `Compact ${projection ?? 'personal'}`) } });
    assert.equal(response.status, 200); const reply = await response.json(); revision++;
    assert.equal(reply.format, 'play-v1'); assert.equal(reply.state.revision, revision); assert.ok(reply.receipt);
    assert.equal(reply.tasks.stateRevision, revision); assert.equal(reply.tasks.memberId, 'one');
    const query = projection ? `&projection=${projection}&revision=${revision}` : '';
    await same(reply.tasks, `/api/tasks?memberId=one&view=play-v1${query}`, `inline ${projection ?? 'Personal'}`);
    await same(await (await request(`/api/tasks?memberId=one&view=play-v2${query}`)).json(), `/api/tasks?memberId=one&view=play-v1${query}`, `GET ${projection ?? 'Personal'}`);
  }
  await same(await (await request(`/api/tasks?memberId=two&view=play-v2&lane=duo-v1&peerFor=one&revision=${revision}`)).json(),
    `/api/tasks?memberId=two&view=play-v1&lane=duo-v1&peerFor=one&revision=${revision}`, 'Group peer');
  await same(await (await request(`/api/tasks?memberId=one&view=play-v2&projection=duo-inspection-v1&revision=${revision}`)).json(),
    `/api/tasks?memberId=one&view=play-v1&projection=duo-inspection-v1&revision=${revision}`, 'Group inspection');
  // The opt-in is exact: a task list needs a play command reply and a known compact view.
  for (const route of ['/api/command?view=play-v1&tasks=play-v3&tasksMemberId=one', '/api/command?view=play-v2&tasks=play-v2&tasksMemberId=one',
    '/api/command?view=play-v1&tasks=play-v2&tasks=play-v1&tasksMemberId=one']) {
    const refused = await request(route, { body: { expectedRevision: revision, command: note('one', 'Refused') } });
    assert.equal(refused.status, 400, route); await refused.arrayBuffer();
    assert.equal(app.store.getInfo().revision, revision, route);
  }
});

test('play-v2 requests fall back to the play-v1 bytes when the list cannot be encoded', async t => {
  const { gate, workerFactory } = gatedWorker(), shared = value => { const bytes = Buffer.from(JSON.stringify(value)), buffer = new SharedArrayBuffer(bytes.length); bytes.copy(Buffer.from(buffer)); return buffer; };
  gate.open = true;
  // A presentation that already names an encoding is not one the codec can describe.
  gate.bytes = () => ({ resultCache: { key: 'synthetic' }, playJSON: shared({ format: 'play-v1', tasks: [], presentation: { encoding: 'other', tasks: [] } }) });
  const { app, request } = await fixture(t, { taskWorkerOptions: { workerFactory } }), revision = app.store.getInfo().revision;
  const read = await (await request('/api/tasks?memberId=one&view=play-v2')).json();
  assert.equal(read.format, 'play-v1'); assert.equal(read.catalogueDigest, undefined); assert.deepEqual(read.presentation, { encoding: 'other', tasks: [] });
  const reply = await (await request('/api/command?view=play-v1&tasks=play-v2&tasksMemberId=one', { body: { expectedRevision: revision, command: note('one', 'Fallback') } })).json();
  assert.equal(reply.tasks.format, 'play-v1'); assert.equal(reply.tasks.stateRevision, revision + 1);
});

test('an inline command reply sends its wall-clock deadline to the worker; a GET sends none', async t => {
  const { gate, workerFactory } = gatedWorker(); gate.open = true;
  const { app, request } = await fixture(t, { taskWorkerOptions: { workerFactory } }), revision = app.store.getInfo().revision;
  const before = Date.now();
  const reply = await (await request('/api/command?view=play-v1&tasks=play-v2&tasksMemberId=one', { body: { expectedRevision: revision, command: note('one', 'Deadline') } })).json();
  assert.equal(reply.state.revision, revision + 1);
  const inline = gate.messages.find(message => message.memberId === 'one' && message.resultView === 'play-v1');
  assert.ok(inline, 'the inline list was evaluated');
  assert.ok(Number.isFinite(inline.playV2Deadline) && inline.playV2Deadline > before && inline.playV2Deadline <= Date.now() + 8000, 'the reply budget reaches the worker');
  await (await request('/api/tasks?memberId=two&view=play-v2')).arrayBuffer();
  const read = gate.messages.find(message => message.memberId === 'two' && message.resultView === 'play-v1');
  assert.ok(read, 'the GET list was evaluated'); assert.equal(Object.hasOwn(read, 'playV2Deadline'), false);
});

test('a task worker skips compact play-v2 work past its deadline and keeps the play-v1 list', async t => {
  const world = buildWorld(definitions);
  const worker = new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), { workerData: genericWorkerData({ definitions, world: { chunks: world.chunks, surface: world.surface }, playV2: true }) });
  t.after(() => worker.terminate());
  await new Promise(resolve => worker.once('message', resolve));
  let id = 0;
  const send = message => new Promise(resolve => { const own = ++id; const listen = reply => { if (reply.id === own) { worker.off('message', listen); resolve(reply); } };
    worker.on('message', listen); worker.postMessage({ id: own, type: 'evaluate', memberId: 'one', resultTransport: 'json-shared-v1', resultView: 'play-v1', ...message }); });
  const state = createGroupState([{ id: 'one', name: 'One', unlocked: ['12341'] }, { id: 'two', name: 'Two', unlocked: ['12342'] }]);
  const open = await send({ state, playV2Deadline: Date.now() + 60_000 }), unbounded = await send({ state: { ...state, revision: state.revision + 1 } });
  for (const reply of [open, unbounded]) { assert.equal(reply.error, undefined); assert.ok(reply.playJSON); assert.ok(reply.playV2JSON, 'compact work runs within its budget'); assert.ok(reply.playV2Digest); }
  for (const deadline of [Date.now() - 1, Date.now() + 500]) {
    const late = await send({ state: { ...state, revision: state.revision + 2 + id }, playV2Deadline: deadline });
    assert.equal(late.error, undefined); assert.ok(late.playJSON, 'the play-v1 list is still returned');
    assert.equal(late.playV2JSON, undefined, 'no compact twin past the deadline'); assert.equal(late.playV2Digest, undefined);
  }
});

test('a superseded inline task wait returns its receipt at once without tasks while the write queue stays free', async t => {
  const { gate, workerFactory } = gatedWorker();
  const { app, request } = await fixture(t, { taskWorkerOptions: { workerFactory } }), next = await actionSession(request, '50000000-0000-4000-8000-000000000002');
  const revision = app.store.getInfo().revision, ids = next();
  const waiting = request(inlineRoute('one'), { body: { ...ids, expectedRevision: revision, command: note('one', 'Waiting') } });
  while (app.store.getInfo().revision === revision || gate.evaluations === 0) await settle();
  const started = performance.now();
  const newer = await (await request('/api/command?view=play-v1', { body: { expectedRevision: revision + 1, command: note('two', 'Newer') } })).json();
  assert.equal(newer.state.revision, revision + 2);
  const superseded = await (await waiting).json();
  assert.ok(performance.now() - started < 4000, 'a newer revision releases the wait before its 8 s budget');
  assert.equal(superseded.state.revision, revision + 1); assert.equal(superseded.receipt.requestId, ids.requestId); assert.equal(Object.hasOwn(superseded, 'tasks'), false);
  gate.release();
  const read = await (await request('/api/tasks?memberId=one&view=play-v1')).json(); assert.equal(read.stateRevision, revision + 2);
});

test('an expired inline task wait returns its receipt and the following GET shares the unfinished calculation', async t => {
  const { gate, workerFactory } = gatedWorker();
  const { app, request } = await fixture(t, { taskWorkerOptions: { workerFactory }, commandTaskBudgetMs: 50 });
  const revision = app.store.getInfo().revision;
  const expired = await (await request(inlineRoute('one'), { body: { expectedRevision: revision, command: note('one', 'Expired') } })).json();
  assert.equal(expired.state.revision, revision + 1); assert.equal(Object.hasOwn(expired, 'tasks'), false);
  const evaluations = gate.evaluations; assert.ok(evaluations > 0);
  const reading = request('/api/tasks?memberId=one&view=play-v1'); await settle(); gate.release();
  const read = await (await reading).json(); assert.equal(read.stateRevision, revision + 1);
  assert.equal(gate.evaluations, evaluations, 'the GET coalesces with the inline calculation');
});

test('a handover freeze releases a waiting inline task reply before its drain deadline', async t => {
  const { gate, workerFactory } = gatedWorker();
  const { app, request } = await fixture(t, { taskWorkerOptions: { workerFactory } });
  const revision = app.store.getInfo().revision;
  const waiting = request(inlineRoute('one', 'duo-sidebar-v1'), { body: { expectedRevision: revision, command: note('one', 'Frozen') } });
  while (app.store.getInfo().revision === revision || gate.evaluations === 0) await settle();
  const started = performance.now(); await app.freeze({ requireIdle: true });
  assert.ok(performance.now() - started < 2000, 'an idle handover does not fail or wait out the optional list budget');
  const frozen = await (await waiting).json(); assert.equal(frozen.state.revision, revision + 1); assert.equal(Object.hasOwn(frozen, 'tasks'), false);
  gate.release();
});

test('expired inline task waits credit the matching fallback GET so one remaining expensive token succeeds', async t => {
  const { gate, workerFactory } = gatedWorker();
  const { app, request } = await fixture(t, { taskWorkerOptions: { workerFactory }, commandTaskBudgetMs: 50, rateLimits: { expensive: 1 } });
  const revision = app.store.getInfo().revision;
  const expired = await request(inlineRoute('one'), { body: { expectedRevision: revision, command: note('one', 'OneToken') } });
  assert.equal(expired.status, 200);
  const body = await expired.json();
  assert.equal(body.state.revision, revision + 1); assert.equal(Object.hasOwn(body, 'tasks'), false);
  const reading = request('/api/tasks?memberId=one&view=play-v1');
  await settle(); gate.release();
  const fallback = await reading;
  assert.equal(fallback.status, 200, 'matching fallback GET reuses the inline expensive-read charge');
  assert.equal((await fallback.json()).stateRevision, revision + 1);
  // A second GET has no remaining credit and hits the limiter normally.
  const second = await request('/api/tasks?memberId=one&view=play-v1');
  assert.equal(second.status, 429);
});

test('a stale catalogue digest gets play-v1 in the same reply on POST /api/command and GET /api/tasks, each charged once', async t => {
  // Two expensive tokens: one inline list and one GET. A stale compact opt-in
  // must not cost a fallback read or a play-v1 re-read on either route.
  const { app, request } = await fixture(t, { rateLimits: { expensive: 2 } }), plain = { headers: { 'Accept-Encoding': 'identity' } };
  const digest = (await (await request('/api/dataset-runtime')).json()).dataset.digest;
  const current = (await (await request(`/api/task-catalogue?digest=${digest}`)).json()).catalogueDigest, stale = 'e'.repeat(64);
  assert.notEqual(current, stale);
  const revision = app.store.getInfo().revision;
  const response = await request(`/api/command?view=play-v1&tasks=play-v2&tasksMemberId=one&tasksCatalogue=${stale}`, { body: { expectedRevision: revision, command: note('one', 'Stale') } });
  assert.equal(response.status, 200);
  const reply = splitInline(await response.text());
  assert.equal(reply.rest.state.revision, revision + 1);
  assert.equal(reply.tasks.format, 'play-v1', 'the inline list is usable play-v1, not a list the browser must drop');
  assert.equal(reply.tasks.catalogueDigest, undefined); assert.equal(reply.tasks.stateRevision, revision + 1);
  const read = await request(`/api/tasks?memberId=one&view=play-v2&catalogue=${stale}`, plain);
  assert.equal(read.status, 200, 'the GET is charged once: the inline reply did not spend its token twice');
  const text = await read.text(), value = JSON.parse(text);
  assert.equal(value.format, 'play-v1', 'the GET answers play-v1 itself; no play-v1 re-read is needed');
  assert.equal(beforeCache(text), beforeCache(reply.raw), 'the same play-v1 bytes as the inline list');
  // Both tokens are spent: exactly one charge per request.
  const third = await request(`/api/tasks?memberId=one&view=play-v2&catalogue=${current}`);
  assert.equal(third.status, 429); await third.arrayBuffer();
  // Malformed and missing digests also fall back or use the served catalogue.
  for (const query of [`&catalogue=${current.toUpperCase()}`, '&catalogue=', '&catalogue=x']) {
    const { app: other, request: otherRequest } = await fixture(t);
    await (await otherRequest(`/api/task-catalogue?digest=${digest}`)).arrayBuffer();
    const fallback = await (await otherRequest(`/api/tasks?memberId=one&view=play-v2${query}`)).json();
    assert.equal(fallback.format, query === '&catalogue=' ? 'play-v2' : 'play-v1', query); assert.ok(other);
  }
});

test('inline task budget counts from request admission so slow body delivery cannot blow the client deadline', async t => {
  let clock = 0;
  const schedulingClock = { now: () => clock, setTimeout, clearTimeout };
  const { gate, workerFactory } = gatedWorker();
  const { app, origin } = await fixture(t, { taskWorkerOptions: { workerFactory }, schedulingClock });
  const revision = app.store.getInfo().revision;
  const invite = new URL(app.inviteUrl);
  const payload = JSON.stringify({ expectedRevision: revision, command: note('one', 'SlowBody') });
  const http = await import('node:http');
  const reply = await new Promise((resolve, reject) => {
    const req = http.request(origin + inlineRoute('one'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${invite.pathname.slice('/join/'.length)}`,
        Origin: origin,
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) }));
    });
    req.on('error', reject);
    req.write(payload.slice(0, 10));
    setTimeout(() => { clock += 10500; req.end(payload.slice(10)); }, 25);
  });
  assert.equal(reply.status, 200);
  assert.equal(reply.body.state.revision, revision + 1);
  assert.equal(Object.hasOwn(reply.body, 'tasks'), false, 'exhausted admission deadline omits inline tasks immediately');
  assert.equal(gate.evaluations, 0);
});
