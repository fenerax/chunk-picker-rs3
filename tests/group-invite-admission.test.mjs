// @test dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inviteFixture } from './helpers/owner-invite-fixture.mjs';
import { groupHttpFixture } from './helpers/group-invite-http.mjs';
import { createCharacterDeletionService } from '../app/character-deletion-service.mjs';
import { createGroupInviteAdmissions, GROUP_INVITE_ADMISSION_FILE } from '../app/storage/group-invite-admissions.mjs';

const USED = /already used to create a login.*Ask the person who invited you for a new invitation/s;
const EXISTING_ONLY = /can only be accepted with a login you already have/;
const INVITE_KEYS = ['id', 'secretHash', 'issuerAccountId', 'issuerCharacterId', 'pickerId', 'reservationId', 'createdAt', 'expiresAt', 'status', 'terminalAt', 'acceptingAccountId', 'acceptingCharacterId', 'transaction'];
const missing = file => readFile(file).catch(error => { if (error.code === 'ENOENT') return null; throw error; });

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'group-invite-admission-'));
  let f, running = false;
  const start = async (overrides = {}) => { f = await inviteFixture(root, { admission: 'invite-only', ...options, ...overrides }); running = true; };
  const stop = async () => { if (running) { running = false; await f.close(); } };
  await start();
  t.after(async () => { await stop(); await rm(root, { recursive: true }); });
  const registryFile = () => path.join(f.options.registryDir, 'registry.json');
  const admissionFile = () => path.join(f.options.registryDir, GROUP_INVITE_ADMISSION_FILE);
  return {
    get f() { return f; },
    // Optionally edits the stopped files before reopening, as an operator or an earlier release would.
    async restart(overrides = {}, edit) { await stop(); await edit?.(); await start(overrides); },
    registryFile, admissionFile,
    document: async () => JSON.parse(await readFile(registryFile(), 'utf8')),
    // An absent store, as an earlier release leaves it, has no admission records.
    admission: async id => { const bytes = await missing(admissionFile()); return bytes && JSON.parse(bytes).invites.find(i => i.id === id) || null; },
    bytes: async () => [await readFile(registryFile()), await missing(admissionFile())],
    // The owner is admitted through an operator beta link, as in the invite-only beta.
    async owner(subject = 'synthetic-owner') {
      const link = await f.registry.issueBetaLink({ label: 'Synthetic owner' });
      const owner = await f.registry.firstLogin('google', subject, { betaSecret: link.secret });
      return { owner, invite: await f.registry.createGroupInvite(owner.account.id, owner.picker.id) };
    },
  };
}

test('a group invitation admits one new login; a second unknown subject is refused without any write', async t => {
  const h = await fixture(t), { owner, invite } = await h.owner(), { f } = h;
  assert.deepEqual(await h.admission(invite.id), { id: invite.id, status: 'open', accountId: null });
  const first = await f.registry.firstLogin('discord', 'synthetic-first', { groupSecret: invite.secret });
  assert.ok(first.picker, 'The admitted login still gets its solo map before review.');
  assert.deepEqual(await h.admission(invite.id), { id: invite.id, status: 'admitted', accountId: first.account.id });
  assert.deepEqual(Object.keys((await h.document()).groupInvites[0]), INVITE_KEYS, 'The registry schema is unchanged.');
  const before = await h.bytes(), accounts = f.registry.listAccounts().length, pickers = f.registry.listPickers().length;
  await assert.rejects(f.registry.firstLogin('discord', 'synthetic-second', { groupSecret: invite.secret }), e => e.status === 403 && USED.test(e.message));
  await assert.rejects(f.registry.firstLogin('google', 'synthetic-third', { groupSecret: invite.secret }), e => e.status === 403 && USED.test(e.message));
  assert.equal(f.registry.findIdentity('discord', 'synthetic-second'), null);
  assert.deepEqual(await h.bytes(), before);
  assert.equal(f.registry.listAccounts().length, accounts); assert.equal(f.registry.listPickers().length, pickers);
  // The bound login signs in again through the same link and accepts.
  const again = await f.registry.firstLogin('discord', 'synthetic-first', { groupSecret: invite.secret });
  assert.equal(again.account.id, first.account.id);
  const joined = await f.join(invite, first.account, { characterId: first.character.id });
  assert.equal(joined.message, 'Joined group');
  const placed = await h.document();
  assert.equal(placed.groupInvites[0].status, 'accepted'); assert.equal(placed.groupInvites[0].acceptingAccountId, first.account.id);
  assert.equal(placed.pickers.find(p => p.id === owner.picker.id).seats.length, 2);
  // Once accepted, a new person is told the invitation was used, without any write.
  const accepted = await h.bytes();
  await assert.rejects(f.registry.firstLogin('discord', 'synthetic-after-accept', { groupSecret: invite.secret }), e => e.status === 403 && /^This invitation was already used\. Ask the person who invited you for a new invitation\.$/.test(e.message));
  assert.deepEqual(await h.bytes(), accepted);
});

test('concurrent first logins through one invitation admit exactly one login', async t => {
  const h = await fixture(t), { invite } = await h.owner(), { f } = h;
  const before = f.registry.listAccounts().length;
  const results = await Promise.allSettled(['synthetic-a', 'synthetic-b', 'synthetic-c'].map(subject => f.registry.firstLogin('discord', subject, { groupSecret: invite.secret })));
  const admitted = results.filter(r => r.status === 'fulfilled'), refused = results.filter(r => r.status === 'rejected');
  assert.equal(admitted.length, 1); assert.equal(refused.length, 2);
  for (const r of refused) { assert.equal(r.reason.status, 403); assert.match(r.reason.message, USED); }
  assert.equal(f.registry.listAccounts().length, before + 1);
  assert.equal((await h.admission(invite.id)).accountId, admitted[0].value.account.id);
});

test('the binding survives a restart and the bound login can still review and accept afterwards', async t => {
  const h = await fixture(t), { invite } = await h.owner();
  const first = await h.f.registry.firstLogin('discord', 'synthetic-first', { groupSecret: invite.secret });
  await h.restart();
  await assert.rejects(h.f.registry.firstLogin('discord', 'synthetic-late', { groupSecret: invite.secret }), USED);
  assert.equal(h.f.registry.findIdentity('discord', 'synthetic-late'), null);
  const review = await h.f.service.review(invite.secret, first.account.id);
  assert.equal(review.invite.status, 'pending'); assert.equal(review.characters[0].eligible, true);
  assert.equal((await h.f.join(invite, first.account, { characterId: review.characters[0].id })).message, 'Joined group');
});

// The binding is durable before the login commits. An interruption before the
// commit reopens the invitation; one after it keeps the binding.
for (const seam of ['group-invite-admission-intent', 'group-invite-admission-login', 'group-invite-admission-bound']) test(`interruption at ${seam} never lets a second new login in`, async t => {
  let armed = false;
  const h = await fixture(t, { crashPoint: name => { if (armed && name === seam) throw Error('Synthetic interruption'); } }), { invite } = await h.owner();
  armed = true;
  await assert.rejects(h.f.registry.firstLogin('discord', 'synthetic-interrupted', { groupSecret: invite.secret }), /Synthetic interruption/);
  if (seam !== 'group-invite-admission-intent') {
    // On disk the login has committed with its binding already recorded.
    const account = (await h.document()).accounts.find(a => a.identities.some(i => i.subject === 'synthetic-interrupted'));
    assert.deepEqual(await h.admission(invite.id), { id: invite.id, status: seam.endsWith('bound') ? 'admitted' : 'admitting', accountId: account.id });
  }
  await h.restart({ crashPoint: undefined });
  const committed = seam !== 'group-invite-admission-intent';
  const account = h.f.registry.findIdentity('discord', 'synthetic-interrupted');
  assert.equal(Boolean(account), committed);
  assert.equal((await h.admission(invite.id)).status, committed ? 'admitted' : 'open');
  const retried = await h.f.registry.firstLogin('discord', 'synthetic-interrupted', { groupSecret: invite.secret });
  assert.equal((await h.admission(invite.id)).accountId, retried.account.id);
  if (committed) assert.equal(retried.account.id, account.id);
  await assert.rejects(h.f.registry.firstLogin('google', 'synthetic-other', { groupSecret: invite.secret }), USED);
});

test('existing logins neither bind nor need the invitation, and can still accept after it is bound', async t => {
  const h = await fixture(t), { invite } = await h.owner(), { f } = h;
  const link = await f.registry.issueBetaLink(), existing = await f.registry.firstLogin('google', 'synthetic-existing', { betaSecret: link.secret });
  const opened = await f.registry.firstLogin('google', 'synthetic-existing', { groupSecret: invite.secret });
  assert.equal(opened.account.id, existing.account.id);
  assert.equal((await h.admission(invite.id)).status, 'open', 'An existing login does not use up the new-login admission.');
  const fresh = await f.registry.firstLogin('discord', 'synthetic-fresh', { groupSecret: invite.secret });
  assert.equal((await h.admission(invite.id)).accountId, fresh.account.id);
  // The bound login reviews and walks away; the seat stays open for an existing login.
  const declined = await f.service.review(invite.secret, fresh.account.id);
  assert.equal(declined.invite.status, 'pending');
  assert.equal(f.registry.selectCharacter(fresh.account.id).placement.pickerId, fresh.picker.id);
  assert.equal((await f.join(invite, existing.account, { characterId: existing.character.id })).message, 'Joined group');
  const after = (await h.document()).groupInvites[0];
  assert.equal(after.status, 'accepted'); assert.equal(after.acceptingAccountId, existing.account.id);
  // The declining login keeps its own solo map and can sign in again.
  assert.equal((await f.registry.firstLogin('discord', 'synthetic-fresh')).account.id, fresh.account.id);
});

test('deleting the bound login before it joins does not reopen the invitation to new logins', async t => {
  const h = await fixture(t), { invite } = await h.owner(), { f } = h;
  const first = await f.registry.firstLogin('discord', 'synthetic-deleted', { groupSecret: invite.secret });
  const service = createCharacterDeletionService({ registry: f.registry, using: async (id, work) => work(await f.open(id)), purge: async () => {} });
  const input = { kind: 'account', characterId: null, pickerId: null, deleteGroup: true };
  const review = await service.review(first.account.id, input);
  await service.delete(first.account.id, { ...input, requestId: randomUUID() }, review);
  assert.equal(f.registry.getAccount(first.account.id), null);
  assert.equal(f.registry.previewGroupInvite(invite.secret).status, 'pending');
  await assert.rejects(f.registry.firstLogin('discord', 'synthetic-after-delete', { groupSecret: invite.secret }), USED);
  await assert.rejects(f.registry.firstLogin('discord', 'synthetic-deleted', { groupSecret: invite.secret }), USED);
  await h.restart();
  await assert.rejects(h.f.registry.firstLogin('google', 'synthetic-after-restart', { groupSecret: invite.secret }), USED);
});

test('invitations issued before this rule, or interrupted before being recorded, only admit existing logins', async t => {
  const h = await fixture(t), { owner, invite } = await h.owner();
  const link = await h.f.registry.issueBetaLink(), existing = await h.f.registry.firstLogin('google', 'synthetic-existing', { betaSecret: link.secret });
  // An earlier release issued the invitation and kept no admission record.
  await h.restart({}, () => rm(h.admissionFile()));
  const before = await h.bytes();
  await assert.rejects(h.f.registry.firstLogin('discord', 'synthetic-new', { groupSecret: invite.secret }), e => e.status === 403 && EXISTING_ONLY.test(e.message));
  assert.equal(h.f.registry.findIdentity('discord', 'synthetic-new'), null);
  assert.deepEqual(await h.bytes(), before);
  assert.equal((await h.f.join(invite, existing.account, { characterId: existing.character.id })).message, 'Joined group');
  // A crash between issuing an invitation and recording it fails the same way.
  let armed = true;
  await h.restart({ crashPoint: name => { if (armed && name === 'invite-created') throw Error('Synthetic interruption'); } });
  await assert.rejects(h.f.registry.createGroupInvite(owner.account.id, owner.picker.id), /Synthetic interruption/);
  armed = false; await h.restart({ crashPoint: undefined });
  const issued = (await h.document()).groupInvites.find(i => i.status === 'pending');
  assert.ok(issued); assert.equal(await h.admission(issued.id), null);
  // A fresh invitation from this release still admits one new login.
  const fresh = await h.f.registry.createGroupInvite(owner.account.id, owner.picker.id);
  assert.ok((await h.f.registry.firstLogin('discord', 'synthetic-new', { groupSecret: fresh.secret })).picker);
});

test('expiry, revocation and beta-link admission keep their existing behaviour', async t => {
  let at = Date.parse('2026-01-01T00:00:00Z');
  const h = await fixture(t, { now: () => at }), { owner, invite } = await h.owner(), { f } = h;
  await f.registry.revokeGroupInvite(owner.account.id, owner.picker.id, invite.id);
  await assert.rejects(f.registry.firstLogin('discord', 'synthetic-revoked', { groupSecret: invite.secret }), /no longer available/);
  const expiring = await f.registry.createGroupInvite(owner.account.id, owner.picker.id);
  at += 8 * 86400000;
  await assert.rejects(f.registry.firstLogin('discord', 'synthetic-expired', { groupSecret: expiring.secret }), /no longer available/);
  const link = await f.registry.issueBetaLink();
  const beta = await f.registry.firstLogin('discord', 'synthetic-beta', { betaSecret: link.secret });
  assert.ok(beta.picker);
  assert.equal((await f.registry.listBetaLinks()).find(l => l.id === link.id).status, 'consumed');
  assert.equal(JSON.parse(await readFile(h.admissionFile(), 'utf8')).invites.some(i => i.status !== 'open'), false);
});

test('open admission leaves invitations unbound, and a damaged admission store fails closed', async t => {
  const h = await fixture(t, { admission: 'open' }), { f } = h;
  const owner = await f.registry.firstLogin('google', 'synthetic-open-owner'), invite = await f.registry.createGroupInvite(owner.account.id, owner.picker.id);
  await f.registry.firstLogin('discord', 'synthetic-open-one', { groupSecret: invite.secret });
  await f.registry.firstLogin('discord', 'synthetic-open-two', { groupSecret: invite.secret });
  assert.equal((await h.admission(invite.id)).status, 'open');
  const id = randomUUID(), accountId = owner.account.id, poison = () => {};
  createGroupInviteAdmissions({ file: h.admissionFile(), document: { schemaVersion: 1, invites: [{ id, status: 'admitted', accountId }] }, poison });
  for (const invites of [[{ id, status: 'open', accountId }], [{ id, status: 'admitted', accountId: null }], [{ id, status: 'used', accountId }], [{ id: 'x', status: 'open', accountId: null }],
    [{ id, status: 'open', accountId: null, extra: 1 }], [{ id, status: 'open', accountId: null }, { id, status: 'open', accountId: null }]]) {
    assert.throws(() => createGroupInviteAdmissions({ file: h.admissionFile(), document: { schemaVersion: 1, invites }, poison }), /Invalid group invitation admission store/);
  }
  await assert.rejects(h.restart({}, () => writeFile(h.admissionFile(), JSON.stringify({ schemaVersion: 1, invites: [{ id, status: 'admitted', accountId: null }] }))), /Invalid group invitation admission store/);
});

test('the sign-in page tells a second new person the invitation was already used, without a session', async t => {
  const f = await groupHttpFixture(t), owner = await f.login('101');
  const created = await f.send('/api/group-invites', owner.cookie, {}); assert.equal(created.status, 200, created.text);
  const link = new URL(created.json().link);
  f.multiPicker.admission = 'invite-only';
  await f.restart();
  const open = async () => f.cookies(await f.send(link.pathname));
  const first = await f.login('201', await open());
  assert.equal(first.response.headers.location, '/auth/group-invite');
  // A second new person follows the same link through the provider.
  let cookie = await open();
  const begun = await f.send('/auth/discord', cookie); assert.equal(begun.status, 303, begun.text);
  cookie = f.cookies(begun, cookie);
  const state = new URL(begun.headers.location).searchParams.get('state');
  const files = [path.join(f.multiPicker.registryDir, 'registry.json'), path.join(f.multiPicker.registryDir, GROUP_INVITE_ADMISSION_FILE), path.join(f.root, 'legacy', 'invites.json')];
  const before = await Promise.all(files.map(missing));
  const refused = await f.loginCallback('202', state, cookie, new URL(begun.headers.location).searchParams.get('code_challenge'));
  assert.equal(refused.status, 403, refused.text);
  assert.match(refused.text, /already used to create a login/);
  assert.match(refused.text, /Ask the person who invited you for a new invitation/);
  assert.equal((refused.headers['set-cookie'] ?? []).some(value => value.startsWith('duo_access=') && !/duo_access=;/.test(value)), false, 'No signed-in session is issued.');
  assert.deepEqual(await Promise.all(files.map(missing)), before, 'Registry, admission record and sessions are unchanged.');
  // The first person is still signed in and can open the review.
  assert.equal((await f.send('/auth/group-invite/review', first.cookie)).status, 200);
});
