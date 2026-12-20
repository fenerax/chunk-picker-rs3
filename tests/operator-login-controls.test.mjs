// @test dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { fixture } from './helpers/picker-routing-fixture.mjs';
import { LOGIN_SUSPENSION_FILE, createLoginSuspensions } from '../app/storage/login-suspensions.mjs';
import { loginOperation, runLoginCommand } from '../scripts/linux/login-operator.mjs';
import { openRegistry } from '../app/storage/registry.mjs';

const SUSPENDED = /This login is suspended\. Its characters and maps are kept/;
const operate = (f, action, accountId) => f.private('/api/operator/logins', { body: { action, accountId } });
const accountFor = async (f, subject) => (await f.registry()).accounts.find(a => a.identities.some(i => i.subject === subject));
const signedIn = async (f, cookie) => (await f.send('/api/game-plugin', cookie)).status === 200;
const sessions = f => readFile(path.join(f.root, 'legacy', 'invites.json'), 'utf8').then(text => JSON.parse(text).sessions);
// Completes a provider sign-in and returns the callback response without asserting success.
const signIn = async (f, subject) => (await f.begin(subject))();
// Resolves true once an open event stream is closed by the server.
const ends = stream => new Promise(resolve => {
  if (stream.res.destroyed || stream.res.readableEnded) { resolve(true); return; }
  const timer = setTimeout(() => resolve(false), 5000);
  stream.res.once('close', () => { clearTimeout(timer); resolve(true); });
});
const pluginReport = seq => ({ v: 1, seq, sentAt: new Date().toISOString(), world: { id: 84, beta: false }, position: { x: 46, z: 49, floor: 0 }, skills: { ATTACK: { level: 20, xp: 4470 } } });

test('suspending a login ends its sessions, refuses sign-in and plugin reports, and unsuspending restores access', async t => {
  const f = await fixture(t), cookie = await f.login('91001'), other = await f.login('91002');
  const key = (await f.send('/api/game-plugin/keys', cookie, { body: { memberId: 'owner', label: 'Player 1' } })).json().key;
  const report = () => f.send('/api/plugin/v1/status', null, { headers: { Authorization: 'Bearer ' + key } });
  let seq = 0;
  const send = () => f.send('/api/plugin/v1/report', null, { body: pluginReport(seq++), headers: { Authorization: 'Bearer ' + key } });
  assert.equal((await report()).status, 200);
  const sent = await send(); assert.equal(sent.status, 200, sent.text);
  // Open live pages, in the shared context and in the login's own picker, lose their streams.
  const streams = [];
  for (const route of ['/api/events', `/pickers/${await f.picker('91001')}/api/events`]) {
    const stream = await f.send(route, cookie, { stream: true }); t.after(() => stream.req.destroy());
    assert.equal(stream.status, 200, route); streams.push(stream);
  }
  const otherStream = await f.send('/api/events', other, { stream: true }); t.after(() => otherStream.req.destroy());
  const { id: accountId } = await accountFor(f, '91001'), registryBefore = await readFile(path.join(f.multiPicker.registryDir, 'registry.json'));
  assert.equal(await signedIn(f, cookie), true);

  const suspended = await operate(f, 'suspend', accountId);
  assert.equal(suspended.status, 200, suspended.text);
  assert.equal(suspended.json().suspended, true); assert.equal(suspended.json().sessionsRevoked, true);
  assert.ok(Number.isFinite(Date.parse(suspended.json().suspendedAt)));
  assert.deepEqual(await readFile(path.join(f.multiPicker.registryDir, 'registry.json')), registryBefore, 'Suspension leaves the registry format alone.');
  assert.equal(await signedIn(f, cookie), false);
  assert.equal((await sessions(f)).some(s => s.accountId === accountId), false);
  assert.equal(await signedIn(f, other), true, 'Other logins keep their sessions.');
  assert.deepEqual(await Promise.all(streams.map(ends)), [true, true], 'Open streams of the suspended login end.');
  assert.equal(otherStream.res.destroyed, false, 'Other logins keep their streams.');
  // The plugin key is refused with the same plain message, but kept.
  const refusedReport = await report();
  assert.equal(refusedReport.status, 403); assert.match(refusedReport.text, SUSPENDED);
  const refusedSend = await send();
  assert.equal(refusedSend.status, 403); assert.match(refusedSend.text, SUSPENDED);
  assert.equal((await f.registry()).capabilities.filter(c => c.accountId === accountId).length, 1);
  // Signing in again is refused before any session or registry write.
  const refused = await signIn(f, '91001');
  assert.equal(refused.status, 403, refused.text); assert.match(refused.text, SUSPENDED);
  assert.equal((refused.headers['set-cookie'] ?? []).some(value => /^duo_access=[^;]/.test(value)), false);
  assert.equal((await sessions(f)).some(s => s.accountId === accountId), false);
  // Suspension survives a restart.
  await f.restart();
  assert.equal((await signIn(f, '91001')).status, 403);
  const stored = JSON.parse(await readFile(path.join(f.multiPicker.registryDir, LOGIN_SUSPENSION_FILE), 'utf8'));
  assert.deepEqual(stored.accounts.map(a => a.accountId), [accountId]);

  const restored = await operate(f, 'unsuspend', accountId);
  assert.equal(restored.status, 200, restored.text); assert.deepEqual(restored.json(), { accountId, suspended: false });
  assert.equal(await signedIn(f, cookie), false, 'Unsuspending does not revive revoked sessions.');
  const again = await f.login('91001');
  assert.equal(await signedIn(f, again), true);
  assert.equal((await report()).status, 200, 'The kept plugin key reports again.');
  assert.equal((await send()).status, 200);
  assert.equal((await accountFor(f, '91001')).id, accountId);
});

test('revoking sessions signs a login out everywhere without suspending it', async t => {
  const f = await fixture(t), first = await f.login('92001'), second = await f.login('92001'), other = await f.login('92002');
  const { id: accountId } = await accountFor(f, '92001');
  assert.equal(await signedIn(f, first), true); assert.equal(await signedIn(f, second), true);
  const revoked = await operate(f, 'revoke-sessions', accountId);
  assert.equal(revoked.status, 200, revoked.text); assert.deepEqual(revoked.json(), { accountId, suspended: false, sessionsRevoked: true });
  assert.equal(await signedIn(f, first), false); assert.equal(await signedIn(f, second), false);
  assert.equal(await signedIn(f, other), true);
  assert.equal(await signedIn(f, await f.login('92001')), true, 'The login can sign in again straight away.');
});

test('login controls are private, bounded and refuse unknown logins', async t => {
  const f = await fixture(t), cookie = await f.login('93001'), { id: accountId } = await accountFor(f, '93001');
  assert.equal((await f.send('/api/operator/logins', cookie, { body: { action: 'suspend', accountId } })).status, 403);
  assert.equal((await f.send('/api/operator/logins', null, { body: { action: 'suspend', accountId } })).status, 403);
  assert.equal(await signedIn(f, cookie), true);
  for (const body of [{ action: 'delete', accountId }, { action: 'suspend' }, { action: 'suspend', accountId, extra: true }, { action: 'suspend', accountId: 7 }]) {
    assert.equal((await f.private('/api/operator/logins', { body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await operate(f, 'suspend', randomUUID())).status, 404);
  assert.equal((await operate(f, 'revoke-sessions', randomUUID())).status, 404);
  assert.equal((await operate(f, 'unsuspend', 'not-an-account')).status, 400);
  assert.equal((await operate(f, 'unsuspend', randomUUID())).status, 200, 'Unsuspending a login that is not suspended changes nothing.');
  assert.equal(await signedIn(f, cookie), true);
});

test('the operator beta-link list names the login each used link admitted', async t => {
  const f = await fixture(t, { admission: undefined });
  const issued = await f.private('/api/operator/beta-links', { body: { action: 'issue', label: 'Synthetic tester' } });
  assert.equal(issued.status, 200, issued.text);
  const unused = (await f.private('/api/operator/beta-links', { body: { action: 'list' } })).json();
  assert.equal(unused[0].accountId, null);
  const secret = new URL(issued.json().link).hash.slice(1);
  const exchanged = await f.send('/auth/beta', null, { body: { secret } });
  const continuation = exchanged.headers['set-cookie'].filter(s => s.startsWith('__Host-rs3_preauth=')).at(-1).split(';')[0];
  await f.login('94001', continuation);
  const listed = (await f.private('/api/operator/beta-links', { body: { action: 'list' } })).json();
  assert.equal(listed[0].status, 'consumed'); assert.equal(listed[0].accountId, (await accountFor(f, '94001')).id);
  assert.equal(JSON.stringify(listed).includes(secret), false); assert.equal(JSON.stringify(listed).includes('secretHash'), false);
});

test('login commands forward one account ID and the suspension store fails closed', async t => {
  const calls = [], target = randomUUID();
  for (const [command, action] of [['login-revoke-sessions', 'revoke-sessions'], ['login-suspend', 'suspend'], ['login-unsuspend', 'unsuspend']]) {
    await runLoginCommand({ command, argument: target, perform: async body => { calls.push(body); } });
    assert.deepEqual(calls.at(-1), { action, accountId: target });
    await assert.rejects(runLoginCommand({ command, perform: async () => {} }), /one registry account ID/);
    await assert.rejects(runLoginCommand({ command, argument: 'x', extra: 'y', perform: async () => {} }), /one registry account ID/);
  }
  await assert.rejects(runLoginCommand({ command: 'login-delete', argument: 'x', perform: async () => {} }), /Unknown login command/);
  const accountId = randomUUID(), now = () => 0, poison = () => {};
  createLoginSuspensions({ file: 'unused', document: { schemaVersion: 1, accounts: [{ accountId, suspendedAt: '2026-01-01T00:00:00.000Z' }] }, now, poison });
  for (const accounts of [[{ accountId: 'x', suspendedAt: '2026-01-01T00:00:00.000Z' }], [{ accountId, suspendedAt: 'later' }], [{ accountId, suspendedAt: '2026-01-01T00:00:00.000Z', note: 1 }],
    [{ accountId, suspendedAt: '2026-01-01T00:00:00.000Z' }, { accountId, suspendedAt: '2026-01-01T00:00:00.000Z' }]]) {
    assert.throws(() => createLoginSuspensions({ file: 'unused', document: { schemaVersion: 1, accounts }, now, poison }), /Invalid login suspension store/);
  }
});

test('relink codes cannot move access into or out of a suspended login', async t => {
  const f = await fixture(t), cookie = await f.login('95001'), { id: accountId } = await accountFor(f, '95001');
  assert.equal(await signedIn(f, cookie), true);
  // The login lost its only provider, as in the operator relink procedure.
  await f.restart(async () => {
    const registry = await openRegistry(f.multiPicker);
    try { await registry.unlinkIdentity(accountId, 'discord'); } finally { await registry.close(); }
  });
  const issued = await f.private('/api/operator/relink-code', { body: { accountId } });
  assert.equal(issued.status, 200, issued.text);
  assert.equal((await operate(f, 'suspend', accountId)).status, 200);
  const refusedIssue = await f.private('/api/operator/relink-code', { body: { accountId } });
  assert.equal(refusedIssue.status, 409); assert.match(refusedIssue.text, /suspended/);
  // A code issued before the suspension cannot be used while it lasts.
  const before = JSON.stringify(await f.registry());
  const url = new URL(issued.json().claimLink), opened = await f.send(url.pathname + url.search);
  assert.equal(opened.status, 303);
  const claimed = await (await f.begin('95002', opened.headers['set-cookie'][0].split(';')[0]))();
  assert.equal(claimed.status, 403, claimed.text); assert.match(claimed.text, SUSPENDED);
  assert.equal(JSON.stringify(await f.registry()), before);
});

test('unsuspending after an interrupted suspension still ends the sessions it left behind', async t => {
  const f = await fixture(t), cookie = await f.login('96001'), { id: accountId } = await accountFor(f, '96001');
  // The suspension was saved, but the service stopped before revoking sessions.
  await f.restart(() => writeFile(path.join(f.multiPicker.registryDir, LOGIN_SUSPENSION_FILE),
    JSON.stringify({ schemaVersion: 1, accounts: [{ accountId, suspendedAt: '2026-10-21T12:00:00.000Z' }] })));
  assert.equal((await sessions(f)).some(s => s.accountId === accountId), true);
  assert.equal(await signedIn(f, cookie), false, 'A leftover session is refused while suspended.');
  assert.equal((await operate(f, 'unsuspend', accountId)).status, 200);
  assert.equal((await sessions(f)).some(s => s.accountId === accountId), false);
  assert.equal(await signedIn(f, cookie), false, 'Unsuspending does not revive it.');
  assert.equal(await signedIn(f, await f.login('96001')), true);
});

test('an unsuspend sent during a suspension waits until its sessions are revoked', async () => {
  const events = [], suspended = new Set(), target = randomUUID();
  let release; const gate = new Promise(resolve => { release = resolve; });
  const registry = {
    loginSuspended: id => suspended.has(id),
    getAccount: id => id === target ? { id } : null,
    async suspendLogin(id) { events.push('suspend'); suspended.add(id); return { accountId: id, suspended: true }; },
    async unsuspendLogin(id) { events.push('unsuspend'); suspended.delete(id); return { accountId: id, suspended: false }; },
  };
  const revokeSessions = async () => { events.push('revoke:start'); await gate; events.push('revoke:end'); };
  // The suspension flag is set while sign-in callbacks are held off.
  const holdSignIns = async work => { events.push('hold'); const value = await work(); events.push('release'); return value; };
  const suspending = loginOperation({ registry, revokeSessions, holdSignIns }, { action: 'suspend', accountId: target });
  const unsuspending = loginOperation({ registry, revokeSessions, holdSignIns }, { action: 'unsuspend', accountId: target });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(events, ['hold', 'suspend', 'release', 'revoke:start'], 'The unsuspend has not started while sessions are being revoked.');
  release();
  assert.equal((await suspending).sessionsRevoked, true);
  assert.equal((await unsuspending).suspended, false);
  assert.deepEqual(events, ['hold', 'suspend', 'release', 'revoke:start', 'revoke:end', 'revoke:start', 'revoke:end', 'unsuspend']);
  // A refused request does not block the next one.
  await assert.rejects(loginOperation({ registry, revokeSessions }, { action: 'suspend' }), { status: 400 });
  assert.equal((await loginOperation({ registry, revokeSessions }, { action: 'revoke-sessions', accountId: target })).sessionsRevoked, true);
});
