// @test dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { fixture } from './helpers/picker-routing-fixture.mjs';
import { apiPermission } from '../app/server.mjs';
import { createScreenUsage } from '../app/web/screen-usage.mjs';
import { USAGE_COUNTING_DEFAULT, USAGE_STORAGE_KEY, usageLoginKey } from '../app/web/usage-client.mjs';
import { pickerStoragePrefix } from '../app/web/screen-save-status.mjs';
import { createUsagePreferences } from '../app/storage/usage-preferences.mjs';

const loginId = '11111111-2222-4333-8444-555555555555', other = '66666666-7777-4888-8999-aaaaaaaaaaaa';
const counts = { counts: [{ id: 'settings', actor: 'viewer', device: 'desktop', day: '2026-10-21', count: 1 }] };
const scoped = character => ({ 'X-Character-Id': character.id, 'X-Picker-Id': character.placement.pickerId });
async function usageRows(f, pickerId) {
  try { return JSON.parse(await readFile(path.join(f.multiPicker.pickerRoot, pickerId, 'usage.json'), 'utf8')).counts; }
  catch (error) { if (error.code === 'ENOENT') return []; throw error; }
}
const total = rows => rows.reduce((sum, row) => sum + row.count, 0);

test('the usage default is a single constant that stays on', () => {
  assert.equal(USAGE_COUNTING_DEFAULT, true);
  assert.equal(apiPermission('POST', '/api/usage/preference'), 'usage');
  assert.equal(apiPermission('GET', '/api/usage/preference'), undefined);
});

test('a login opt-out follows sign-in, characters, other browsers and restarts; the server discards its counts', { timeout: 120000 }, async t => {
  const f = await fixture(t, { provisioningPerAccount: 10 });
  const cookie = await f.login('201');
  const first = (await f.send('/api/characters', cookie)).json().characters[0], headers = scoped(first);
  const session = await f.send('/api/session', cookie, { headers });
  assert.deepEqual(session.json().usageCounting, { scope: 'login', enabled: true });
  const accepted = await f.send('/api/usage', cookie, { headers, body: counts });
  assert.equal(accepted.status, 200, accepted.text); assert.deepEqual(accepted.json(), { accepted: true });
  assert.equal(total(await usageRows(f, first.placement.pickerId)), 1);

  for (const body of [{ enabled: 'off' }, { enabled: false, extra: true }, {}]) {
    assert.equal((await f.send('/api/usage/preference', cookie, { headers, body })).status, 400);
  }
  assert.equal((await f.send('/api/usage/preference', cookie, { headers })).status, 405);
  const off = await f.send('/api/usage/preference', cookie, { headers, body: { enabled: false } });
  assert.equal(off.status, 200, off.text); assert.deepEqual(off.json(), { usageCounting: { scope: 'login', enabled: false } });

  // A browser that has not heard about the choice yet still sends counts. They are dropped.
  const dropped = await f.send('/api/usage', cookie, { headers, body: counts });
  assert.equal(dropped.status, 200); assert.deepEqual(dropped.json(), { accepted: false, usageCounting: { scope: 'login', enabled: false } });
  assert.equal(total(await usageRows(f, first.placement.pickerId)), 1);

  // Sign out, then sign in again from a browser with no stored state.
  assert.equal((await f.send('/auth/signout', cookie, { body: {} })).status < 500, true);
  const again = await f.login('201');
  assert.deepEqual((await f.send('/api/session', again, { headers })).json().usageCounting, { scope: 'login', enabled: false });

  // Another character of the same login.
  const added = await f.send('/api/characters', again, { body: { requestId: 'second-character', runescapeName: 'Sample' } });
  assert.equal(added.status, 200, added.text);
  const second = added.json().character;
  assert.deepEqual((await f.send('/api/session', again, { headers: scoped(second) })).json().usageCounting, { scope: 'login', enabled: false });
  assert.deepEqual((await f.send('/api/usage', again, { headers: scoped(second), body: counts })).json().accepted, false);
  assert.equal(total(await usageRows(f, second.placement.pickerId)), 0);

  // Other logins keep the default.
  const someoneElse = await f.login('202');
  const theirs = (await f.send('/api/characters', someoneElse)).json().characters[0];
  assert.deepEqual((await f.send('/api/session', someoneElse, { headers: scoped(theirs) })).json().usageCounting, { scope: 'login', enabled: true });

  // A restart (or a new release) reads the same choice; the registry document itself is unchanged in shape.
  await f.restart();
  const afterRestart = await f.login('201');
  assert.deepEqual((await f.send('/api/session', afterRestart, { headers })).json().usageCounting, { scope: 'login', enabled: false });
  const registry = await f.registry();
  assert.equal(JSON.stringify(registry).includes('usage'), false);
  const stored = JSON.parse(await readFile(path.join(f.multiPicker.registryDir, 'usage-preferences.json'), 'utf8'));
  const id = registry.accounts.find(a => a.identities.some(i => i.subject === '201')).id;
  assert.deepEqual(stored, { schemaVersion: 1, choices: [{ accountId: id, enabled: false }] });

  // Opting back in works and counts are accepted again.
  const on = await f.send('/api/usage/preference', afterRestart, { headers, body: { enabled: true } });
  assert.deepEqual(on.json(), { usageCounting: { scope: 'login', enabled: true } });
  assert.deepEqual((await f.send('/api/usage', afterRestart, { headers, body: counts })).json(), { accepted: true });
  assert.equal(total(await usageRows(f, first.placement.pickerId)), 2);
  assert.deepEqual((await f.send('/api/session', afterRestart, { headers: scoped(second) })).json().usageCounting, { scope: 'login', enabled: true });
});

test('links without a registry login keep the choice in the browser', { timeout: 120000 }, async t => {
  const f = await fixture(t);
  const response = await f.private('/api/usage/preference', { body: { enabled: false } });
  assert.equal(response.status, 404, response.text);
  const session = await f.private('/api/session');
  assert.equal(session.json().usageCounting, undefined);
});

test('the preference file validates strictly and forgets deleted logins', async t => {
  const file = path.join(await mkdtemp(path.join(tmpdir(), 'usage-pref-')), 'usage-preferences.json');
  t.after(() => rm(path.dirname(file), { recursive: true }));
  for (const document of [{ schemaVersion: 2, choices: [] }, { schemaVersion: 1, choices: [{ accountId: 7, enabled: false }] },
    { schemaVersion: 1, choices: [{ accountId: loginId, enabled: 'no' }] }, { schemaVersion: 1, choices: [], extra: 1 },
    { schemaVersion: 1, choices: [{ accountId: loginId, enabled: false }, { accountId: loginId, enabled: true }] }]) {
    assert.throws(() => createUsagePreferences({ file, document }), /Invalid usage preference store/);
  }
  let poisoned = false;
  const store = createUsagePreferences({ file, poison: () => { poisoned = true; } });
  assert.equal(store.get(loginId), undefined);
  await store.set(loginId, false, () => true); await store.set(other, true, () => true);
  assert.equal(store.get(loginId), false); assert.equal(store.get(other), true);
  await store.prune(id => id !== loginId);
  assert.equal(store.get(loginId), undefined);
  assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), { schemaVersion: 1, choices: [{ accountId: other, enabled: true }] });
  assert.equal(poisoned, false);
});

// Browser side: a synthetic picker page with in-memory storage.
function memoryStorage(entries = []) {
  const map = new Map(entries);
  return { map, get length() { return map.size; }, key: index => [...map.keys()][index] ?? null,
    getItem: key => map.has(key) ? map.get(key) : null, setItem: (key, value) => map.set(key, String(value)), removeItem: key => map.delete(key) };
}
function scopedView(local, scope) {
  const prefix = pickerStoragePrefix(scope);
  return { getItem: key => local.getItem(prefix + key), setItem: (key, value) => local.setItem(prefix + key, value), removeItem: key => local.removeItem(prefix + key) };
}
function page(t, local, scope, { fail = false } = {}) {
  const requests = [];
  const c = { state: { members: [{ id: 'owner' }] }, sessionMember: 'owner',
    panelContext: { pickerSession: { fetch: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      if (fail) throw new Error('offline');
      return { ok: true, status: 200, json: async () => ({ accepted: true }) };
    } } } };
  createScreenUsage(c, { storage: scopedView(local, scope), localStorage: () => local, waitForSession: true });
  return { c, requests, settle: () => new Promise(resolve => setTimeout(resolve, 0)) };
}
const characterScope = character => JSON.stringify([loginId, character, 'p_' + '1'.repeat(32), 'owner', 'open-f2p', 'a'.repeat(64)]);
const loginSession = enabled => ({ multiPicker: true, accountId: loginId, account: { id: loginId }, usageCounting: { scope: 'login', enabled } });
const signOut = (local, scope) => { for (const key of [...local.map.keys()]) if (key.startsWith(pickerStoragePrefix(scope))) local.map.delete(key); };

test('the browser counts nothing until the session says where the choice lives', async t => {
  const local = memoryStorage(), p = page(t, local, characterScope('c1'));
  p.c.usage.pageOpened('settings'); await p.c.usage.flush();
  assert.equal(p.requests.length, 0); assert.equal(p.c.usage.enabled, false);
  p.c.usage.applySession(loginSession(true));
  p.c.usage.pageOpened('settings'); await p.c.usage.flush();
  assert.deepEqual(p.requests.map(r => r.url), ['/api/usage']);
});

test('the browser follows the login choice after sign-out, a character switch and in an empty browser', async t => {
  const local = memoryStorage(), first = characterScope('c1');
  const p = page(t, local, first); p.c.usage.applySession(loginSession(true));
  assert.equal(p.c.usage.scope, 'login');
  p.c.usage.setEnabled(false); await p.settle();
  assert.deepEqual(p.requests, [{ url: '/api/usage/preference', body: { enabled: false } }]);
  assert.equal(local.getItem(usageLoginKey(loginId)), null, 'a confirmed choice leaves nothing behind in the browser');
  signOut(local, first);
  // The server answers with the saved choice; the browser must not fall back to its default.
  for (const [storage, scope] of [[local, first], [local, characterScope('c2')], [memoryStorage(), characterScope('c3')]]) {
    const next = page(t, storage, scope); next.c.usage.applySession(loginSession(false));
    next.c.usage.pageOpened('settings'); await next.c.usage.flush();
    assert.equal(next.c.usage.enabled, false); assert.equal(next.requests.length, 0);
  }
  // Opting back in is saved for the login too.
  const back = page(t, local, first); back.c.usage.applySession(loginSession(false));
  back.c.usage.setEnabled(true); await back.settle();
  assert.deepEqual(back.requests, [{ url: '/api/usage/preference', body: { enabled: true } }]);
  assert.equal(back.c.usage.enabled, true);
});

test('an opt-out stored by an earlier release is carried over to the login, never lost', async t => {
  const scope = characterScope('c1'), elsewhere = characterScope('c9');
  const local = memoryStorage([[pickerStoragePrefix(elsewhere) + USAGE_STORAGE_KEY, 'false'], [pickerStoragePrefix(JSON.stringify([other, 'c5'])) + USAGE_STORAGE_KEY, 'false']]);
  const offline = page(t, local, scope, { fail: true }); offline.c.usage.applySession(loginSession(true));
  await offline.settle();
  assert.equal(offline.c.usage.enabled, false);
  assert.deepEqual(offline.requests, [{ url: '/api/usage/preference', body: { enabled: false } }]);
  assert.equal(local.getItem(usageLoginKey(loginId)), 'false', 'an unsent choice survives sign-out');
  assert.equal(local.getItem(pickerStoragePrefix(elsewhere) + USAGE_STORAGE_KEY), null);
  assert.equal(local.getItem(pickerStoragePrefix(JSON.stringify([other, 'c5'])) + USAGE_STORAGE_KEY), 'false', 'another login\'s choice is left alone');
  signOut(local, scope);
  const online = page(t, local, scope); online.c.usage.applySession(loginSession(true));
  await online.settle();
  assert.equal(online.c.usage.enabled, false);
  assert.deepEqual(online.requests, [{ url: '/api/usage/preference', body: { enabled: false } }]);
  assert.equal(local.getItem(usageLoginKey(loginId)), null);
});

test('without a registry login the opt-out is kept browser-wide, outside the picker scope', async t => {
  const pickerScope = 'p_' + '2'.repeat(32), local = memoryStorage([[pickerStoragePrefix(pickerScope) + USAGE_STORAGE_KEY, 'false']]);
  const p = page(t, local, pickerScope); p.c.usage.applySession({ multiPicker: true, pickerId: pickerScope });
  assert.equal(p.c.usage.scope, 'browser'); assert.equal(p.c.usage.enabled, false);
  assert.equal(local.getItem(USAGE_STORAGE_KEY), 'false');
  signOut(local, pickerScope);
  const next = page(t, local, 'p_' + '3'.repeat(32)); next.c.usage.applySession({ multiPicker: true, pickerId: 'p_' + '3'.repeat(32) });
  assert.equal(next.c.usage.enabled, false);
  next.c.usage.setEnabled(true); assert.equal(local.getItem(USAGE_STORAGE_KEY), 'true');
  assert.equal(next.requests.length, 0, 'browser-kept choices never reach the server');
});
