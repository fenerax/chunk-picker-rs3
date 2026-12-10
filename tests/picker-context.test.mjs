import test, { beforeEach } from 'node:test';
import { blockUnmockedFetch } from './helpers/block-unmocked-fetch.mjs';
import { platformResponse } from './helpers/platform-api-fixtures.mjs';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, cp, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { Gzip, gunzipSync, brotliDecompressSync } from 'node:zlib';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { createUsageRateLimit } from '../app/usage-route.mjs';
import { usageEvents } from '../app/web/usage-catalogue.mjs';
import { createPickerContext } from '../app/picker-context.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { createRuleRegistry } from '../app/core/rules.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { createRateLimits, createStreamLimits, requestContext } from '../app/security/request.mjs';
import { createRepresentation, createResponseCache } from '../app/http-response.mjs';
import { EventEmitter } from 'node:events';
import { createTaskScheduler } from '../app/tasks/scheduler.mjs';
import { beginOpenDiagnostics } from '../app/open-diagnostics.mjs';

const ROOT = path.resolve(import.meta.dirname, '..');
beforeEach(t => blockUnmockedFetch(t));
const clock = () => Date.parse('2026-10-21T12:00:00.000Z');
const taskId = 'rs3:task:context-fixture';
const clientId = '40000000-0000-4000-8000-000000000001';
const definitions = { chunks: { '12341': {}, '12342': {} }, walkableChunks: ['12341', '12342'], walkableChunksF2P: ['12341', '12342'] };
const note = text => ({ type: 'set-note', memberId: 'one', chunkId: '12341', note: text });

// The same runtime (including calculator facade and admission budgets) is passed
// to both contexts. It holds no saved state, private result cache or writer lock.
function sharedRuntime() {
  const callbacks = new Map();
  const subscribe = kind => callback => {
    if (!callbacks.has(kind)) callbacks.set(kind, new Set());
    callbacks.get(kind).add(callback);
    return () => callbacks.get(kind).delete(callback);
  };
  const worker = {
    catalogue: [], dynamicCatalogue: [], closeCalls: 0,
    supports: () => false,
    getHealth: () => ({ status: 'idle', ready: true, resident: false }), getDiagnostics: () => ({}),
    subscribe: subscribe('worker'), subscribePredictions: subscribe('prediction'), subscribeResidency: subscribe('residency'),
    setRevision() {}, supersedeDisplay() {}, cancelPrewarm() {}, resumePrewarm() {},
    cancelRankingPrewarm() {}, notePredictionUse() {}, prepareRules() {},
    peekPrediction: () => undefined,
    async evaluate(state, memberId, type) {
      await worker.beforeEvaluate?.(state, memberId, type);
      return { result: { tasks: state.tasks, marker: state.tasks[0].label, metrics: {} },
        playJSON: Buffer.from(JSON.stringify({ format: 'play-v1', tasks: state.tasks, metrics: {} })), hit: false };
    },
    async close() { worker.closeCalls++; },
  };
  const world = buildWorld(definitions);
  world.surface = new Set(['12341', '12342']);
  world.neighbors = new Map([['12341', ['12342']], ['12342', ['12341']]]);
  // The mocked calculator supplies synthetic training and drop catalogues.
  return {
    dataset: { ...selectedDataset, capabilities: { ...selectedDataset.capabilities, features: { ...selectedDataset.capabilities.features, runeMetrics: true, originalSync: true, externalNames: true, training: true, rsCatalogues: true } } }, indexedWorld: world, ruleRegistry: createRuleRegistry(),
    taskWorker: worker, taskWorkerOptions: { workerFactory() {} },
    parsedDefinitions: definitions, parsedTaskMap: {}, identityHistory: {}, sandboxCatalogue: [],
    xpChoiceCatalogue: { choices: [], byId: new Map() }, membersStartBanks: {},
    webRoot: path.join(ROOT, 'app/web'), requestContextFor: requestContext,
    limits: createRateLimits(), admitStream: createStreamLimits(), usageAdmission: createUsageRateLimit(),
    definitionCache: createRepresentation('{}'), taskCache: createRepresentation('{}'),
    staticCache: createResponseCache(), releaseReferences() {},
    appVersion: 'synthetic',
    originalSyncIntegration: {
      createOriginalSyncClient: () => ({ snapshot: async () => ({ document: {}, warnings: [], cached: false }), close() {} }),
      previewOriginalSync: state => ({ preview: { stateRevision: state.revision, marker: state.tasks[0].label } }),
    },
  };
}

async function send(context, route, { body, key, cookie, stream = false, encoding = 'identity' } = {}) {
  const bytes = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  const request = Readable.from(bytes.length ? [bytes] : []);
  Object.assign(request, { method: body === undefined ? 'GET' : 'POST', url: route,
    socket: { remoteAddress: '127.0.0.1' }, complete: true,
    headers: { host: '127.0.0.1:8788', 'accept-encoding': encoding,
      ...(cookie ? { cookie } : { authorization: `Bearer ${key ?? context.store.getAccessToken()}` }),
      ...(cookie && body !== undefined ? { origin: 'http://127.0.0.1:8788' } : {}),
      ...(body === undefined ? {} : { 'content-type': 'application/json', 'content-length': String(bytes.length) }) } });
  const chunks = [], headers = new Map();
  const response = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); done(); } });
  response.setHeader = (key, value) => headers.set(key.toLowerCase(), value);
  response.getHeader = key => headers.get(key.toLowerCase());
  response.writeHead = (status, values = {}) => {
    response.statusCode = status; response.headersSent = true;
    for (const [key, value] of Object.entries(values)) response.setHeader(key, value);
    return response;
  };
  await context.handle(request, response);
  if (!stream) assert.ok(response.writableEnded, `${route} finished`);
  const text = () => Buffer.concat(chunks).toString('utf8');
  return { status: response.statusCode, body: stream ? undefined : JSON.parse(text() || 'null'),
    headers, response, request, text, bytes: () => Buffer.concat(chunks) };
}
async function fixture(t, { runtimeOptions = {}, ...options } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'picker-context-'));
  const runtime = { ...sharedRuntime(), ...runtimeOptions }, contexts = [];
  t.after(async () => {
    await Promise.all(contexts.map(context => context.close()));
    assert.equal(runtime.taskWorker.closeCalls, 0, 'contexts do not close the shared calculator');
    await rm(root, { recursive: true, force: true });
  });
  async function open(id, extra = {}) {
    const initialState = createGroupState([{ id: 'one', name: 'Explorer', unlocked: [id === 'a' ? '12341' : '12342'], selected: [id === 'a' ? '12342' : '12341'] }]);
    initialState.tasks = [{ id: taskId, category: 'Custom', label: id }];
    initialState.legacy = { contextFixture: id };
    const context = await createPickerContext({ pickerId: id, dataDir: path.join(root, id), runtime,
      initialState, predictionPrewarm: false,
      progressSources: { clock, hiscores: { snapshot() { assert.fail('Unexpected Hiscores fallback'); } } }, ...options, ...extra });
    contexts.push(context); return context;
  }
  const a = await open('a'), b = await open('b');
  return { root, runtime, a, b, open };
}

async function command(context, command, expectedRevision = context.store.getInfo().revision, extra = {}) {
  const result = await send(context, '/api/command?view=play-v1', { body: { command, expectedRevision, ...extra } });
  assert.equal(result.status, 200, JSON.stringify(result.body)); return result.body;
}
async function viewer(context, readOnly = true) {
  const created = await send(context, '/api/invites', { body: { label: 'Synthetic invite', viewer: readOnly } });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const url = new URL(created.body.link, 'http://127.0.0.1:8788');
  // The join route is deliberately handled by the same context boundary.
  const joined = await send(context, url.pathname);
  assert.equal(joined.status, 303);
  return String(joined.headers.get('set-cookie')).split(';')[0];
}

async function calculatorFixture(t, { autoReady = true, ...options } = {}) {
  const workers = [];
  const spawned = Promise.withResolvers();
  const scheduler = await createTaskScheduler({ residency: { memoryBytes: 300, estimatedBytes: 100, maxResident: 3 }, ...options,
    calculatorMemoryUsage: worker => worker.bytes, workerFactory() {
      const worker = new EventEmitter(); worker.bytes = 100; worker.messages = [];
      worker.postMessage = message => worker.messages.push(message);
      worker.terminate = async () => { worker.emit('exit', 0); };
      workers.push(worker);
      worker.ready = () => worker.emit('message', { type: 'ready', catalogue: [] });
      if (autoReady || workers.length === 1) queueMicrotask(worker.ready);
      if (workers.length === 2) spawned.resolve(worker);
      return worker;
    } });
  t.after(() => scheduler.close());
  const taskWorker = Object.create(scheduler); taskWorker.closeCalls = 0;
  taskWorker.forPicker = id => scheduler.forPicker('p_' + (id === 'a' ? 'a' : 'b').repeat(32));
  return { scheduler, workers, taskWorker, spawned: spawned.promise };
}

test('picker A player and viewer cannot observe picker B activity through diagnostics, health or worker SSE', async t => {
  const { scheduler, workers, taskWorker } = await calculatorFixture(t);
  const { a, b } = await fixture(t, { runtimeOptions: { taskWorker } });
  const clients = [];
  for (const readOnly of [true, false]) {
    const cookie = await viewer(a, readOnly);
    const stream = await send(a, '/api/events', { cookie, stream: true });
    stream.request.on('error', () => {});
    const health = (await send(a, '/api/health', { cookie })).body;
    assert.deepEqual(health.worker, { status: 'ready', ready: true, restartRequired: false });
    const diagnostics = await send(a, '/api/diagnostics', { cookie });
    assert.equal(diagnostics.status, 403, 'aggregate diagnostics require admin access');
    clients.push({ cookie, stream, health, diagnostics: diagnostics.body, events: stream.text() });
  }
  const assertPrivate = async () => {
    for (const client of clients) {
      const diagnostics = await send(a, '/api/diagnostics', { cookie: client.cookie });
      assert.equal(diagnostics.status, 403);
      assert.deepEqual(diagnostics.body, client.diagnostics);
      assert.deepEqual((await send(a, '/api/health', { cookie: client.cookie })).body, client.health,
        'compare the entire health response, including every worker activity field');
      assert.equal(client.stream.text(), client.events, 'unrelated work must not change SSE payloads or event frequency');
    }
  };
  const before = (await send(b, '/api/diagnostics')).body;
  await send(b, '/api/state');
  const stream = await send(b, '/api/events', { stream: true });
  stream.request.on('error', () => {});
  const scope = taskWorker.forPicker('b'), state = { revision: 0, members: [{ id: 'one' }], rules: {} };
  const requests = ['active', 'queued'].map(key => scope.evaluate(state, 'one', 'evaluate', undefined, key, 'input'));
  const preview = scope.evaluate(state, 'one', 'predict', '12341', 'preview', 'input');
  const settled = Promise.allSettled([...requests, preview]);
  await nextTurn();
  const busy = (await send(b, '/api/diagnostics')).body;
  assert.ok(busy.counts.requested > before.counts.requested);
  assert.equal(busy.queue.active, 1); assert.equal(busy.queue.depth, 1);
  assert.equal(busy.calculators.active, 2); assert.equal(busy.calculators.residency.streams, 1);
  assert.ok(busy.calculators.rssBytes > before.calculators.rssBytes);
  await assertPrivate();
  // Trigger global failure/recovery announcements and memory/eviction counters.
  workers.forEach(worker => { worker.bytes = 400; });
  scope.noteActivity(); await nextTurn(); await nextTurn();
  assert.ok((await send(b, '/api/diagnostics')).body.calculators.memoryTrips > 0);
  assert.ok((await send(b, '/api/health')).body.worker.idleStops !== undefined, 'admins retain operational health');
  await assertPrivate();
  await scheduler.close(); await settled;
  for (const client of clients) client.stream.response.destroy();
  stream.response.destroy();
});

test('an affected non-admin picker receives crash, recovery and exhausted-restart health after requests settle', { timeout: 10000 }, async t => {
  const { scheduler, workers, taskWorker, spawned } = await calculatorFixture(t,
    { residency: undefined, autoReady: false, backoffMs: 1, maxRestarts: 1 });
  const { a, b } = await fixture(t, { runtimeOptions: { taskWorker } });
  const cookie = await viewer(a, false), otherCookie = await viewer(b);
  const stream = await send(a, '/api/events', { cookie, stream: true });
  stream.request.on('error', () => {}); t.after(() => stream.response.destroy());
  const workerEvents = () => stream.text().split('\n\n').filter(event => event.startsWith('event: worker\n'))
    .map(event => JSON.parse(event.slice(event.indexOf('data: ') + 6)));
  const pending = send(a, '/api/helper-drops?memberId=one', { cookie });
  while (!workers[0].messages.some(message => message.type === 'evaluate')) { t.signal.throwIfAborted(); await nextTurn(); }
  workers[0].emit('error', new Error('synthetic calculator failure'));
  assert.equal((await pending).status, 503, 'the failed request has settled');
  const restarting = { status: 'restarting', ready: false, restartRequired: false };
  assert.deepEqual((await send(a, '/api/health', { cookie })).body.worker, restarting);
  assert.deepEqual((await send(b, '/api/health', { cookie: otherCookie })).body.worker, restarting,
    'lane failure can be shared without exposing picker activity');
  const replacement = await spawned;
  assert.equal(scheduler.getHealth().status, 'starting');
  assert.deepEqual((await send(a, '/api/health', { cookie })).body.worker, restarting,
    'replacement startup must not announce ready before compilation finishes');
  replacement.ready();
  const ready = { status: 'ready', ready: true, restartRequired: false };
  assert.deepEqual((await send(a, '/api/health', { cookie })).body.worker, ready);
  assert.deepEqual(workerEvents(), [ready, restarting, ready],
    'SSE preserves the false-to-true transition used by the browser to retry a failed task load');
  replacement.emit('exit', 1);
  const exhausted = { status: 'restart-required', ready: false, restartRequired: true };
  assert.deepEqual((await send(a, '/api/health', { cookie })).body.worker, exhausted);
  assert.deepEqual(workerEvents().at(-1), exhausted);
});

test('a picker whose Preview waits on a cold calculator hears the wake and its end through worker SSE; another picker hears nothing', { timeout: 10000 }, async t => {
  const { scheduler, workers, taskWorker } = await calculatorFixture(t, { autoReady: false });
  const { a, b } = await fixture(t, { runtimeOptions: { taskWorker } });
  const cookie = await viewer(a, false), otherCookie = await viewer(b, false);
  const open = async (context, cookie) => {
    const stream = await send(context, '/api/events', { cookie, stream: true });
    stream.request.on('error', () => {}); t.after(() => stream.response.destroy());
    return () => stream.text().split('\n\n').filter(event => event.startsWith('event: worker\n')).map(event => JSON.parse(event.slice(event.indexOf('data: ') + 6)));
  };
  const events = await open(a, cookie), otherEvents = await open(b, otherCookie);
  const ready = { status: 'ready', ready: true, restartRequired: false }, waking = { ...ready, advisoryWaking: true };
  const until = async predicate => { while (!predicate()) { t.signal.throwIfAborted(); await nextTurn(); } };
  const before = otherEvents().length;
  const preview = taskWorker.forPicker('a').evaluate({ revision: 0, members: [{ id: 'one' }], rules: {} }, 'one', 'predict', '12341', 'preview', 'input');
  const settled = preview.catch(() => {});
  await until(() => workers.length === 2);
  await until(() => events().some(event => event.advisoryWaking));
  assert.deepEqual(events().at(-1), waking);
  assert.deepEqual((await send(a, '/api/health', { cookie })).body.worker, waking);
  workers[1].ready();
  await until(() => !events().at(-1).advisoryWaking);
  assert.deepEqual(events().at(-1), ready, 'the end of compilation reaches the browser without another request');
  assert.deepEqual((await send(a, '/api/health', { cookie })).body.worker, ready);
  assert.equal(otherEvents().length, before, "another picker's Preview wake is private");
  await scheduler.close(); await settled;
});

test('admin health includes picker-specific advisoryWaking alongside aggregate diagnostics and clears it on cancel', { timeout: 10000 }, async t => {
  const { scheduler, workers, taskWorker } = await calculatorFixture(t, { autoReady: false });
  const { a } = await fixture(t, { runtimeOptions: { taskWorker } });
  const stream = await send(a, '/api/events', { stream: true });
  stream.request.on('error', () => {}); t.after(() => stream.response.destroy());
  const events = () => stream.text().split('\n\n').filter(event => event.startsWith('event: worker\n')).map(event => JSON.parse(event.slice(event.indexOf('data: ') + 6)));
  const until = async predicate => { while (!predicate()) { t.signal.throwIfAborted(); await nextTurn(); } };
  const controller = new AbortController();
  const preview = taskWorker.forPicker('a').evaluate({ revision: 0, members: [{ id: 'one' }], rules: {} }, 'one', 'predict', '12341', 'preview', 'input', controller.signal);
  const settled = preview.catch(() => {});
  await until(() => workers.length === 2);
  await until(() => events().some(event => event.advisoryWaking));
  const healthDuring = (await send(a, '/api/health')).body.worker;
  assert.equal(healthDuring.advisoryWaking, true, 'admin health reports advisoryWaking');
  assert.ok(healthDuring.prediction && healthDuring.idleStops !== undefined, 'admin health retains aggregate diagnostics');
  controller.abort();
  await settled;
  await until(() => !events().at(-1).advisoryWaking);
  assert.equal((await send(a, '/api/health')).body.worker.advisoryWaking, undefined);
  await scheduler.close();
});

for (const route of ['/api/area-check?memberId=one&chunks=12342&revision=0', '/api/helper-drops?memberId=one']) {
  test(`viewer calculation leaves residency empty: ${route.split('?')[0]}`, { timeout: 10000 }, async t => {
    const { scheduler, workers, taskWorker } = await calculatorFixture(t);
    const { a } = await fixture(t, { runtimeOptions: { taskWorker } });
    const cookie = await viewer(a);
    const residency = () => scheduler.getDiagnostics().calculators.residency;
    assert.equal(residency().sessions, 0);
    const pending = send(a, route, { cookie });
    let job, worker;
    while (!job) {
      t.signal.throwIfAborted();
      await nextTurn();
      worker = workers.find(value => value.messages.some(message => ['area-check', 'evaluate'].includes(message.type)));
      job = worker?.messages.findLast(message => message.id);
    }
    assert.equal(residency().sessions, 0, 'viewer admission cannot establish writable interest');
    worker.emit('message', { id: job.id, pickerId: job.pickerId, result: { tasks: [] } });
    assert.equal((await pending).status, 200);
    assert.equal(residency().sessions, 0, 'viewer completion cannot establish writable interest');
    assert.equal(residency().streams, 0);
    await send(a, '/api/state');
    assert.equal(residency().sessions, 1, 'authenticated writable activity still establishes residency');
  });
}

test('two contexts isolate durable state, private static fields, history and undo at colliding revisions', async t => {
  const { a, b, open } = await fixture(t);
  await command(a, note('alpha')); await command(b, note('beta'));
  assert.equal(a.store.getInfo().revision, b.store.getInfo().revision);
  assert.equal((await send(a, '/api/state')).body.state.members[0].notes['12341'], 'alpha');
  assert.equal((await send(b, '/api/state')).body.state.members[0].notes['12341'], 'beta');
  assert.equal((await send(a, '/api/history')).body.history[0].command.note, 'alpha');
  assert.equal((await send(b, '/api/history')).body.history[0].command.note, 'beta');
  await command(a, { type: 'undo' });
  assert.equal(a.store.getState().members[0].notes?.['12341'], undefined);
  assert.equal(b.store.getState().members[0].notes['12341'], 'beta');
  await a.close(); await b.close();
  const reloadedA = await open('a'), reloadedB = await open('b');
  assert.equal(reloadedA.store.getState().tasks[0].label, 'a');
  assert.equal(reloadedB.store.getState().tasks[0].label, 'b');
  assert.equal(reloadedA.store.getState().legacy.contextFixture, 'a');
  assert.equal(reloadedB.store.getState().legacy.contextFixture, 'b');
  assert.equal(reloadedB.store.getUndoEligibility().canUndo, true);
});

test('identical action sessions, request IDs and receipt revisions have independent replay and acknowledgement', async t => {
  const { root, a, b, open } = await fixture(t);
  const registered = await send(a, '/api/action-session', { body: { clientId } });
  assert.equal(registered.status, 200);
  const session = registered.body;
  await a.close(); await b.close();
  await rm(path.join(root, 'b'), { recursive: true, force: true });
  // Public synthetic storage only: deliberately collide even the durable scope.
  await cp(path.join(root, 'a'), path.join(root, 'b'), { recursive: true });
  const left = await open('a'), right = await open('b');
  const requestId = `v3.${session.scope}.${session.slot}.${session.generation}.1`;
  const alpha = await command(left, note('alpha'), 0, { requestId, requestAck: 0 });
  const beta = await command(right, note('beta'), 0, { requestId, requestAck: 0 });
  assert.equal(alpha.receipt.requestId, beta.receipt.requestId);
  assert.equal((await command(left, note('alpha'), 0, { requestId, requestAck: 0 })).state.members[0].notes['12341'], 'alpha');
  const ack = await send(left, '/api/action-session', { body: { clientId, acknowledge: { ...session, sequence: 1 } } });
  assert.equal(ack.status, 200, JSON.stringify(ack.body));
  const retry = await send(left, '/api/command', { body: { command: note('alpha'), expectedRevision: 0, requestId, requestAck: 0 } });
  assert.equal(retry.body.code, 'REQUEST_ACKNOWLEDGED');
  assert.equal((await command(right, note('beta'), 0, { requestId, requestAck: 0 })).receipt.requestId, requestId);
  assert.equal(right.store.getInfo().revision, 1);
});

test('state responses, identity indexes, calculation snapshots, roll and sandbox caches stay private', async t => {
  const { a, b } = await fixture(t);
  const seen = new Set();
  for (const context of [a, b, a, b]) {
    const id = context.pickerId;
    const state = await send(context, '/api/state');
    assert.equal(state.body.state.tasks[0].label, id);
    const identity = await send(context, `/api/ids/${taskId}`);
    assert.equal(identity.status, 200, JSON.stringify(identity.body)); assert.equal(identity.body.label, id);
    const ranking = await send(context, '/api/pool-ranking?memberId=one');
    assert.equal(ranking.status, 200, JSON.stringify(ranking.body));
    const tasks = await send(context, '/api/tasks?memberId=one&view=play-v1');
    assert.equal(tasks.body.tasks[0].label, id);
    const sandbox = await send(context, '/api/sandbox/evaluate', { body: { memberId: 'one', baseRevision: 0, changes: {} } });
    assert.equal(sandbox.status, 200, JSON.stringify(sandbox.body)); assert.equal(sandbox.body.marker, id);
    assert.equal(sandbox.body.cache.poolHit, seen.has(id)); seen.add(id);
    assert.equal(sandbox.body.rollPool.eligible[0].id, id === 'a' ? '12342' : '12341');
  }
  await command(a, note('changed'));
  assert.equal((await send(b, '/api/state')).body.state.revision, 0);
  assert.equal((await send(b, `/api/ids/${taskId}`)).body.label, 'b');
  assert.equal((await send(b, '/api/tasks?memberId=one&view=play-v1')).body.tasks[0].label, 'b');
});

test('saved task bytes, ranking interests and progress previews remain local when one context closes', async t => {
  const { a, b, runtime } = await fixture(t);
  await send(a, '/api/tasks?memberId=one&view=play-v1');
  await send(b, '/api/tasks?memberId=one&view=play-v1');
  await nextTurn(); await nextTurn();
  const cookieA = await viewer(a), cookieB = await viewer(b);
  assert.equal((await send(a, '/api/tasks?memberId=one&view=play-v1', { cookie: cookieA })).body.tasks[0].label, 'a');
  assert.equal((await send(b, '/api/tasks?memberId=one&view=play-v1', { cookie: cookieB })).body.tasks[0].label, 'b');
  const interest = await send(a, '/api/pool-ranking-intent', { body: { watchId: 'same', memberId: 'one', revision: 0, visible: true } });
  assert.equal(interest.status, 200, JSON.stringify(interest.body));
  const diagA = (await send(a, '/api/diagnostics')).body, diagB = (await send(b, '/api/diagnostics')).body;
  assert.notDeepEqual(diagA.poolRanking, diagB.poolRanking);
  const previewA = await send(a, '/api/original-sync/preview', { body: {} });
  const previewB = await send(b, '/api/original-sync/preview', { body: {} });
  assert.equal(previewA.status, 404); assert.equal(previewB.status, 404);
  assert.deepEqual(previewA.body, { message: 'Not found.' });
  assert.deepEqual(previewB.body, { message: 'Not found.' });
  const wrongOriginal = await send(b, '/api/command', { body: { expectedRevision: 0,
    command: { type: 'sync-original', previewId: 'synthetic-preview', members: {} } } });
  assert.equal(wrongOriginal.status, 404);
  // A fresh plugin observation below creates a real review token without a web call.
  const key = await send(a, '/api/game-plugin/keys', { body: { memberId: 'one', label: 'Synthetic' } });
  const reported = await send(a, '/api/plugin/v1/report', { key: key.body.key, body: {
    v: 1, seq: 1, sentAt: new Date(clock()).toISOString(), world: { id: 1, beta: false },
    position: { x: 48, z: 53, floor: 0 }, skills: { ATTACK: { level: 20, xp: 4470.5 } },
  } });
  assert.equal(reported.status, 200, JSON.stringify(reported.body));
  const review = await send(a, '/api/runemetrics/preview', { body: { memberId: 'one' } });
  assert.ok(review.body.previewId, JSON.stringify(review.body));
  const wrong = await send(b, '/api/runemetrics/apply', { body: { previewId: review.body.previewId, expectedRevision: 0 } });
  assert.equal(wrong.status, 410);
  await a.close();
  assert.equal(runtime.taskWorker.closeCalls, 0);
  assert.equal((await send(b, '/api/tasks?memberId=one&view=play-v1', { cookie: cookieB })).body.tasks[0].label, 'b');
  await command(b, note('still working'));
});

test('SSE subscribers and revocations only receive events from their own context', async t => {
  const { a, b } = await fixture(t);
  const left = await send(a, '/api/events', { stream: true }), right = await send(b, '/api/events', { stream: true });
  left.request.on('error', () => {}); right.request.on('error', () => {});
  const before = right.text();
  await command(a, note('alpha'));
  assert.match(left.text(), /"revision":1/); assert.equal(right.text(), before);
  await a.close(); assert.equal(left.response.writableEnded, true); assert.equal(right.response.writableEnded, false);
  await command(b, note('beta'));
  assert.match(right.text(), /"revision":1/);
  await b.close(); assert.equal(right.response.writableEnded, true);
});

test('plugin keys, report sequencing and progress evidence stay separate', async t => {
  const { a, b, root } = await fixture(t);
  const keys = [];
  for (const context of [a, b]) keys.push((await send(context, '/api/game-plugin/keys', { body: { memberId: 'one', label: 'Synthetic' } })).body.key);
  assert.equal((await send(b, '/api/plugin/v1/status', { key: keys[0] })).status, 401);
  for (const [index, context] of [a, b].entries()) {
    const response = await send(context, '/api/plugin/v1/report', { key: keys[index], body: {
      v: 1, seq: 7, sentAt: new Date(clock()).toISOString(), world: { id: 1, beta: false }, position: { x: 48 + index, z: 53, floor: 0 },
      skills: { ATTACK: { level: 20 + index, xp: index ? 5018 : 4470.5 } },
    } });
    assert.equal(response.status, 200, JSON.stringify(response.body));
  }
  const reviewA = (await send(a, '/api/game-plugin/review?memberId=one')).body;
  const reviewB = (await send(b, '/api/game-plugin/review?memberId=one')).body;
  assert.notDeepEqual(reviewA, reviewB);
  const snapshotB = JSON.stringify(reviewB);
  await a.close();
  assert.equal(JSON.stringify((await send(b, '/api/game-plugin/review?memberId=one')).body), snapshotB);
  assert.equal((await send(b, '/api/plugin/v1/status', { key: keys[1] })).status, 200);
  // Sidecars are independently scoped even when both member keys are identical.
  assert.notEqual(await readFile(path.join(root, 'a', 'plugin-keys.json'), 'utf8'), await readFile(path.join(root, 'b', 'plugin-keys.json'), 'utf8'));
});

test('backup status sidecars use independent namespaces while legacy keeps its existing sibling layout', async t => {
  const { a, b, root, open } = await fixture(t);
  const legacy = await open('legacy');
  const record = { lastRunAt: '2026-10-21T12:00:00.000Z', lastSuccessAt: '2026-10-21T12:00:00.000Z', result: 'success', byteSize: 123 };
  await writeFile(path.join(root, 'a', 'backup-status.json'), JSON.stringify(record));
  const left = await send(a, '/api/backup-status'), right = await send(b, '/api/backup-status');
  assert.equal(left.body.byteSize, 123); assert.equal(right.body.byteSize, null);
  await writeFile(path.join(root, 'backup-status.json'), JSON.stringify({ ...record, byteSize: 456 }));
  assert.equal((await send(legacy, '/api/backup-status')).body.byteSize, 456);
  assert.equal((await send(a, '/api/backup-status')).body.byteSize, 123);
});

test('close drains an accepted write durably, refuses later work and leaves the other context writing', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { a, b, root, open } = await fixture(t, { beforeCommit: async ({ state }) => {
    if (state.members[0].notes?.['12341'] === 'held') { entered.resolve(); await release.promise; }
  } });
  t.after(() => release.resolve());
  const accepted = command(a, note('held'));
  await entered.promise;
  const queued = send(a, '/api/command', { body: { command: note('queued'), expectedRevision: 1 } });
  await nextTurn();
  const directStore = a.store;
  const closing = a.close(); let finished = false; closing.then(() => { finished = true; });
  await assert.rejects(directStore.command(note('late direct'), 1), /The store is closed/);
  await nextTurn(); assert.equal(finished, false);
  assert.equal((await readdir(path.join(root, 'a'))).includes('store.lock'), true);
  await command(b, note('concurrent'));
  release.resolve(); await accepted;
  const queuedResult = await queued;
  assert.equal(queuedResult.status, 503, 'queued work is explicitly refused before shutdown, never silently lost');
  await closing;
  assert.equal((await readdir(path.join(root, 'a'))).includes('store.lock'), false);
  const refused = await send(a, '/api/command', { key: 'closed', body: { command: note('late'), expectedRevision: 1 } });
  assert.equal(refused.status, 503);
  const reopened = await open('a'); assert.equal(reopened.store.getState().members[0].notes['12341'], 'held');
  await command(b, note('after close'));
});

test('close waits for its in-flight calculator result without closing the shared runtime or B jobs', async t => {
  const { a, b, runtime } = await fixture(t);
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  runtime.taskWorker.beforeEvaluate = async state => {
    if (state.tasks[0].label === 'a') { entered.resolve(); await release.promise; }
  };
  const job = send(a, '/api/tasks?memberId=one&view=play-v1');
  await entered.promise;
  const closing = a.close(); let finished = false; closing.then(() => { finished = true; });
  await nextTurn(); assert.equal(finished, false);
  assert.equal((await send(b, '/api/tasks?memberId=one&view=play-v1')).body.tasks[0].label, 'b');
  release.resolve(); assert.equal((await job).status, 200); await closing;
  assert.equal(runtime.taskWorker.closeCalls, 0);
  assert.equal((await send(b, '/api/tasks?memberId=one&view=play-v1')).body.tasks[0].label, 'b');
});

test('plugin upload fragments, durable achievement evidence and item snapshots are per context', async t => {
  const initialState = createGroupState([{ id: 'one', name: 'Explorer', unlocked: ['12341'] }]);
  initialState.tasks = [{ id: 'diary:one', category: 'Diary', label: '~|Synthetic Achievements#Easy|~ First Task' }];
  const { a, b, root } = await fixture(t, { initialState });
  const keys = [];
  for (const context of [a, b]) keys.push((await send(context, '/api/game-plugin/keys', { body: { memberId: 'one', label: 'Synthetic' } })).body.key);
  const report = (seq, achievements) => ({ v: 1, seq, sentAt: new Date(clock()).toISOString(),
    world: { id: 1, beta: false }, position: { x: 48, z: 53, floor: 0 }, achievements });
  const snapshot = '0123456789abcdef';
  const first = await send(a, '/api/plugin/v1/report', { key: keys[0], body: report(1, { snapshot, part: 1, parts: 2, complete: [[1, 'First Task', 0, 0]] }) });
  assert.equal(first.status, 200); assert.equal(first.body.achievements.received, 1);
  assert.equal((await send(b, '/api/plugin/v1/status', { key: keys[1] })).body.achievements, null);
  const second = await send(b, '/api/plugin/v1/report', { key: keys[1], body: report(1, { snapshot, part: 1, parts: 1, complete: [[2, 'First Task', 0, 0]] }) });
  assert.equal(second.status, 200); assert.equal(second.body.achievements.received, 1);
  const finished = await send(a, '/api/plugin/v1/report', { key: keys[0], body: report(2, { snapshot, part: 2, parts: 2, complete: [] }) });
  assert.equal(finished.status, 200);
  assert.equal(a.store.getInfo().revision, 1); assert.equal(b.store.getInfo().revision, 1);
  const item = await send(a, '/api/plugin/v1/report', { key: keys[0], body: {
    ...report(3), items: { snapshot, worn: [], backpack: [[0, 1205, 1, 'Bronze dagger']], journal: { id: snapshot, events: [] } },
  } });
  assert.equal(item.status, 200, JSON.stringify(item.body));
  assert.equal((await send(b, '/api/plugin/v1/status', { key: keys[1] })).body.items, null);
  await a.close(); await b.close();
  const left = JSON.parse(await readFile(path.join(root, 'a', 'plugin-achievements.json'), 'utf8'));
  const right = JSON.parse(await readFile(path.join(root, 'b', 'plugin-achievements.json'), 'utf8'));
  assert.deepEqual(left.players.one.handled, [1]); assert.deepEqual(right.players.one.handled, [2]);
  const items = JSON.parse(await readFile(path.join(root, 'a', 'plugin-items.json'), 'utf8'));
  assert.equal(items.players.one.items['1205'].name, 'Bronze dagger');
  assert.equal((await readdir(path.join(root, 'b'))).includes('plugin-items.json'), false);
});

test('revoking an invitation closes only that context stream and refuses its further reads', async t => {
  const { a, b } = await fixture(t);
  const created = await send(a, '/api/invites', { body: { label: 'Observer', viewer: true } });
  const joined = await send(a, new URL(created.body.link, 'http://127.0.0.1:8788').pathname);
  const cookie = String(joined.headers.get('set-cookie')).split(';')[0];
  const left = await send(a, '/api/events', { cookie, stream: true });
  const right = await send(b, '/api/events', { stream: true });
  const result = await send(a, `/api/invites/${created.body.invite.id}/revoke`, { body: {} });
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.equal(left.response.writableEnded, true); assert.equal(right.response.writableEnded, false);
  assert.equal((await send(a, '/api/state', { cookie })).status, 401);
  await command(b, note('independent')); assert.match(right.text(), /"revision":1/);
});

test('the extracted HTTP dispatcher retains explicit permission decisions for all API routes', async () => {
  const source = await readFile(new URL('../app/picker-context.mjs', import.meta.url), 'utf8');
  const { apiPermission } = await import('../app/picker-context-http.mjs');
  const { isImportRoute } = await import('../app/backup-transfer.mjs');
  for (const method of ['GET', 'HEAD']) assert.equal(apiPermission(method, '/api/diagnostics'), 'admin');
  const reads = source.slice(source.indexOf("if (request.method === 'GET' || request.method === 'HEAD')"), source.indexOf("} else if (request.method === 'POST')"));
  const writes = source.slice(source.indexOf("} else if (request.method === 'POST')"), source.indexOf("throw httpError(404, 'API route not found.');"));
  for (const [method, section] of [['GET', reads], ['POST', writes]]) {
    const routes = [...section.matchAll(/route === '(\/api\/[^']+)'/g)].map(match => match[1]);
    if (method === 'POST') {
      // Transfers share one dispatcher after parsing moved into the worker.
      assert.match(section, /if \(isImportRoute\(route\)\)/);
      for (const prefix of ['/api/restore', '/api/import', '/api/member-restore']) {
        for (const suffix of ['', '/preview']) {
          const route = prefix + suffix;
          assert.equal(isImportRoute(route), true);
          assert.equal(apiPermission(method, route), prefix === '/api/member-restore' ? 'write' : 'admin');
          routes.push(route);
        }
      }
    }
    assert.ok(routes.length > 25, `${method} dispatcher was found`);
    for (const route of routes) assert.ok(apiPermission(method, route), `${method} ${route} has a permission`);
  }
});

test('close drains borrowed warm queues without cancelling jobs or stopping the other picker', async t => {
  const { a, b, runtime } = await fixture(t);
  let active = 1;
  runtime.taskWorker.getDiagnostics = () => ({ predictionLane: { queue: { active } } });
  t.after(() => { active = 0; });
  const closing = a.close(); let finished = false; closing.then(() => { finished = true; });
  await nextTurn(); assert.equal(finished, false);
  await command(b, note('while warming'));
  active = 0; await closing;
  assert.equal(runtime.taskWorker.closeCalls, 0);
  await command(b, note('after warming'));
});


test('direct store writes accepted before close remain durable while new direct admission is refused', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers();
  const { a, b, open } = await fixture(t, { beforeCommit: async ({ state }) => {
    if (state.members[0].notes?.['12341'] === 'first direct') { entered.resolve(); await release.promise; }
  } });
  t.after(() => release.resolve());
  const store = a.store;
  const first = store.command(note('first direct'), 0);
  await entered.promise;
  const queued = store.command(note('second direct'), 1);
  const closing = a.close();
  await assert.rejects(store.command(note('late direct'), 2), /The store is closed/);
  await command(b, note('independent write'));
  release.resolve(); await first; await queued; await closing;
  const reopened = await open('a');
  assert.equal(reopened.store.getInfo().revision, 2);
  assert.equal(reopened.store.getState().members[0].notes['12341'], 'second direct');
});

test('usage shares one global admission budget while both contexts retain independent sidecars', async t => {
  const admission = createUsageRateLimit({ now: clock, global: 2, perIdentity: 10 });
  const { a, b, root } = await fixture(t, { now: clock, runtimeOptions: { usageAdmission: admission } });
  const body = { counts: [{ id: usageEvents[0].id, actor: 'one', device: 'desktop', day: '2026-10-21', count: 1 }] };
  assert.equal((await send(a, '/api/usage', { body })).status, 200);
  assert.equal((await send(b, '/api/usage', { body })).status, 200);
  for (const context of [a, b]) {
    const limited = await send(context, '/api/usage', { body });
    assert.equal(limited.status, 429);
    assert.equal(limited.body.message, 'Please try usage counts again later.');
    assert.equal(limited.headers.get('retry-after'), 60);
  }
  for (const id of ['a', 'b']) {
    const disk = JSON.parse(await readFile(path.join(root, id, 'usage.json'), 'utf8'));
    assert.equal(disk.counts.length, 1); assert.equal(disk.counts[0].count, 1);
  }
  await a.close();
  assert.equal((await send(b, '/api/usage', { body })).status, 429, 'closing A cannot renew the shared budget');
});


test('G15 provider caches and previews isolate identical member/name bindings and close independently', async t => {
  let calls = 0;
  const { a, b } = await fixture(t, { runeMetrics: { fetchImpl: async url => {
    calls++;
    return platformResponse(url);
  } } });
  for (const context of [a, b]) {
    const created = await send(context, '/api/invites', { body: { label: 'Synthetic player', memberId: 'one' } });
    assert.equal(created.status, 201);
    const joined = await send(context, new URL(created.body.link, 'http://127.0.0.1:8788').pathname);
    assert.equal(joined.status, 303);
    const renamed = await send(context, '/api/command', { cookie: String(joined.headers.get('set-cookie')).split(';')[0],
      body: { command: { type: 'set-runescape-name', memberId: 'one', name: 'Player x' }, expectedRevision: context.store.getInfo().revision } });
    assert.equal(renamed.status, 200, JSON.stringify(renamed.body));
  }
  const left = await send(a, '/api/runemetrics/preview', { body: { memberId: 'one' } });
  const right = await send(b, '/api/runemetrics/preview', { body: { memberId: 'one' } });
  assert.equal(left.status, 200); assert.equal(right.status, 200);
  assert.ok(left.body.previewId); assert.ok(right.body.previewId);
  assert.equal(left.body.cached, false); assert.equal(right.body.cached, false);
  assert.equal(calls, 4, 'both contexts independently fetch the paired web snapshot');
  const wrong = await send(b, '/api/runemetrics/apply', { body: { previewId: left.body.previewId, expectedRevision: b.store.getInfo().revision } });
  assert.equal(wrong.status, 410);
  await a.close();
  const cached = await send(b, '/api/runemetrics/preview', { body: { memberId: 'one' } });
  assert.equal(cached.status, 200); assert.equal(cached.body.cached, true);
  assert.equal(calls, 4, 'closing one context preserves the other provider cache');
  const applied = await send(b, '/api/runemetrics/apply', { body: { previewId: right.body.previewId, expectedRevision: b.store.getInfo().revision } });
  assert.equal(applied.status, 200);
  // Saved as official-api so the live release can still load it after a rollback.
  assert.equal(applied.body.state.members[0].skillProgress.Attack.source, 'official-api');
});

test('owned readiness can defer the play body while retaining variant preparation and current authenticated state', async t => {
  const timing={},eagerTiming={};
  const {a,open,runtime}=await fixture(t,{prepareStateResponse:false,startupTimingMs:timing,
    runtimeOptions:{taskWorkerOptions:{workerFactory(){},serializedStateInput:true}}});
  let variants=0;runtime.taskWorker.prepareRules=async()=>{variants++;};
  await a.prepare();assert.equal(variants,1);assert.equal(Object.hasOwn(timing,'stateResponseMs'),false);
  await command(a,note('after readiness'));
  // The browser loads the compact play view; check that format, not the full state.
  const lazy=await send(a,'/api/state?view=play-v1');assert.equal(lazy.status,200);assert.equal(lazy.body.format,'play-v1');
  assert.equal(lazy.body.state.revision,1);
  assert.equal(lazy.body.state.members[0].notes['12341'],'after readiness');
  await a.close();const eager=await open('a',{prepareStateResponse:true,startupTimingMs:eagerTiming});await eager.prepare();
  assert.ok(Number.isFinite(eagerTiming.stateResponseMs));assert.equal(variants,2);
  // Deferred and eager preparation serve the same complete play envelope.
  const ready=await send(eager,'/api/state?view=play-v1');assert.equal(ready.status,200);assert.equal(ready.body.format,'play-v1');assert.deepEqual(ready.body,lazy.body);
});

test('held optional rule preparation preserves reads and writes, and close retains its writer lock through a preparation failure', async t => {
  const release = Promise.withResolvers(), entered = Promise.withResolvers(), cancelled = Promise.withResolvers(), rows = [];
  // Register release before the fixture's cleanup, including assertion failures.
  t.after(() => release.resolve());
  const { b, open, root, runtime } = await fixture(t, {
    runtimeOptions: { taskWorkerOptions: { workerFactory() {}, serializedStateInput: true } },
  });
  const diagnostic = beginOpenDiagnostics(row => rows.push(row), 'c');
  const c = await open('c', { prepareStateResponse: false, openDiagnostics: diagnostic });
  diagnostic.finish('completed');
  runtime.taskWorker.prepareRules = () => { entered.resolve(); return release.promise; };
  runtime.taskWorker.cancelPicker = () => cancelled.resolve();
  const preparing = c.prepare(); await entered.promise;
  await command(c, note('during preparation'));
  assert.equal((await send(c, '/api/state?view=play-v1')).status, 200);
  const store = c.store, closing = c.close(); await cancelled.promise;
  await assert.rejects(store.command(note('late'), 1), /The store is closed/);
  assert.equal((await readdir(path.join(root, 'c'))).includes('store.lock'), true);
  await command(b, note('another picker still writes'));
  release.reject(null); // Even a non-Error optional rejection must preserve close/save recovery.
  await preparing; await closing;
  assert.equal((await readdir(path.join(root, 'c'))).includes('store.lock'), false);
  const reopened = await open('c');
  assert.equal(reopened.store.getState().members[0].notes['12341'], 'during preparation');
  assert.deepEqual(rows.map(row => [row.phase, row.status]), [['factory', 'completed'], ['prepare', 'prepare-failed'], ['close', 'closed']]);
  assert.equal(new Set(rows.map(row => row.openId)).size, 1);
  assert.equal(rows[1].reason, 'Error');
  for (const [row, fields] of [[rows[0], ['factoryMs']], [rows[1], ['prepareMs', 'rulePrepMs']],
    [rows[2], ['closeMs', 'closeStoreMs', 'closeStoreDrainMs', 'closeRequestsMs', 'closeMutationsMs', 'closePreparationMs', 'closeSidecarsMs', 'closeJobsMs']]]) {
    for (const field of fields) assert.equal(typeof row.timingMs[field], 'number', field);
  }
});

// These calls enter the real authenticated picker route, with controllable
// sockets. The snapshot substitute contains only synthetic oversized JSON.
async function gzipFixture(t, options) {
  const previous = process.env.RS3_FULL_STATE_GZIP_PARTS;
  process.env.RS3_FULL_STATE_GZIP_PARTS = '1';
  try { return await fixture(t, options); }
  finally { if (previous === undefined) delete process.env.RS3_FULL_STATE_GZIP_PARTS; else process.env.RS3_FULL_STATE_GZIP_PARTS = previous; }
}
function oversizedSnapshots(context, { beforeSnapshot, payload = 'Z'.repeat(49 * 1024 * 1024) } = {}) {
  const original = context.store.getStateSnapshot;
  let calls = 0;
  context.store.getStateSnapshot = async options => {
    calls++;
    await beforeSnapshot?.(calls);
    const saved = await original(options);
    return { revision: saved.revision, pools: saved.pools,
      stateJSONParts: [...saved.stateJSONParts.slice(0, -1), ',"payload":"', payload, '"}'],
      get stateJSON() { throw new Error('oversized state joined'); } };
  };
  return () => calls;
}
function gzipCall(context, { method = 'GET', headers: extraHeaders = {}, onWrite, onHeaders } = {}) {
  const request = Readable.from([]);
  Object.assign(request, { method, url: '/api/state', complete: true, socket: { remoteAddress: '127.0.0.1' },
    headers: { host: '127.0.0.1:8788', authorization: `Bearer ${context.store.getAccessToken()}`, 'accept-encoding': 'gzip, identity;q=0', ...extraHeaders } });
  const chunks = [], headers = new Map();
  const response = new Writable({ write(chunk, _encoding, done) { chunks.push(Buffer.from(chunk)); if (onWrite) onWrite(done); else done(); } });
  response.setHeader = (key, value) => headers.set(key.toLowerCase(), value);
  response.getHeader = key => headers.get(key.toLowerCase());
  response.writeHead = (status, values = {}) => {
    response.statusCode = status; response.headersSent = true;
    for (const [key, value] of Object.entries(values)) response.setHeader(key, value);
    onHeaders?.(response); return response;
  };
  const done = context.handle(request, response);
  const body = async () => {
    await done;
    const { gunzipSync } = await import('node:zlib');
    const bytes = Buffer.concat(chunks);
    return JSON.parse((headers.get('content-encoding') === 'gzip' ? gunzipSync(bytes) : bytes).toString());
  };
  return { done, body, response, headers, chunks };
}
function holdCompression(t) {
  const started = Promise.withResolvers(), transform = Gzip.prototype._transform;
  let resume;
  // Observing the first input chunk does not keep compression admission held.
  // Withhold its transform callback until the test releases it (or it closes).
  t.mock.method(Gzip.prototype, '_transform', function(chunk, encoding, done) {
    resume = () => {
      if (!resume) return;
      resume = undefined;
      this.off('close', release);
      if (this.destroyed) done(); else transform.call(this, chunk, encoding, done);
    };
    this.once('close', release);
    started.resolve();
  }, { times: 1 });
  function release() { resume?.(); }
  t.after(release);
  return { started: started.promise, release };
}

test('oversized route coalesces callers and keeps one captured revision through concurrent commits', { timeout: 10000 }, async t => {
  const compression = holdCompression(t);
  const { a } = await gzipFixture(t), captures = oversizedSnapshots(a);
  const first = gzipCall(a);
  await compression.started;
  const joined = Promise.withResolvers(), getInfo = a.store.getInfo;
  t.mock.method(a.store, 'getInfo', function(...args) {
    const info = getInfo.apply(this, args);
    joined.resolve(info.revision); return info;
  }, { times: 1 });
  const second = gzipCall(a);
  // The state route enters the shared build synchronously after reading info.
  // Wait for that boundary before changing the revision it joins.
  assert.equal(await joined.promise, 0);
  await command(a, note('commit during compression'));
  const busy = gzipCall(a); await busy.done;
  assert.equal(busy.response.statusCode, 503); assert.equal(busy.headers.get('retry-after'), 1);
  compression.release();
  const [left, right] = await Promise.all([first.body(), second.body()]);
  assert.equal(captures(), 1); assert.equal(left.state.revision, 0); assert.equal(left.store.revision, 0);
  assert.deepEqual(left.pools, right.pools); assert.equal(first.headers.get('etag'), second.headers.get('etag'));
  assert.equal(left.state.members[0].notes?.['12341'], undefined);
  const next = await gzipCall(a).body();
  assert.equal(next.state.revision, 1); assert.equal(next.store.revision, 1);
  assert.equal(next.state.members[0].notes['12341'], 'commit during compression');
  assert.equal(captures(), 2);
  const cached = gzipCall(a, { method: 'HEAD' }); await cached.done;
  assert.equal(cached.response.statusCode, 200); assert.equal(cached.chunks.length, 0); assert.equal(captures(), 2);
});

test('oversized route admits a new revision when compression finishes before a held commit', async t => {
  const compression = holdCompression(t), entered = Promise.withResolvers(), release = Promise.withResolvers();
  t.after(() => release.resolve());
  const { a } = await gzipFixture(t, { beforeCommit: async () => { entered.resolve(); await release.promise; } });
  const captures = oversizedSnapshots(a);
  const first = gzipCall(a); await compression.started;
  const committing = command(a, note('commit after compression'));
  await entered.promise;
  // Force the ordering that the coalescing test used to leave to machine speed:
  // its awaited durable command can finish after compression releases admission.
  compression.release(); await first.done;
  assert.equal(first.response.statusCode, 200); assert.equal(a.store.getInfo().revision, 0);
  release.resolve(); await committing;
  const next = gzipCall(a); await next.done;
  assert.equal(next.response.statusCode, 200); assert.equal(captures(), 2);
  assert.equal(a.store.getInfo().revision, 1);
  assert.notEqual(first.headers.get('etag'), next.headers.get('etag'));
});

test('oversized route retries pool-preparation revision races and failed builds', { timeout: 10000 }, async t => {
  const { a } = await gzipFixture(t), entered = Promise.withResolvers(), release = Promise.withResolvers();
  let injected = true;
  const captures = oversizedSnapshots(a, { async beforeSnapshot(count) {
    if (count === 1) { entered.resolve(); await release.promise; }
    if (count === 3 && injected) { injected = false; throw new Error('injected snapshot failure'); }
  } });
  const first = gzipCall(a); await entered.promise;
  await command(a, note('pool preparation commit')); release.resolve();
  const result = await first.body();
  assert.equal(result.state.revision, 1); assert.equal(result.store.revision, 1); assert.equal(captures(), 2);
  await command(a, note('another revision'));
  const failed = gzipCall(a); await failed.done; assert.equal(failed.response.statusCode, 500);
  const retry = await gzipCall(a).body(); assert.equal(retry.store.revision, 2); assert.equal(captures(), 4);
});

test('separate pickers share bounded gzip admission without sharing bytes or validators', async t => {
  const compression = holdCompression(t);
  const { a, b } = await gzipFixture(t);
  oversizedSnapshots(a); oversizedSnapshots(b);
  const first = gzipCall(a); await compression.started;
  const busy = gzipCall(b); await busy.done; assert.equal(busy.response.statusCode, 503);
  compression.release();
  const left = await first.body(), second = gzipCall(b), right = await second.body();
  assert.equal(left.state.tasks[0].label, 'a'); assert.equal(right.state.tasks[0].label, 'b');
  assert.notEqual(first.headers.get('etag'), second.headers.get('etag'));
  for (const context of [a, b]) {
    const cached = gzipCall(context, { method: 'HEAD' }); await cached.done;
    assert.equal(cached.response.statusCode, 200);
  }
});

test('oversized-route close after collection and during send releases finish waits', { timeout: 10000 }, async t => {
  const { a } = await gzipFixture(t); oversizedSnapshots(a);
  const afterCollection = gzipCall(a, { onHeaders(response) { response.destroy(); } });
  await afterCollection.done;
  const writing = Promise.withResolvers();
  const duringSend = gzipCall(a, { onWrite() { writing.resolve(); } });
  await writing.promise; duringSend.response.destroy(); await duringSend.done;
  assert.equal(duringSend.response.writableFinished, false, 'close settled without finish');
  const retry = gzipCall(a, { method: 'HEAD' }); await retry.done; assert.equal(retry.response.statusCode, 200);
});

test('picker shutdown cancels an oversized gzip build and drains its route', async t => {
  const compression = holdCompression(t);
  const { a } = await gzipFixture(t); oversizedSnapshots(a);
  const pending = gzipCall(a); await compression.started;
  await a.close(); await pending.done;
  assert.equal(pending.response.destroyed, true);
});

test('slow oversized sends retain a separate bounded budget across revision cache eviction', { timeout: 15000 }, async t => {
  const { a } = await gzipFixture(t);
  const { randomBytes } = await import('node:crypto');
  const payload = randomBytes(26 * 1024 * 1024).toString('base64') + 'Z'.repeat(16 * 1024 * 1024);
  const captures = oversizedSnapshots(a, { payload }), writing = Promise.withResolvers();
  const first = gzipCall(a, { onWrite() { writing.resolve(); } }); await writing.promise;
  assert.ok(first.headers.get('content-length') > 24 * 1024 * 1024);
  await command(a, note('next revision while first socket is slow'));
  const second = gzipCall(a); await second.done;
  assert.equal(second.response.statusCode, 503); assert.equal(second.headers.get('retry-after'), 1);
  assert.equal(captures(), 2);
  first.response.destroy(); await first.done;
  const retry = gzipCall(a, { method: 'HEAD' }); await retry.done;
  assert.equal(retry.response.statusCode, 200); assert.equal(captures(), 2, 'retry uses compressed-only cached bytes after the slow sender releases');
});

test('picker close destroys stalled full-state sends before draining requests', { timeout: 10000 }, async t => {
  const { a, b } = await gzipFixture(t); oversizedSnapshots(a);
  const writing = Promise.withResolvers();
  const first = gzipCall(a, { onWrite() { writing.resolve(); } }); await writing.promise;
  const closing = a.close();
  try { assert.equal(first.response.destroyed, true, 'read response cannot hold picker shutdown open'); }
  finally { first.response.destroy(); await closing; await first.done; }
  const other = gzipCall(b, { method: 'HEAD' }); await other.done;
  assert.equal(other.response.statusCode, 200);
});

test('only writable player activity retains calculators and an SSE lease ends with its response', async t => {
  const { a, runtime } = await fixture(t);
  let requests = 0, opened = 0, released = 0;
  runtime.taskWorker.noteActivity = () => { requests++; };
  runtime.taskWorker.openSession = () => { opened++; return () => { released++; }; };
  assert.equal((await send(a, '/api/state?view=play-v1')).status, 200);
  assert.equal(requests, 1);
  const cookie = await viewer(a);
  await send(a, '/api/state?view=play-v1', { cookie });
  await send(a, '/api/diagnostics');
  assert.equal((await send(a, '/api/state', { key: 'invalid' })).status, 401);
  assert.equal(requests, 1, 'viewer, monitoring and refused requests do not extend residency');
  const readOnly = await send(a, '/api/events', { cookie, stream: true });
  assert.equal(opened, 0); readOnly.response.end();
  const player = await send(a, '/api/events', { stream: true });
  assert.equal(opened, 1); assert.equal(released, 0);
  player.response.destroy(); await nextTurn();
  assert.equal(released, 1);
});

test('inline-task command replies prefer fast gzip only when accepted; other command replies keep negotiation', async t => {
  const { PLAY_V2_DIGEST } = await import('../app/play-v2-fields.mjs');
  const { a, runtime } = await fixture(t);
  const catalogueDigest = 'e'.repeat(64), play = Buffer.from(JSON.stringify({ format: 'play-v1', tasks: [], presentation: { tasks: [], completedTasks: [] } }));
  const compact = Buffer.from(JSON.stringify({ format: 'play-v2', catalogueDigest, tasks: { runs: [] }, presentation: { tasks: [], completedTasks: [] } }));
  runtime.taskWorker.evaluate = async () => ({ hit: true, evaluationMs: 0, timingMs: {}, cancelled: false, resultCache: { unlockPredictionHit: true },
    [PLAY_V2_DIGEST]: catalogueDigest, playJSON: play, duoJSON: play, duoSidebarJSON: play, playV2JSON: compact, duoV2JSON: compact, duoSidebarV2JSON: compact });
  const inline = `/api/command?view=play-v1&tasks=play-v2&tasksMemberId=one&tasksCatalogue=${catalogueDigest}`;
  const command = async (route, encoding, text) => send(a, route, { encoding, stream: true,
    body: { expectedRevision: a.store.getInfo().revision, command: note(text) } });
  const decode = (reply, encoding) => JSON.parse((encoding === 'gzip' ? gunzipSync : encoding === 'br' ? brotliDecompressSync : value => value)(reply.bytes()).toString('utf8'));
  for (const [accept, encoding, route] of [['br, gzip', 'gzip', inline], ['gzip', 'gzip', inline], ['br', 'br', inline], ['br, gzip;q=0', 'br', inline],
    ['identity', 'identity', inline], ['br, gzip', 'br', '/api/command?view=play-v1']]) {
    const reply = await command(route, accept, `Encoding ${accept} ${route.length}`);
    assert.equal(reply.status, 200, accept);
    assert.equal(reply.headers.get('content-encoding'), encoding === 'identity' ? undefined : encoding, `${accept} ${route}`);
    assert.equal(reply.headers.get('vary'), 'Accept-Encoding'); assert.equal(reply.headers.get('cache-control'), 'private, no-store');
    const body = decode(reply, encoding);
    assert.equal(body.state.revision, a.store.getInfo().revision);
    if (route === inline) assert.equal(body.tasks.format, 'play-v2');
    else assert.equal(body.tasks, undefined);
  }
  const refused = await command(inline, 'gzip;q=0, identity;q=0', 'Refused encoding');
  assert.equal(refused.status, 406); assert.equal(refused.headers.get('vary'), 'Accept-Encoding');
});

test('reused lazy task lists never invoke sync getters on inline POST /api/command, GET /api/tasks, or background retention', async t => {
  const { PLAY_V2_DIGEST } = await import('../app/play-v2-fields.mjs');
  const { a, runtime } = await fixture(t);
  const catalogueDigest = 'e'.repeat(64);
  const playBuf = Buffer.from(JSON.stringify({ format: 'play-v1', tasks: [], presentation: { tasks: [], completedTasks: [] } }));
  const sidebarBuf = Buffer.from(JSON.stringify({ format: 'play-v1', tasks: [], presentation: { tasks: [], completedTasks: [] }, sidebar: true }));
  const compactBuf = Buffer.from(JSON.stringify({ format: 'play-v2', catalogueDigest, tasks: { runs: [] }, presentation: { tasks: [], completedTasks: [] } }));
  let syncReadsBeforeLoad = 0;
  const makeLazyReuse = () => {
    const buffers = { playJSON: playBuf, duoJSON: playBuf, duoSidebarJSON: sidebarBuf, playV2JSON: compactBuf, duoV2JSON: compactBuf, duoSidebarV2JSON: compactBuf };
    const loaded = new Set();
    const obj = { hit: true, evaluationMs: 0, timingMs: {}, cancelled: false, resultCache: { unlockPredictionHit: true }, [PLAY_V2_DIGEST]: catalogueDigest };
    for (const [key, buf] of Object.entries(buffers)) {
      Object.defineProperty(obj, key, {
        enumerable: true,
        get() {
          if (!loaded.has(key)) syncReadsBeforeLoad++;
          return buf;
        },
      });
    }
    Object.defineProperty(obj, 'loadPlayJSON', {
      value: async key => { await Promise.resolve(); loaded.add(key); return buffers[key]; },
    });
    return obj;
  };
  runtime.taskWorker.evaluate = async () => makeLazyReuse();
  const rev = a.store.getInfo().revision;
  const postRes = await send(a, `/api/command?view=play-v1&tasks=play-v2&tasksMemberId=one&tasksProjection=duo-sidebar-v1&tasksCatalogue=${catalogueDigest}`, {
    body: { expectedRevision: rev, command: note('LazyInline') },
  });
  assert.equal(postRes.status, 200);
  assert.equal(postRes.body.tasks.format, 'play-v2');
  const getRes = await send(a, `/api/tasks?memberId=one&view=play-v2&catalogue=${catalogueDigest}`);
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.format, 'play-v2');
  await nextTurn(); await nextTurn();
  assert.equal(syncReadsBeforeLoad, 0, 'lazy getters must never fire before loadPlayJSON resolves');
});
