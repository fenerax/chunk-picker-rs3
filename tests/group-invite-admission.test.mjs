// @test dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inviteFixture } from './helpers/owner-invite-fixture.mjs';
import { groupHttpFixture } from './helpers/group-invite-http.mjs';
import { createCharacterDeletionService } from '../app/character-deletion-service.mjs';
import { validateGroupInvites } from '../app/storage/group-invites.mjs';

const USED = /already used to create a login.*Ask the person who invited you for a new invitation/s;

async function fixture(t, options = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'group-invite-admission-'));
  let f = await inviteFixture(root, { admission: 'invite-only', ...options });
  t.after(async () => { await f.close(); await rm(root, { recursive: true }); });
  const registryFile = () => path.join(f.options.registryDir, 'registry.json');
  return {
    get f() { return f; },
    async restart() { await f.close(); f = await inviteFixture(root, { admission: 'invite-only', ...options }); },
    registryFile,
    document: async () => JSON.parse(await readFile(registryFile(), 'utf8')),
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
  const first = await f.registry.firstLogin('discord', 'synthetic-first', { groupSecret: invite.secret });
  assert.ok(first.picker, 'The admitted login still gets its solo map before review.');
  const bound = (await h.document()).groupInvites[0];
  assert.equal(bound.status, 'pending'); assert.equal(bound.admittedAccountId, first.account.id);
  const before = await readFile(h.registryFile()), accounts = f.registry.listAccounts().length, pickers = f.registry.listPickers().length;
  await assert.rejects(f.registry.firstLogin('discord', 'synthetic-second', { groupSecret: invite.secret }), e => e.status === 403 && USED.test(e.message));
  await assert.rejects(f.registry.firstLogin('google', 'synthetic-third', { groupSecret: invite.secret }), e => e.status === 403 && USED.test(e.message));
  assert.equal(f.registry.findIdentity('discord', 'synthetic-second'), null);
  assert.deepEqual(await readFile(h.registryFile()), before);
  assert.equal(f.registry.listAccounts().length, accounts); assert.equal(f.registry.listPickers().length, pickers);
  // The bound login signs in again through the same link and accepts.
  const again = await f.registry.firstLogin('discord', 'synthetic-first', { groupSecret: invite.secret });
  assert.equal(again.account.id, first.account.id);
  const joined = await f.join(invite, first.account, { characterId: first.character.id });
  assert.equal(joined.message, 'Joined group');
  const placed = await h.document();
  assert.equal(placed.groupInvites[0].status, 'accepted'); assert.equal(placed.groupInvites[0].acceptingAccountId, first.account.id);
  assert.equal(placed.pickers.find(p => p.id === owner.picker.id).seats.length, 2);
});

test('concurrent first logins through one invitation admit exactly one login', async t => {
  const h = await fixture(t), { invite } = await h.owner(), { f } = h;
  const before = f.registry.listAccounts().length;
  const results = await Promise.allSettled(['synthetic-a', 'synthetic-b', 'synthetic-c'].map(subject => f.registry.firstLogin('discord', subject, { groupSecret: invite.secret })));
  const admitted = results.filter(r => r.status === 'fulfilled'), refused = results.filter(r => r.status === 'rejected');
  assert.equal(admitted.length, 1); assert.equal(refused.length, 2);
  for (const r of refused) { assert.equal(r.reason.status, 403); assert.match(r.reason.message, USED); }
  assert.equal(f.registry.listAccounts().length, before + 1);
  assert.equal((await h.document()).groupInvites[0].admittedAccountId, admitted[0].value.account.id);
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

test('existing logins neither bind nor need the invitation, and can still accept after it is bound', async t => {
  const h = await fixture(t), { invite } = await h.owner(), { f } = h;
  const link = await f.registry.issueBetaLink(), existing = await f.registry.firstLogin('google', 'synthetic-existing', { betaSecret: link.secret });
  const opened = await f.registry.firstLogin('google', 'synthetic-existing', { groupSecret: invite.secret });
  assert.equal(opened.account.id, existing.account.id);
  assert.equal((await h.document()).groupInvites[0].admittedAccountId, undefined, 'An existing login does not use up the new-login admission.');
  const fresh = await f.registry.firstLogin('discord', 'synthetic-fresh', { groupSecret: invite.secret });
  assert.equal((await h.document()).groupInvites[0].admittedAccountId, fresh.account.id);
  // The bound login reviews and walks away; the seat stays open for an existing login.
  const declined = await f.service.review(invite.secret, fresh.account.id);
  assert.equal(declined.invite.status, 'pending');
  assert.equal(f.registry.selectCharacter(fresh.account.id).placement.pickerId, fresh.picker.id);
  assert.equal((await f.join(invite, existing.account, { characterId: existing.character.id })).message, 'Joined group');
  const after = (await h.document()).groupInvites[0];
  assert.equal(after.status, 'accepted'); assert.equal(after.acceptingAccountId, existing.account.id);
  assert.equal(after.admittedAccountId, fresh.account.id);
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
  assert.equal((await h.document()).groupInvites.some(i => i.admittedAccountId), false);
});

test('open admission leaves invitations unbound, and a malformed binding fails closed', async t => {
  const h = await fixture(t, { admission: 'open' }), { f } = h;
  const owner = await f.registry.firstLogin('google', 'synthetic-open-owner'), invite = await f.registry.createGroupInvite(owner.account.id, owner.picker.id);
  await f.registry.firstLogin('discord', 'synthetic-open-one', { groupSecret: invite.secret });
  await f.registry.firstLogin('discord', 'synthetic-open-two', { groupSecret: invite.secret });
  const doc = await h.document();
  assert.equal(doc.groupInvites[0].admittedAccountId, undefined);
  validateGroupInvites({ ...doc, groupInvites: [{ ...doc.groupInvites[0], admittedAccountId: owner.account.id }] });
  for (const admittedAccountId of ['not-an-account', null, 7]) {
    assert.throws(() => validateGroupInvites({ ...doc, groupInvites: [{ ...doc.groupInvites[0], admittedAccountId }] }), /Invalid group invitation registry/);
  }
});

test('the sign-in page tells a second new person the invitation was already used', async t => {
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
  const before = await f.document();
  const refused = await f.loginCallback('202', state, cookie, new URL(begun.headers.location).searchParams.get('code_challenge'));
  assert.equal(refused.status, 403, refused.text);
  assert.match(refused.text, /already used to create a login/);
  assert.match(refused.text, /Ask the person who invited you for a new invitation/);
  assert.deepEqual(await f.document(), before);
  // The first person is still signed in and can open the review.
  assert.equal((await f.send('/auth/group-invite/review', first.cookie)).status, 200);
});
