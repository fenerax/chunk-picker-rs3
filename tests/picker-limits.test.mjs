import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable, Writable } from 'node:stream';
import { createHook } from 'node:async_hooks';
import { createPickerLimits, pickerLimitOptions, multiPickerRuntimeWarnings, multiPickerEffectiveLimits, MP7_DEFAULTS, DEFAULT_MAX_OPEN_CONTEXTS } from '../app/security/picker-limits.mjs';
import { createPickerRouter } from '../app/picker-router.mjs';
const accountIds = { same: 'same-account', other: 'other', third: 'third', two: 'two', three: 'three' };

const A = 'p_' + 'a'.repeat(32), B = 'p_' + 'b'.repeat(32);
const account = { accountId: accountIds.same };
const refused = operation => assert.throws(operation, error => [429, 503].includes(error.status) && error.retryAfter >= 1 && error.message.length > 20);

test('every MP7 bound has a validated configurable default', () => {
  assert.deepEqual(pickerLimitOptions(), MP7_DEFAULTS);
  for (const key of Object.keys(MP7_DEFAULTS)) for (const value of [0, -1, NaN, 1.5, '2', Infinity]) assert.throws(() => pickerLimitOptions({ [key]: value }), TypeError);
});

test('limiter construction, key churn and window rollover create no timer resources', () => {
  let at = 0, timers = 0;
  const hook = createHook({ init(_id, type) { if (type === 'Timeout') timers++; } }).enable();
  try {
    // Separate instances must not acquire a periodic cleanup handle or share a
    // timer across tests. Expiry is request-driven, using the injected clock.
    for (const identity of [account, { accountId: 'synthetic-other' }]) {
      const limits = createPickerLimits({}, { now: () => at });
      limits.keyChange(identity, A, 'one');
      limits.reserveKey(identity, A, 'one').finish();
      limits.reserveKey(identity, A, 'one').finish('synthetic-key');
      limits.revokeKey('unknown'); limits.invitation(identity, A);
      at += 60000; limits.keyChange(identity, A, 'one');
    }
  } finally { hook.disable(); }
  assert.equal(timers, 0);
});

test('one account across memberships shares expensive and stream budgets; global quotas remain independent', () => {
  const limits = createPickerLimits({ expensivePerAccount: 2, expensiveGlobal: 3, streamsPerAccount: 1, streamsGlobal: 2 });
  limits.expensive(account, A); limits.expensive(account, B); refused(() => limits.expensive(account, A));
  limits.expensive({ accountId: accountIds.other }, B); refused(() => limits.expensive({ accountId: accountIds.third }, B));
  const first = new EventEmitter(), second = new EventEmitter();
  assert.equal(limits.stream(account, A, first), true);
  refused(() => limits.stream(account, B, new EventEmitter()));
  assert.equal(limits.stream({ accountId: accountIds.other }, B, second), true);
  refused(() => limits.stream({ accountId: accountIds.third }, A, new EventEmitter()));
  first.emit('finish'); first.emit('close');
  assert.equal(limits.stream(account, B, new EventEmitter()), true);
});

test('per-picker quotas stop extra accounts and rejected accounts do not consume global request tokens', () => {
  const limits = createPickerLimits({ expensivePerAccount: 1, expensivePerPicker: 2, expensiveGlobal: 3 });
  limits.expensive(account, A); refused(() => limits.expensive(account, B));
  limits.expensive({ accountId: accountIds.two }, A); refused(() => limits.expensive({ accountId: accountIds.three }, A));
  limits.expensive({ accountId: accountIds.three }, B);
});

test('invitation quotas apply per account across memberships, per picker, and globally, then expire', () => {
  let at = 0;
  const limits = createPickerLimits({ invitationsPerAccount: 1, invitationsPerPicker: 1, invitationsGlobal: 2 }, { now: () => at });
  limits.invitation(account, A); refused(() => limits.invitation(account, B));
  refused(() => limits.invitation({ accountId: accountIds.two }, A));
  limits.invitation({ accountId: accountIds.two }, B); refused(() => limits.invitation({ accountId: accountIds.three }, 'third'));
  at = 60001; limits.invitation(account, A);
});

test('key changes share a nonrefundable login/member budget across create/revoke cycles and expire lazily', () => {
  let at = 0;
  const limits = createPickerLimits({ keyChangesPerAccount: 2, keyChangesPerMember: 2 }, { now: () => at });
  limits.keyChange(account, A, 'one');
  limits.reserveKey(account, A, 'one').finish('synthetic-key');
  limits.keyChange(account, A, 'one');
  limits.revokeKey('unknown');
  refused(() => limits.keyChange(account, B, 'other')); // Same login, other group.
  refused(() => limits.keyChange({ accountId: accountIds.other }, A, 'one')); // Same member, other login.
  limits.keyChange({ accountId: accountIds.other }, B, 'one');
  at = 60000; limits.keyChange(account, A, 'one');
});

test('bounded rate-bucket cleanup preserves rollover and shared overflow accounting', () => {
  let at = 0;
  const limits = createPickerLimits({ limitMaxAccounts: 1, keyChangesPerAccount: 1, keyChangesPerMember: 1 }, { now: () => at });
  for (let n = 0; n < 24; n++) {
    try { limits.keyChange({ accountId: `synthetic-${n}` }, `picker-${n}`, 'one'); }
    catch (error) { assert.equal(error.status, 429); }
  }
  refused(() => limits.keyChange({ accountId: 'synthetic-overflow' }, 'picker-overflow', 'one'));
  at = 60000; limits.keyChange({ accountId: 'synthetic-overflow' }, 'picker-overflow', 'one');
  refused(() => limits.keyChange({ accountId: 'synthetic-overflow' }, 'picker-overflow', 'one'));
});

test('key reservations span asynchronous issuance and extra memberships cannot reset account/global counts', () => {
  const limits = createPickerLimits({ pluginKeysPerAccount: 1, pluginKeysPerPicker: 2, pluginKeysGlobal: 2 });
  const first = limits.reserveKey(account, A, 'one');
  refused(() => limits.reserveKey(account, B, 'same-member'));
  const second = limits.reserveKey({ accountId: accountIds.two }, A, 'one');
  refused(() => limits.reserveKey({ accountId: accountIds.three }, B, 'one'));
  first.finish('gpk_synthetic'); first.finish();
  refused(() => limits.reserveKey(account, B, 'one'));
  second.finish();
  assert.ok(limits.reserveKey({ accountId: accountIds.three }, B, 'one'));
});

test('registration and provisioning enforce both layers without charging ready-picker sign-ins', async () => {
  const limits = createPickerLimits({ registrationsPerAccount: 1, registrationsGlobal: 2, provisioningPerAccount: 1, provisioningGlobal: 2 });
  limits.registration('client-one'); refused(() => limits.registration('client-one'));
  limits.registration('client-two'); refused(() => limits.registration('client-three'));
  let ready = false;
  const registry = limits.provisioningRegistry({ findIdentity: () => ({ id: 'one', defaultPickerId: A }), getPicker: () => ready ? { provisioning: 'ready' } : null, firstLogin: async () => ({}) });
  await registry.firstLogin('discord', 'synthetic');
  await assert.rejects(registry.firstLogin('discord', 'synthetic'), { status: 429 });
  ready = true; await registry.firstLogin('discord', 'synthetic');
});

test('departure allocation shares provisioning budget while durable receipt retries remain available', async () => {
  const limits = createPickerLimits({ provisioningPerAccount: 1, provisioningGlobal: 2 });
  const receipts = new Map();
  const registry = limits.provisioningRegistry({ getAccount: id => ({ id, initialProvisioned: true }),
    getDeparture: id => receipts.get(id), async beginDeparture(accountId, _characterId, _pickerId, input) { const d = receipts.get(input.requestId) ?? { accountId, ...input }; receipts.set(input.requestId, d); return d; } });
  const args = ['account', 'character', A, { requestId: 'same' }];
  const original = await registry.beginDeparture(...args);
  assert.deepEqual(await registry.beginDeparture(...args), original);
  await assert.rejects(registry.beginDeparture('account', 'character', A, { requestId: 'new' }), { status: 429 });
  assert.equal(receipts.size, 1);
});

test('body bytes include chunked iterator and piped readers and share global/account/picker budgets', async () => {
  const limits = createPickerLimits({ bodyBytesPerRequest: 10, bodyBytesPerAccount: 8, bodyBytesPerPicker: 12, bodyBytesGlobal: 15 });
  const read = async (text, id, pickerId, pipe = false) => {
    const request = Readable.from([Buffer.from(text.slice(0, 3)), Buffer.from(text.slice(3))]); request.headers = {};
    const bind = limits.body(request); bind(limits.scope({ accountId: id }, pickerId));
    if (pipe) {
      const sink = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
      await new Promise((resolve, reject) => { request.on('error', reject); sink.on('finish', resolve); request.pipe(sink); });
    } else for await (const _chunk of request.iterator({ destroyOnReturn: false })) {}
  };
  await read('123456', 'one', A);
  await assert.rejects(read('123', 'one', B), { status: 429 });
  await read('123456', 'two', B, true);
  await assert.rejects(read('123456', 'three', B, true), { status: 429 });
  const oversized = new Readable({ read() {} }); oversized.headers = { 'content-length': '11' };
  refused(() => limits.body(oversized));
});

test('cold-start leases enforce account and global bounds and release exactly once', () => {
  const limits = createPickerLimits({ coldStartsPerAccount: 1, coldStartsGlobal: 2 });
  const first = limits.coldStart(limits.scope(account, A));
  refused(() => limits.coldStart(limits.scope(account, B)));
  const second = limits.coldStart(limits.scope({ accountId: accountIds.two }, B));
  refused(() => limits.coldStart(limits.scope({ accountId: accountIds.three }, B)));
  first(); first(); assert.ok(limits.coldStart(limits.scope(account, B))); second();
});

test('router waits a second cold context before calling its factory, preserving the cold lease', async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const pickerLimits = createPickerLimits({ coldStartsGlobal: 1 });
  const calls = [];
  // pickerDirectory only keys MP8's in-memory checkpoint barrier; nothing is written there.
  const router = createPickerRouter({ pickerLimits, registry: { getPicker: () => ({ lifecycle: 'active', provisioning: 'ready' }), pickerDirectory: id => `/synthetic-pickers/${id}` },
    legacy: { authenticate: request => ({ kind: 'account', accountId: request.headers.account, pickerId: request.headers.picker }) },
    openContext: async id => { calls.push(id); entered.resolve(); await gate.promise; return { close: async () => {}, handle: async (_req, res) => { res.writeHead(200); res.end('{}'); } }; },
  });
  t.after(() => router.close()); t.after(() => gate.resolve());
  async function send(id, name) {
    const request = Readable.from([]); Object.assign(request, { headers: { host: 'localhost', picker: id, account: name }, method: 'GET', url: '/api/state', complete: true, socket: { remoteAddress: '127.0.0.1' } });
    const headers = new Map(), response = new Writable({ write(_chunk, _encoding, callback) { callback(); } });
    response.setHeader = (name, value) => headers.set(name.toLowerCase(), value); response.getHeader = name => headers.get(name.toLowerCase());
    response.writeHead = status => { response.statusCode = status; response.headersSent = true; };
    await router.handle(request, response, { host: '127.0.0.1' }); return { status: response.statusCode, headers };
  }
  const first = send(A, 'one'); await entered.promise;
  const second = send(B, 'two'); await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(calls, [A]); gate.resolve(); assert.equal((await first).status, 200);
  assert.equal((await second).status, 200); assert.deepEqual(calls, [A, B]);
});


test('unfinished upload reservations survive rate-window rollover and release unused bytes on refusal or finish', () => {
  let at = 0;
  const limits = createPickerLimits({ bodyBytesPerAccount: 8, bodyBytesPerPicker: 8, bodyBytesGlobal: 10 }, { now: () => at });
  const request = size => { const req = new Readable({ read() {} }); req.headers = { 'content-length': String(size) }; return req; };
  const first = limits.body(request(6)); first(limits.scope(account, A));
  at = 60001;
  refused(() => limits.body(request(6)));
  const second = limits.body(request(4));
  refused(() => second(limits.scope(account, B)));
  second.release(); second.release();
  first.release();
  const third = limits.body(request(8)); third(limits.scope(account, A)); third.release();
  // Refund unused bytes even when the request did not consume its declared body.
  const fourth = limits.body(request(8)); fourth(limits.scope(account, A)); fourth.release();
});

test('an account tombstone keeps its surviving shared-picker keys counted; a picker tombstone releases them', async () => {
  const records = { pickers: [], accounts: [] };
  const registry = { listPickers: () => [], deletionRecords: () => records };
  const limits = createPickerLimits({ pluginKeysGlobal: 2 }); await limits.initialize(registry);
  limits.reserveKey({ accountId: accountIds.two }, 'legacy', 'one').finish('gpk_' + 'a'.repeat(43));
  limits.reserveKey({ accountId: accountIds.three }, B, 'one').finish('gpk_' + 'b'.repeat(43));
  refused(() => limits.reserveKey({ accountId: accountIds.third }, A, 'one'));
  records.accounts.push({ accountId: accountIds.two }); limits.forgetDeleted();
  refused(() => limits.reserveKey({ accountId: accountIds.third }, A, 'one'));
  records.pickers.push({ pickerId: B }); limits.forgetDeleted();
  assert.ok(limits.reserveKey({ accountId: accountIds.third }, A, 'one'));
});

test('restarted legacy keys retain issuer quotas and old ambiguous keys charge every possible owner', async t => {
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { openPluginKeys } = await import('../app/plugin-keys.mjs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const directory = await mkdtemp(join(tmpdir(), 'picker-limits-legacy-'));
  const ids = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
  const registry = { listPickers: () => [{ id: A, kind: 'legacy-shared', lifecycle: 'active' }], pickerDirectory: () => directory,
    listAccounts: () => ids.map(id => ({ id, memberships: [{ pickerId: A, memberId: 'one' }] })), resolveCapability: () => null };
  const keys = await openPluginKeys({ dataDir: directory });
  t.after(async () => { await keys.close(); await rm(directory, { recursive: true, force: true }); });
  const old = await keys.create('one', 'Synthetic old');
  let limits = createPickerLimits({ pluginKeysPerAccount: 1 }); await limits.initialize(registry);
  for (const id of ids) refused(() => limits.reserveKey({ accountId: id }, 'legacy', 'one'));
  await keys.revoke(old.record.id, 'one');
  const bound = await keys.create('one', 'Synthetic bound', ids[1]);
  assert.equal(Object.hasOwn(bound.record, 'accountId'), false);
  limits = createPickerLimits({ pluginKeysPerAccount: 1 }); await limits.initialize(registry);
  refused(() => limits.reserveKey({ accountId: ids[1] }, B, 'one'));
  const allowed = limits.reserveKey({ accountId: ids[0] }, 'legacy', 'one'); allowed.finish();
});

const SIZED = Object.freeze({ maxOpenContexts: 64, coldStartsGlobal: 4, streamsGlobal: 512, pluginRequestsGlobal: 256, coldOpenAdmission: { deadlineMs: 30000 } });

test('multiPickerRuntimeWarnings flags compiled defaults with or without a beta cap and warns when beta caps outgrow single-duo limits', () => {
  assert.equal(DEFAULT_MAX_OPEN_CONTEXTS, 7);
  const allDefaults = ['maxOpenContexts', 'coldStartsGlobal', 'streamsGlobal', 'pluginRequestsGlobal', 'coldOpenDeadlineMs'];
  const defaults = multiPickerRuntimeWarnings({});
  assert.deepEqual(defaults.map(w => w.code), ['compiled-defaults'], 'a service on compiled defaults warns even without betaPickerCap');
  assert.deepEqual(defaults[0].settings, allDefaults);
  assert.match(defaults[0].message, /maxOpenContexts=7, coldStartsGlobal=1, streamsGlobal=64, pluginRequestsGlobal=128, coldOpenDeadlineMs=2000/);
  assert.match(defaults[0].message, /More than 6 active groups evict each other/);
  const smallCap = multiPickerRuntimeWarnings({ betaPickerCap: 7 });
  assert.deepEqual(smallCap.map(w => w.code), ['compiled-defaults'], 'and with a cap that fits the residency');
  assert.deepEqual(smallCap[0].settings, allDefaults);
  assert.deepEqual(multiPickerRuntimeWarnings({ betaPickerCap: 50, ...SIZED }), []);
  assert.deepEqual(multiPickerRuntimeWarnings(SIZED), []);

  const exceedsDefault = multiPickerRuntimeWarnings({ betaPickerCap: 25 });
  assert.deepEqual(exceedsDefault.map(w => w.code), ['compiled-defaults', 'beta-cap-exceeds-residency', 'beta-defaults-tight']);
  assert.match(exceedsDefault[1].message, /betaPickerCap \(25\) exceeds maxOpenContexts \(7\)/);
  assert.match(exceedsDefault[2].message, /coldStartsGlobal=1, streamsGlobal=64/);

  const raisedResidencyOnly = multiPickerRuntimeWarnings({ maxOpenContexts: 64 });
  assert.deepEqual(raisedResidencyOnly.map(w => w.code), ['compiled-defaults', 'beta-defaults-tight']);
  assert.deepEqual(raisedResidencyOnly[0].settings, allDefaults.slice(1));
  assert.doesNotMatch(raisedResidencyOnly[0].message, /evict/);

  const raisedLimitsSmallResidency = multiPickerRuntimeWarnings({ betaPickerCap: 30, maxOpenContexts: 16, coldStartsGlobal: 4, streamsGlobal: 256 });
  assert.deepEqual(raisedLimitsSmallResidency.map(w => w.code), ['compiled-defaults', 'beta-cap-exceeds-residency']);
  assert.deepEqual(raisedLimitsSmallResidency[0].settings, ['pluginRequestsGlobal', 'coldOpenDeadlineMs']);

  for (const bad of [0, -1, 1.5, '10']) assert.throws(() => multiPickerRuntimeWarnings({ maxOpenContexts: bad }), TypeError);
});

test('multiPickerEffectiveLimits reports the limits a service runs with, defaults included', () => {
  assert.deepEqual(multiPickerEffectiveLimits({}), { maxOpenContexts: 7, coldStartsGlobal: 1, streamsGlobal: 64, pluginRequestsGlobal: 128, coldOpenDeadlineMs: 2000, betaPickerCap: null });
  assert.deepEqual(multiPickerEffectiveLimits({ betaPickerCap: 40, ...SIZED, coldOpenAdmission: { maxPending: 256, deadlineMs: 30000 } }),
    { maxOpenContexts: 64, coldStartsGlobal: 4, streamsGlobal: 512, pluginRequestsGlobal: 256, coldOpenDeadlineMs: 30000, betaPickerCap: 40 });
});

test('event stream leases release on error and socket close without leaking listeners, and writeEvent guards broken sockets', async () => {
  const { EventEmitter } = await import('node:events');
  const { createStreamLimits, writeEvent } = await import('../app/security/request.mjs');
  const limits = createPickerLimits({ streamsPerAccount: 1, streamsPerPicker: 1, streamsGlobal: 1 });
  const makeResponse = () => {
    const res = new EventEmitter();
    res.socket = new EventEmitter();
    res.destroyed = false;
    res.writableEnded = false;
    res.destroy = () => { res.destroyed = true; res.emit('close'); };
    return res;
  };

  // Socket close releases the lease even if response never emitted close/finish.
  const first = makeResponse();
  assert.equal(limits.stream(account, A, first), true);
  refused(() => limits.stream(account, A, makeResponse()));
  first.socket.emit('close');

  // Response error releases the lease and removes its socket listener.
  const second = makeResponse();
  assert.equal(limits.stream(account, A, second), true);
  assert.equal(second.socket.listenerCount('close'), 1);
  second.emit('error', new Error('broken pipe'));
  assert.equal(second.socket.listenerCount('close'), 0);

  // Clean finish removes its socket listener so keep-alive sockets do not accumulate listeners.
  const third = makeResponse();
  assert.equal(limits.stream(account, A, third), true);
  third.emit('finish');
  assert.equal(third.socket.listenerCount('close'), 0);

  // Legacy createStreamLimits releases on socket close and writeEvent handles thrown writes cleanly.
  const legacyStream = createStreamLimits({ streamsPerIdentity: 1, streamsGlobal: 1 });
  const legacyRes = makeResponse();
  assert.equal(legacyStream('acct-1', legacyRes), true);
  legacyRes.write = () => { throw new Error('EPIPE'); };
  assert.equal(writeEvent(legacyRes, ': keepalive\n\n'), false);
  assert.equal(legacyRes.destroyed, true);
  assert.equal(legacyStream('acct-1', makeResponse()), true);
});

test('screen-live closes EventSource on pagehide and reconnects on persisted pageshow', async () => {
  const { createScreenLive } = await import('../app/web/screen-live.mjs');
  const listeners = new Map();
  const prevAdd = globalThis.addEventListener, prevRemove = globalThis.removeEventListener, prevES = globalThis.EventSource;
  const created = [];
  globalThis.addEventListener = (name, fn) => { listeners.set(name, fn); };
  globalThis.removeEventListener = (name, fn) => { if (listeners.get(name) === fn) listeners.delete(name); };
  globalThis.EventSource = class FakeEventSource {
    constructor(url) { this.url = url; this.closed = false; this.readyState = 1; created.push(this); }
    addEventListener() {}
    close() { this.closed = true; this.readyState = 2; }
  };
  const disposers = [];
  try {
    const ctx = {
      queue: Promise.resolve(),
      recoverPendingCommand: async () => {},
      saved: () => {},
      showError: () => {},
      panelContext: { pickerSession: { streamPath: () => '/api/events', registerStop: fn => disposers.push(fn) } },
    };
    createScreenLive(ctx);
    ctx.connectEvents();
    assert.equal(created.length, 1);
    assert.equal(created[0].closed, false);

    listeners.get('pagehide')({ persisted: true });
    assert.equal(created[0].closed, true);

    listeners.get('pageshow')({ persisted: true });
    assert.equal(created.length, 2);
    assert.equal(created[1].closed, false);

    for (const stop of disposers) stop();
    assert.equal(created[1].closed, true);
    assert.equal(listeners.size, 0);
  } finally {
    globalThis.addEventListener = prevAdd;
    globalThis.removeEventListener = prevRemove;
    globalThis.EventSource = prevES;
  }
});
