import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { openInviteStore, validateInviteStore, parseAdminAccountIds, MAX_SESSIONS_PER_LOGIN, MAX_GLOBAL_SESSIONS } from '../app/storage/invites.mjs';
import { clientAddress, isPrivateClient, requestContext, checkRequestOrigin, createRateLimits, normalizePublicOrigin } from '../app/security/request.mjs';

const root = fileURLToPath(new URL('../.local/invite-tests/', import.meta.url));
const masterToken = 'legacy-private-master-token';
const privateContext = { masterAllowed: true, secure: false };
const publicContext = { masterAllowed: false, publicRequest: true, secure: true };
const cookieRequest = token => ({ headers: { cookie: `duo_access=${token}` } });
const digest = token => createHash('sha256').update(token).digest('hex');
async function fixture(t, options = {}) {
  await mkdir(root, { recursive: true });
  const dataDir = await mkdtemp(path.join(root, 'storage-'));
  let store = await openInviteStore({ dataDir, masterToken, masterLabel: 'Test administrator', ...options });
  t.after(async () => { await store.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { dataDir, get store() { return store; }, async restart() {
    await store.close(); store = await openInviteStore({ dataDir, masterToken, masterLabel: 'Test administrator', ...options }); return store;
  } };
}

test('a dataset may supply its administrator display label without changing permissions', async t => {
  const f = await fixture(t, { masterLabel: 'Administrator' });
  const principal = f.store.authenticate({ headers: { authorization: `Bearer ${masterToken}` } }, privateContext);
  assert.equal(principal.label, 'Administrator');
  assert.equal(principal.actor.label, 'Administrator');
  assert.equal(principal.admin, true);
  assert.equal(principal.readOnly, false);
});

test('invite/session secrets are one-time, hashed, persisted and revoked across restart', async t => {
  const f = await fixture(t);
  const { invite, token } = await f.store.create({ label: ' Reed ' });
  assert.equal(invite.label, 'Reed'); assert.equal(invite.admin, false);
  assert.equal(invite.lastUsedAt, null); assert.equal(invite.revoked, false);
  assert.match(token, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(Object.hasOwn(invite, 'tokenHash'), false);
  assert.equal(JSON.stringify(f.store.list()).includes(token), false);
  const session = await f.store.join(token, publicContext);
  assert.match(session, /^[A-Za-z0-9_-]{43}$/); assert.notEqual(token, session);
  const savedText = await readFile(path.join(f.dataDir, 'invites.json'), 'utf8');
  assert.equal(savedText.includes(token), false); assert.equal(savedText.includes(session), false);
  assert.equal(savedText.includes(masterToken), false);
  const saved = JSON.parse(savedText);
  assert.equal(saved.invites[0].tokenHash, digest(token));
  assert.equal(saved.sessions[0].tokenHash, digest(session));
  assert.ok(f.store.list()[0].lastUsedAt);
  await f.restart();
  const identity = f.store.authenticate(cookieRequest(session), publicContext);
  assert.deepEqual(identity.actor, { kind: 'invite', inviteId: invite.id, label: 'Reed' });
  assert.equal(identity.admin, false);
  assert.equal(f.store.authenticate(cookieRequest(token), publicContext), null);
  await f.store.revoke(invite.id);
  assert.equal(f.store.authenticate(cookieRequest(session), publicContext), null);
  assert.equal(f.store.active(identity, publicContext), false);
  assert.equal(await f.store.join(token, publicContext), null);
  await f.restart();
  assert.equal(f.store.list()[0].revoked, true);
  assert.equal(f.store.authenticate(cookieRequest(session), publicContext), null);
  assert.deepEqual(JSON.parse(await readFile(path.join(f.dataDir, 'invites.json'), 'utf8')).sessions, []);
});

test('master compatibility stays private and expired sessions cannot authenticate', async t => {
  let at = Date.parse('2026-10-08T00:00:00Z');
  const f = await fixture(t, { now: () => at });
  const master = f.store.authenticate({ headers: { authorization: `Bearer ${masterToken}` } }, privateContext);
  assert.equal(master.label, 'Test administrator');
  assert.equal(master.actor.label, 'Test administrator');
  await assert.rejects(() => f.store.join(masterToken, publicContext), { status: 403 });
  for (const request of [cookieRequest(masterToken), { headers: { authorization: `Bearer ${masterToken}` } }]) {
    assert.throws(() => f.store.authenticate(request, publicContext), { status: 403 });
    assert.equal(f.store.authenticate(request, privateContext).admin, true);
  }
  const masterSession = await f.store.join(masterToken, privateContext);
  assert.throws(() => f.store.authenticate(cookieRequest(masterSession), publicContext), { status: 403 });
  assert.equal(f.store.authenticate(cookieRequest(masterSession), privateContext).kind, 'master');
  const { token } = await f.store.create({ label: 'Admin', admin: true });
  await assert.rejects(() => f.store.join(token, publicContext), { status: 403 });
  const session = await f.store.join(token, privateContext);
  assert.throws(() => f.store.authenticate(cookieRequest(session), publicContext), { status: 403 });
  assert.equal(f.store.authenticate(cookieRequest(session), privateContext).admin, true);
  at += 30 * 24 * 60 * 60 * 1000;
  assert.equal(f.store.authenticate(cookieRequest(session), publicContext), null);
  assert.match(f.store.cookie(session, publicContext), /; Secure$/);
  assert.doesNotMatch(f.store.cookie(session, privateContext), /; Secure/);
});

test('authenticated activity persists last-used time at one-minute intervals and never revives a revoked invite', async t => {
  let at = Date.parse('2026-10-08T00:00:00Z');
  const startedAt = at;
  const f = await fixture(t, { now: () => at });
  const { invite, token } = await f.store.create({ label: 'Reed' });
  const session = await f.store.join(token, publicContext);
  const identity = f.store.authenticate(cookieRequest(session), publicContext);
  const joinedAt = new Date(startedAt).toISOString();
  assert.equal(f.store.list()[0].lastUsedAt, joinedAt);
  at = startedAt + 59999;
  await f.store.touch(identity);
  assert.equal(f.store.list()[0].lastUsedAt, joinedAt);
  assert.equal(JSON.parse(await readFile(path.join(f.dataDir, 'invites.json'), 'utf8')).invites[0].lastUsedAt, joinedAt);
  at = startedAt + 60000;
  await f.store.touch(identity);
  const usedAt = new Date(at).toISOString();
  assert.equal(f.store.list()[0].lastUsedAt, usedAt);
  await f.restart();
  assert.equal(f.store.list()[0].lastUsedAt, usedAt);
  await f.store.revoke(invite.id);
  at += 60000;
  await f.store.touch(identity);
  await f.restart();
  assert.equal(f.store.list()[0].revoked, true);
  assert.equal(f.store.list()[0].lastUsedAt, usedAt);
  assert.equal(f.store.authenticate(cookieRequest(session), publicContext), null);
  assert.equal(await f.store.join(token, publicContext), null);
});

test('session cap evicts exactly the eldest session at 10 and expiry occurs at the fake-clock boundary', async t => {
  assert.equal(MAX_SESSIONS_PER_LOGIN, 10);
  assert.equal(MAX_GLOBAL_SESSIONS, 40000);
  let at = Date.parse('2026-10-08T00:00:00Z');
  const startedAt = at;
  const f = await fixture(t, { now: () => at });
  const { token } = await f.store.create({ label: 'Reed' });
  const sessions = [];
  for (let index = 0; index < MAX_SESSIONS_PER_LOGIN; index++) {
    sessions.push(await f.store.join(token, publicContext)); at++;
  }
  assert.ok(f.store.authenticate(cookieRequest(sessions[0]), publicContext));
  sessions.push(await f.store.join(token, publicContext));
  assert.equal(f.store.authenticate(cookieRequest(sessions[0]), publicContext), null);
  assert.ok(f.store.authenticate(cookieRequest(sessions[1]), publicContext));
  assert.ok(f.store.authenticate(cookieRequest(sessions[MAX_SESSIONS_PER_LOGIN]), publicContext));
  const lifetime = 30 * 24 * 60 * 60 * 1000;
  at = startedAt + lifetime;
  assert.ok(f.store.authenticate(cookieRequest(sessions[1]), publicContext));
  at++;
  assert.equal(f.store.authenticate(cookieRequest(sessions[1]), publicContext), null);
  assert.ok(f.store.authenticate(cookieRequest(sessions[2]), publicContext));
  await f.store.join(token, publicContext);
  const saved = JSON.parse(await readFile(path.join(f.dataDir, 'invites.json'), 'utf8'));
  assert.equal(saved.sessions.length, MAX_SESSIONS_PER_LOGIN);
  assert.equal(saved.sessions.some(session => session.tokenHash === digest(sessions[1])), false);
});

test('per-login account sessions cap at 10 with oldest eviction and character switching adds no sessions', async t => {
  let at = Date.parse('2026-10-08T00:00:00Z');
  const accountId = randomUUID();
  const pickerA = `p_${'a'.repeat(32)}`;
  const pickerB = `p_${'b'.repeat(32)}`;
  const charA = `c_${'1'.repeat(32)}`;
  const charB = `c_${'2'.repeat(32)}`;
  const pickerRegistry = {
    isAccountDeleted: () => false,
    getAccount: id => id === accountId ? {
      id: accountId,
      identities: [{ provider: 'discord', subject: 'sub-1' }],
      memberships: [
        { pickerId: pickerA, memberId: 'player1', role: 'owner' },
        { pickerId: pickerB, memberId: 'player1', role: 'owner' },
      ],
    } : null,
    getPicker: id => [pickerA, pickerB].includes(id) ? { id, kind: 'default', lifecycle: 'active', provisioning: 'ready' } : null,
    selectCharacter: (_acc, charId) => charId === charB
      ? { id: charB, runescapeName: 'Second', placement: { pickerId: pickerB, memberId: 'player1' } }
      : { id: charA, runescapeName: 'First', placement: { pickerId: pickerA, memberId: 'player1' } },
  };
  const f = await fixture(t, { now: () => at, pickerRegistry });
  const sessions = [];
  for (let index = 0; index < MAX_SESSIONS_PER_LOGIN; index++) {
    sessions.push(await f.store.issueRegistrySession(accountId, 'discord'));
    at++;
  }
  assert.ok(f.store.authenticate({ ...cookieRequest(sessions[0]), url: `/api/state?character=${charA}` }, publicContext));
  sessions.push(await f.store.issueRegistrySession(accountId, 'discord'));
  assert.equal(f.store.authenticate({ ...cookieRequest(sessions[0]), url: `/api/state?character=${charA}` }, publicContext), null);
  const active = sessions[MAX_SESSIONS_PER_LOGIN];
  const onFirst = f.store.authenticate({ ...cookieRequest(active), url: `/api/state?character=${charA}` }, publicContext);
  const onSecond = f.store.authenticate({ ...cookieRequest(active), url: `/api/state?character=${charB}` }, publicContext);
  assert.equal(onFirst.characterId, charA);
  assert.equal(onSecond.characterId, charB);
  const saved = JSON.parse(await readFile(path.join(f.dataDir, 'invites.json'), 'utf8'));
  assert.equal(saved.sessions.length, MAX_SESSIONS_PER_LOGIN, 'character switching adds no sessions and per-login cap stays at 10');
});

test('a full 40,000-session store explains temporary unavailability and keeps a valid invite usable on retry', async t => {
  let at = Date.parse('2026-10-08T00:00:00Z');
  const f = await fixture(t, { now: () => at });
  const { token } = await f.store.create({ label: 'Synthetic player' });
  await f.store.close();
  const file = path.join(f.dataDir, 'invites.json');
  const document = JSON.parse(await readFile(file, 'utf8'));
  document.sessions = Array.from({ length: MAX_GLOBAL_SESSIONS }, (_, index) => ({
    tokenHash: index.toString(16).padStart(64, '0'), inviteId: null,
    expiresAt: new Date(at + (index === 0 ? 60000 : 3600000)).toISOString(),
  }));
  assert.throws(() => validateInviteStore({
    ...document,
    sessions: [...document.sessions, { tokenHash: 'f'.repeat(64), inviteId: null, expiresAt: new Date(at + 3600000).toISOString() }],
  }), /Invite store exceeds its limits/);
  await writeFile(file, JSON.stringify(document)); await f.restart();
  const before = await readFile(file, 'utf8');
  await assert.rejects(() => f.store.join(token, publicContext), error => {
    assert.equal(error.status, 429); assert.equal(error.retryAfter, 60);
    assert.equal(error.code, 'SESSION_BUSY');
    assert.match(error.message, /temporarily unable to open your game/);
    assert.match(error.message, /minute.*try again/);
    assert.doesNotMatch(error.message, /40000|10000|session|allowance|limit/);
    return true;
  });
  assert.equal(await readFile(file, 'utf8'), before, 'Refusal does not change the invite or sessions');
  assert.equal(await f.store.join('invalid-invite', publicContext), null);
  assert.equal(await f.store.join('x'.repeat(43), publicContext), null);
  at += 60000;
  const session = await f.store.join(token, publicContext);
  assert.equal(f.store.authenticate(cookieRequest(session), publicContext).kind, 'invite');
});

test('malformed invite inputs and sidecar fail closed without replacing valid records', async t => {
  const f = await fixture(t);
  await f.store.create({ label: 'Reed' });
  for (const input of [{ label: '' }, { label: 'x\n' }, { label: 'x\u0085' }, { label: 'x\u009f' }, { label: 'x'.repeat(81) }, { label: 'Reed', admin: 'true' }, { label: 'Reed', token: 'injected' }]) {
    await assert.rejects(async () => f.store.create(input), { status: 400 });
  }
  assert.equal(f.store.list().length, 1);
  await assert.rejects(() => f.store.revoke('missing'), { status: 404 });
  await f.store.close();
  const invalid = { schemaVersion: 1, invites: [], sessions: [], token: masterToken };
  await writeFile(path.join(f.dataDir, 'invites.json'), JSON.stringify(invalid));
  await assert.rejects(() => openInviteStore({ dataDir: f.dataDir, masterToken }), /Invalid invite store/);
});

const request = (peer, headers = {}, encrypted = false) => ({ socket: { remoteAddress: peer, encrypted }, headers: { host: 'picker.example', ...headers } });
test('private network boundaries canonicalize mapped IPv4 and enforce IPv6 prefix edges', () => {
  for (const ip of ['127.0.0.1', '127.255.255.255', '::1', '100.64.0.0', '100.127.255.255', '::ffff:100.64.0.1', 'fd7a:115c:a1e0::', 'fd7a:115c:a1e0:ffff:ffff:ffff:ffff:ffff']) assert.equal(isPrivateClient(ip), true, ip);
  for (const ip of ['100.63.255.255', '100.128.0.0', '192.168.1.1', '10.0.0.1', 'fd7a:115c:a1df:ffff::1', 'fd7a:115c:a1e1::', '::', '2001:db8::1', 'fd7a:115c:a1e0::1%Ethernet', 'invalid']) assert.equal(isPrivateClient(ip), false, ip);
  assert.equal(clientAddress('::ffff:6440:1'), '100.64.0.1');
  assert.equal(clientAddress('2001:0db8:0000::1'), '2001:db8::1');
});

test('only local or exact bound-host proxies influence client address and HTTPS', () => {
  const options = { host: '100.80.1.2', publicOrigin: 'https://picker.example' };
  const spoof = requestContext(request('100.80.1.3', { 'x-forwarded-for': '127.0.0.1', 'x-forwarded-proto': 'https' }), options);
  assert.equal(spoof.trustedProxy, false); assert.equal(spoof.address, '100.80.1.3'); assert.equal(spoof.secure, false);
  for (const peer of ['127.0.0.1', '::1', '100.80.1.2', '::ffff:100.80.1.2']) {
    const context = requestContext(request(peer, { 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https' }), options);
    assert.equal(context.trustedProxy, true, peer); assert.equal(context.address, '203.0.113.7');
    assert.equal(context.masterAllowed, false); assert.equal(context.secure, true);
  }
  for (const forwarded of ['127.0.0.1, 203.0.113.7', 'unknown', '', '[::1]', '127.0.0.1:123']) {
    const context = requestContext(request('127.0.0.1', { 'x-forwarded-for': forwarded }), options);
    assert.equal(context.address, null, forwarded); assert.equal(context.masterAllowed, false);
  }
  assert.equal(requestContext(request('127.0.0.1', { 'tailscale-funnel-request': 'false' }), options).masterAllowed, false);
  assert.equal(requestContext(request('100.80.1.3', { 'tailscale-funnel-request': 'spoof' }), options).masterAllowed, false);
  assert.equal(requestContext(request('100.80.1.3', {}, true), options).secure, true);
});

test('Funnel mutations require exact configured HTTPS host, same Origin and same-site fetch', () => {
  const options = { host: '127.0.0.1', publicOrigin: 'https://picker.example' };
  const headers = { 'tailscale-funnel-request': 'true', 'x-forwarded-for': '203.0.113.7', 'x-forwarded-proto': 'https', origin: options.publicOrigin };
  const good = request('127.0.0.1', headers);
  assert.doesNotThrow(() => checkRequestOrigin(good, requestContext(good, options)));
  for (const extra of [{ origin: undefined }, { origin: 'https://foreign.example' }, { host: 'arbitrary.example', origin: 'https://arbitrary.example' }, { 'sec-fetch-site': 'cross-site' }]) {
    const bad = request('127.0.0.1', { ...headers, ...extra });
    assert.throws(() => checkRequestOrigin(bad, requestContext(bad, options)), { status: 403 });
  }
  const untrusted = request('203.0.113.7', { origin: options.publicOrigin, 'x-forwarded-proto': 'https' });
  const untrustedContext = requestContext(untrusted, options);
  assert.equal(untrustedContext.secure, false);
  assert.throws(() => checkRequestOrigin(untrusted, untrustedContext), { status: 403 });
  for (const value of ['http://picker.example', 'https://picker.example/', 'https://picker.example/path', 'https://user:pass@picker.example']) assert.throws(() => normalizePublicOrigin(value));
});

test('default abuse limits are ten failed joins per fifteen minutes and sixty unauthenticated requests per minute', () => {
  let at = 1000;
  const limits = createRateLimits({ now: () => at });
  for (let i = 0; i < 10; i++) { limits.joinAllowed('A'); limits.joinFailed('A'); }
  assert.throws(() => limits.joinAllowed('A'), { status: 429, retryAfter: 900 });
  assert.doesNotThrow(() => limits.joinAllowed('B'));
  for (let i = 0; i < 60; i++) limits.unauthenticated('A');
  assert.throws(() => limits.unauthenticated('A'), { status: 429, retryAfter: 60 });
  at += 60000;
  assert.doesNotThrow(() => limits.unauthenticated('A'));
  assert.throws(() => limits.joinAllowed('A'), { status: 429, retryAfter: 840 });
  at += 840000;
  assert.doesNotThrow(() => limits.joinAllowed('A'));
});

test('rate limiter capacity cannot evict an active bucket to bypass a limit', () => {
  const limits = createRateLimits({ now: () => 0, unauthenticated: 1, maxClients: 1 });
  limits.unauthenticated('A'); limits.unauthenticated('B');
  assert.throws(() => limits.unauthenticated('A'), { status: 429 });
  assert.throws(() => limits.unauthenticated('C'), { status: 429 });
});

test('in-flight join reservations prevent parallel brute force and successful joins refund only once', () => {
  const limits = createRateLimits({ failedJoins: 2 });
  const success = limits.beginJoin('A');
  const failure = limits.beginJoin('A');
  assert.throws(() => limits.beginJoin('A'), { status: 429 });
  success(true); success(true); failure(false);
  const another = limits.beginJoin('A');
  assert.throws(() => limits.beginJoin('A'), { status: 429 });
  another(false);
  assert.doesNotThrow(() => limits.beginJoin('B'));
});

test('parseAdminAccountIds validates UUID allowlists and rejects malformed values', () => {
  const first = randomUUID();
  const second = randomUUID();
  assert.deepEqual([...parseAdminAccountIds(undefined)], []);
  assert.deepEqual([...parseAdminAccountIds('')], []);
  assert.deepEqual([...parseAdminAccountIds(` ${first.toUpperCase()} , ${second} `)], [first, second]);
  assert.deepEqual([...parseAdminAccountIds([first, second])], [first, second]);
  for (const invalid of ['not-a-uuid', `${first},invalid`, 42, [123]]) {
    assert.throws(() => parseAdminAccountIds(invalid), TypeError);
  }
});

test('allowlisted OAuth accounts get publicAdmin on legacy-shared only while static admin credentials stay private', async t => {
  const adminAccountId = randomUUID();
  const regularAccountId = randomUUID();
  const legacyPickerId = `p_${'a'.repeat(32)}`;
  const defaultPickerId = `p_${'b'.repeat(32)}`;
  const legacyCharId = `c_${'1'.repeat(32)}`;
  const defaultCharId = `c_${'2'.repeat(32)}`;
  const dataDirRoot = await mkdtemp(path.join(root, 'public-admin-'));
  t.after(() => rm(dataDirRoot, { recursive: true, force: true }));
  const accountMemberships = new Map();
  const accounts = {
    get: id => accountMemberships.has(id) ? { id, memberships: accountMemberships.get(id), identities: [{ provider: 'discord', subject: `sub-${id}` }] } : null,
  };
  let inviteStore;
  const pickerRegistry = {
    isAccountDeleted: () => false,
    listPickers: () => [
      { id: legacyPickerId, kind: 'legacy-shared', lifecycle: 'active', provisioning: 'ready' },
      { id: defaultPickerId, kind: 'default', lifecycle: 'active', provisioning: 'ready' },
    ],
    getPicker: id => id === legacyPickerId
      ? { id: legacyPickerId, kind: 'legacy-shared', lifecycle: 'active', provisioning: 'ready' }
      : id === defaultPickerId
        ? { id: defaultPickerId, kind: 'default', lifecycle: 'active', provisioning: 'ready' }
        : null,
    getAccount: id => id === adminAccountId ? {
      id: adminAccountId,
      identities: [{ provider: 'discord', subject: 'sub-admin' }],
      memberships: [
        { pickerId: legacyPickerId, memberId: 'player1', role: 'owner' },
        { pickerId: defaultPickerId, memberId: 'player1', role: 'owner' },
      ],
    } : id === regularAccountId ? {
      id: regularAccountId,
      identities: [{ provider: 'discord', subject: 'sub-regular' }],
      memberships: [{ pickerId: legacyPickerId, memberId: 'player2', role: 'player' }],
    } : null,
    selectCharacter: (accountId, charId, pickerId) => {
      if (accountId === adminAccountId) {
        if (charId === legacyCharId || pickerId === legacyPickerId) return { id: legacyCharId, runescapeName: 'AdminDuo', placement: { pickerId: legacyPickerId, memberId: 'player1' } };
        if (charId === defaultCharId || pickerId === defaultPickerId) return { id: defaultCharId, runescapeName: 'AdminSolo', placement: { pickerId: defaultPickerId, memberId: 'player1' } };
        return { id: defaultCharId, runescapeName: 'AdminSolo', placement: { pickerId: defaultPickerId, memberId: 'player1' } };
      }
      if (accountId === regularAccountId) return { id: `c_${'3'.repeat(32)}`, runescapeName: 'Regular', placement: { pickerId: legacyPickerId, memberId: 'player2' } };
      return null;
    },
    listCharacters: () => [],
  };
  inviteStore = await openInviteStore({ dataDir: dataDirRoot, masterToken, masterLabel: 'Test administrator', accounts, pickerRegistry, adminAccountIds: adminAccountId });
  t.after(() => inviteStore.close());
  const { invite: adminLegInvite } = await inviteStore.create({ label: 'AdminDuo', memberId: 'player1' });
  const { invite: regLegInvite } = await inviteStore.create({ label: 'Regular', memberId: 'player2' });
  const { invite: staticAdminInvite, token: staticAdminToken } = await inviteStore.create({ label: 'StaticAdmin', admin: true });
  accountMemberships.set(adminAccountId, [{ id: 'm-admin', inviteId: adminLegInvite.id, memberId: 'player1', role: 'player' }]);
  accountMemberships.set(regularAccountId, [{ id: 'm-reg', inviteId: regLegInvite.id, memberId: 'player2', role: 'player' }]);
  await inviteStore.claim(adminLegInvite.id, adminAccountId);
  await inviteStore.claim(regLegInvite.id, regularAccountId);

  const adminSession = await inviteStore.issueRegistrySession(adminAccountId, 'discord');
  const regularSession = await inviteStore.issueRegistrySession(regularAccountId, 'discord');
  const onLegacy = inviteStore.authenticate({ ...cookieRequest(adminSession), url: `/api/session?character=${legacyCharId}` }, publicContext);
  assert.equal(onLegacy.admin, true);
  assert.equal(onLegacy.publicAdmin, true);
  assert.equal(inviteStore.active(onLegacy, publicContext), true);

  const onDefault = inviteStore.authenticate({ ...cookieRequest(adminSession), url: `/api/session?character=${defaultCharId}` }, publicContext);
  assert.equal(onDefault.admin, false);
  assert.equal(onDefault.publicAdmin, undefined);

  // Server-level admin routes without character selector resolve to legacy-shared even when default picker is remembered.
  const onTimings = inviteStore.authenticate({ ...cookieRequest(adminSession), url: '/admin/live-timings' }, publicContext);
  assert.equal(onTimings.admin, true);
  assert.equal(onTimings.publicAdmin, true);
  assert.equal(onTimings.pickerId, legacyPickerId);

  const onGallery = inviteStore.authenticate({ ...cookieRequest(adminSession), url: '/gallery' }, publicContext);
  assert.equal(onGallery.admin, true);
  assert.equal(onGallery.publicAdmin, true);

  const regular = inviteStore.authenticate({ ...cookieRequest(regularSession), url: '/api/session' }, publicContext);
  assert.equal(regular.admin, false);
  assert.equal(regular.publicAdmin, undefined);

  assert.throws(() => inviteStore.authenticate({ headers: { authorization: `Bearer ${masterToken}` } }, publicContext), { status: 403 });
  const staticAdminSession = await inviteStore.join(staticAdminToken, privateContext);
  assert.equal(staticAdminInvite.admin, true);
  assert.throws(() => inviteStore.authenticate(cookieRequest(staticAdminSession), publicContext), { status: 403 });
});

test('Linux runtimeEnvironment forwards RS3_ADMIN_ACCOUNT_IDS to serving children only', async t => {
  const { runtimeEnvironment } = await import('../scripts/linux/runtime.mjs');
  const previous = process.env.RS3_ADMIN_ACCOUNT_IDS;
  const sampleId = randomUUID();
  process.env.RS3_ADMIN_ACCOUNT_IDS = sampleId;
  t.after(() => { if (previous === undefined) delete process.env.RS3_ADMIN_ACCOUNT_IDS; else process.env.RS3_ADMIN_ACCOUNT_IDS = previous; });
  assert.equal(runtimeEnvironment({ datasetId: 'open-f2p' }).RS3_ADMIN_ACCOUNT_IDS, sampleId);
  assert.equal(runtimeEnvironment({ datasetId: 'open-f2p' }, { probe: true }).RS3_ADMIN_ACCOUNT_IDS, undefined);
});
