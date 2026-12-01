import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { openFeedbackStore } from '../app/storage/feedback.mjs';

const root = fileURLToPath(new URL('../.local/feedback-tests/', import.meta.url));
const owner = { kind: 'master', label: 'Player' };
const reed = { kind: 'invite', inviteId: 'reed-link', memberId: 'reed', label: 'Reed' };
async function fixture(t, document) {
  await mkdir(root, { recursive: true });
  const dataDir = await mkdtemp(path.join(root, 'storage-'));
  if (document) await writeFile(path.join(dataDir, 'feedback.json'), JSON.stringify(document));
  let store = await openFeedbackStore({ dataDir });
  t.after(async () => { await store.close(); await rm(dataDir, { recursive: true, force: true }); });
  return { dataDir, get store() { return store; }, async restart() { await store.close(); store = await openFeedbackStore({ dataDir }); } };
}

test('issue links validate before writing, survive restart and preserve handled state', async t => {
  const f = await fixture(t), item = await f.store.add({ kind: 'bug', text: 'Synthetic handoff' }, reed);
  const before = await readFile(path.join(f.dataDir, 'feedback.json'), 'utf8');
  for (const issueUrl of ['http://github.com/fenerax/chunk-picker-rs3/issues/1', 'https://github.com/other/repo/issues/1',
    'https://github.com/fenerax/chunk-picker-rs3/issues/new', 'https://github.com/fenerax/chunk-picker-rs3/issues/1?x=1',
    'https://example.com/fenerax/chunk-picker-rs3/issues/1', 'https://github.com/fenerax/chunk-picker-rs3/issues/0',
    'https://github.com/fenerax/chunk-picker-rs3/issues/1\n', 'https://github.com/fenerax/chunk-picker-rs3/issues/1#fragment']) {
    assert.throws(() => f.store.setIssueUrl(item.id, issueUrl), { status: 400 });
  }
  assert.equal(await readFile(path.join(f.dataDir, 'feedback.json'), 'utf8'), before);
  const issueUrl = 'https://github.com/fenerax/chunk-picker-rs3/issues/123';
  assert.equal((await f.store.setIssueUrl(item.id, issueUrl)).status, 'new');
  await f.store.setStatus(item.id, 'done'); await f.restart();
  assert.equal(f.store.own(reed)[0].issueUrl, issueUrl); assert.equal(f.store.list()[0].status, 'done');
  const handled = await f.store.setIssueUrl(item.id, issueUrl);
  assert.equal(handled.status, 'done'); assert.equal(handled.doneAt, f.store.list()[0].doneAt);
  await f.store.setStatus(item.id, 'new'); assert.equal(f.store.list()[0].issueUrl, issueUrl);
  await assert.rejects(f.store.setIssueUrl('missing', issueUrl), { status: 404 });
});

test('seen state survives restart and acknowledges only displayed IDs, including handled notes', async t => {
  const f = await fixture(t);
  const first = await f.store.add({ kind: 'bug', text: 'First' }, reed);
  const displayed = f.store.list().map(item => item.id);
  const arrival = await f.store.add({ kind: 'idea', text: 'Racing arrival' }, reed);
  await f.store.setStatus(first.id, 'done');
  assert.deepEqual(f.store.summary(owner, true), { unread: 2 });
  assert.deepEqual(await f.store.markSeen(displayed, owner, true), { unread: 1 });
  await f.restart();
  assert.deepEqual(f.store.summary({ ...owner, label: 'New label' }, true), { unread: 1 });
  assert.equal(f.store.list().find(item => item.id === first.id).status, 'done');
  await f.store.markSeen([arrival.id], owner, true);
  assert.deepEqual(f.store.summary(owner, true), { unread: 0 });
  assert.equal(JSON.parse(await readFile(path.join(f.dataDir, 'feedback.json'), 'utf8')).seen.master.length, 2);
});

test('linked players share own notes and seen state while unrelated equal labels remain private', async t => {
  const f = await fixture(t);
  const item = await f.store.add({ kind: 'other', text: 'My note' }, reed);
  const samePlayer = { ...reed, inviteId: 'different-link', label: 'New name' };
  const unrelated = { kind: 'invite', inviteId: 'other-link', label: 'Reed' };
  assert.deepEqual(f.store.own(samePlayer).map(value => value.id), [item.id]);
  assert.deepEqual(f.store.own(unrelated), []);
  assert.deepEqual(f.store.own({ ...reed, memberId: 'another-player' }), []);
  await f.store.markSeen([item.id], reed, true);
  assert.deepEqual(f.store.summary(samePlayer, true), { unread: 0 });
  assert.deepEqual(f.store.summary(unrelated, true), { unread: 1 });
  await assert.rejects(f.store.markSeen([item.id], unrelated), { status: 400 });
  await f.store.setStatus(item.id, 'done');
  assert.equal(f.store.own(samePlayer)[0].status, 'done');
});

test('old sidecars retain invitation ownership and begin unread without label matching', async t => {
  const legacy = { id: 'legacy', kind: 'bug', text: 'Old note', status: 'new', from: { label: 'Reed', inviteId: 'legacy-link' } };
  const f = await fixture(t, { schemaVersion: 1, items: [legacy] });
  assert.deepEqual(f.store.summary(owner, true), { unread: 1 });
  assert.equal(f.store.own({ kind: 'invite', inviteId: 'legacy-link', memberId: 'reed' }).length, 1);
  assert.equal(f.store.own({ kind: 'invite', inviteId: 'other', label: 'Reed' }).length, 0);
  await f.store.markSeen(['legacy'], owner, true);
  await f.restart();
  assert.deepEqual(f.store.summary(owner, true), { unread: 0 });
  assert.throws(() => f.store.markSeen('everything', owner, true), { status: 400 });
});

test('a linked player own-list acknowledgment preserves the same member admin seen IDs', async t => {
  const f = await fixture(t);
  const other = await f.store.add({ kind: 'bug', text: 'Someone else’s report' }, owner);
  const own = await f.store.add({ kind: 'idea', text: 'My report' }, reed);
  await f.store.markSeen([other.id], reed, true);
  await f.store.markSeen([own.id], { ...reed, inviteId: 'ordinary-link' });
  assert.deepEqual(f.store.summary(reed, true), { unread: 0 });
  await f.restart();
  assert.deepEqual(f.store.summary(reed, true), { unread: 0 });
  await assert.rejects(f.store.markSeen([other.id], reed), { status: 400 });
});

test('shared operator inbox aggregates owned-picker feedback while isolating per-account own views', async t => {
  const f = await fixture(t);
  const legacyItem = await f.store.add({ kind: 'idea', text: 'Legacy note' }, { kind: 'invite', inviteId: 'leg-1', memberId: 'owner', label: 'Legacy Owner' });
  const betaA = { kind: 'account', accountId: randomUUID(), pickerId: 'p_' + 'a'.repeat(32), memberId: 'owner', label: 'Unnamed character' };
  const betaB = { kind: 'account', accountId: randomUUID(), pickerId: 'p_' + 'b'.repeat(32), memberId: 'owner', label: 'Unnamed character' };
  const itemA = await f.store.add({ kind: 'bug', text: 'Beta A bug' }, betaA);
  const itemB = await f.store.add({ kind: 'bug', text: 'Beta B bug' }, betaB);

  // Admin sees all three reports across legacy + both owned pickers.
  assert.deepEqual(f.store.list().map(i => i.id), [itemB.id, itemA.id, legacyItem.id]);
  assert.deepEqual(f.store.summary(owner, true), { unread: 3 });

  // Each owned-picker player sees ONLY their own feedback, never another group's or legacy's,
  // even when all three have memberId === 'owner' and identical labels.
  assert.deepEqual(f.store.own(betaA).map(i => i.id), [itemA.id]);
  assert.deepEqual(f.store.own(betaB).map(i => i.id), [itemB.id]);
  assert.deepEqual(f.store.own({ ...betaA, pickerId: 'p_' + 'c'.repeat(32) }).map(i => i.id), [itemA.id]);
  assert.deepEqual(f.store.own({ kind: 'invite', inviteId: 'leg-1', memberId: 'owner', label: 'Legacy Owner' }).map(i => i.id), [legacyItem.id]);

  // Admin triaging Beta A's report reflects back in Beta A's own list.
  await f.store.setStatus(itemA.id, 'done');
  assert.equal(f.store.own(betaA)[0].status, 'done');
  await assert.rejects(f.store.markSeen([itemB.id], betaA), { status: 400 });
});
