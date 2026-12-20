// @test quick
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

process.env.RS3_DATASET ??= 'open-f2p';
const { createServer } = await import('../app/server.mjs');
const { createGroupState } = await import('../app/core/state.mjs');
const { MAX_UNLOCK_CHUNKS } = await import('../app/core/unlock-chunks.mjs');

// In-bounds cells of the open-f2p surface grid (regions x 50, y 50-55).
const chunks = ['12850', '12851', '12852', '12853', '12854', '12855'];

test('unlock-chunks over HTTP: viewer refusal, single-unlock permissions, atomic refusal, cap, conflict and one Undo', async t => {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'rs3-unlock-chunks-'));
  const initial = createGroupState([{ id: 'actor1', name: 'Player', unlocked: ['12850'] }, { id: 'reed', name: 'Reed' }]);
  initial.members[0].pendingRoll = ['12855'];
  const app = await createServer({ dataDir: directory, definitions: { chunks: Object.fromEntries(chunks.map(id => [id, {}])), walkableChunks: chunks, walkableChunksF2P: chunks },
    taskMap: {}, initialState: initial, port: 0, predictionPrewarm: false });
  await app.listen();
  t.after(async () => { await app.close(); await rm(directory, { recursive: true, force: true }); });
  const origin = `http://127.0.0.1:${app.address().port}`;
  const api = (route, body, cookie) => fetch(`${origin}${route}`, { redirect: 'manual', method: body === undefined ? 'GET' : 'POST',
    headers: { ...(cookie ? { Cookie: cookie } : { Authorization: `Bearer ${app.store.getAccessToken()}` }),
      ...(body === undefined ? {} : { 'Content-Type': 'application/json', Origin: origin }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const invite = async input => {
    const response = await api('/api/invites', input); assert.equal(response.status, 201);
    const joined = await fetch(`${origin}${new URL((await response.json()).link).pathname}`, { redirect: 'manual' });
    return joined.headers.get('set-cookie').split(';')[0];
  };
  const player = await invite({ label: 'Unlock player', memberId: 'actor1' });
  const partner = await invite({ label: 'Unlock partner', memberId: 'reed' });
  const viewer = await invite({ label: 'Unlock viewer', viewer: true });
  for (const asset of ['unlock-chunks.mjs', 'core/unlock-chunks.mjs']) {
    const response = await api(`/${asset}`, undefined, viewer);
    assert.equal(response.status, 200, asset); assert.match(response.headers.get('content-type'), /javascript/);
  }
  const unlock = (chunkIds, memberId = 'actor1') => ({ type: 'unlock-chunks', memberId, chunkIds });
  const send = (command, cookie = player, expectedRevision = app.store.getState().revision) => api('/api/command', { command, expectedRevision }, cookie);

  const before = app.store.getState();
  assert.equal((await send(unlock(['12851']), viewer)).status, 403, 'viewer refused');
  const anonymous = await fetch(`${origin}/api/command`, { method: 'POST', redirect: 'manual',
    headers: { 'Content-Type': 'application/json', Origin: origin }, body: JSON.stringify({ command: unlock(['12851']), expectedRevision: before.revision }) });
  assert.equal(anonymous.status, 401, 'a request without a session is refused');
  for (const [chunkIds, message] of [[['12851', '99999'], /Chunk 99999 is outside the known surface world/], [['12851', '12855'], /pending roll/],
    [['12851', '12851'], /Chunk 12851 is listed twice/], [['12850'], /already unlocked/], [[], /List the chunks to unlock/], [['12851', 12852], /chunkIds\[1\] must be/]]) {
    const response = await send(unlock(chunkIds)), body = await response.json();
    assert.equal(response.status, 400, JSON.stringify(chunkIds));
    assert.match(body.message, message, JSON.stringify(chunkIds));
  }
  const tooMany = Array.from({ length: MAX_UNLOCK_CHUNKS + 1 }, (_, index) => String(20000 + index));
  const capped = await send(unlock(tooMany));
  assert.equal(capped.status, 400); assert.match((await capped.json()).message, new RegExp(`at most ${MAX_UNLOCK_CHUNKS}`));
  assert.equal(app.store.getState().revision, before.revision, 'refusals save nothing');
  assert.deepEqual(app.store.getState().members, before.members, 'no chunk from a refused list is unlocked');

  const stale = await send(unlock(['12851']), player, before.revision + 5);
  assert.equal(stale.status, 409, 'a save that arrived first refuses the list');
  assert.equal((await stale.json()).state.revision, before.revision, 'the conflict returns the latest state to review against');

  const saved = await send(unlock(['12851', '12852', '12850', '12853']));
  assert.equal(saved.status, 200, JSON.stringify(await saved.clone().json()));
  let state = app.store.getState();
  assert.equal(state.revision, before.revision + 1, 'one revision');
  assert.equal(state.history.length, before.history.length + 1, 'one History entry');
  assert.equal(state.history.at(-1).type, 'unlock-chunks');
  assert.deepEqual(state.history.at(-1).command.chunkIds, ['12851', '12852', '12853']);
  assert.deepEqual(state.members[0].unlocked, ['12850', '12851', '12852', '12853']);
  assert.equal((await send(unlock(['12854']), player, before.revision)).status, 409, 'a review of an older revision is refused');
  assert.equal(app.store.getState().revision, state.revision);

  const undone = await send({ type: 'undo' });
  assert.equal(undone.status, 200, JSON.stringify(await undone.clone().json()));
  state = app.store.getState();
  assert.deepEqual(state.members, before.members, 'Undo restores the previous map exactly');

  // Same permissions as a single unlock: a player link may unlock on the partner's map.
  const single = await send({ type: 'set-chunk', memberId: 'actor1', chunkId: '12854', status: 'unlocked' }, partner);
  const bulk = await send(unlock(['12851'], 'actor1'), partner);
  assert.equal(bulk.status, single.status, 'unlock-chunks follows set-chunk permissions');
  assert.equal(bulk.status, 200, JSON.stringify(await bulk.clone().json()));
  assert.equal((await send(unlock(['12852'], 'reed'), null)).status, 200, 'the admin link may unlock for either player');
  assert.deepEqual(app.store.getState().members[1].unlocked, ['12852']);
});
