import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
process.env.RS3_DATASET = 'open-starter';
for (const key of ['RS3_PACKS_DIR', 'RS3_PACK_SELECTION', 'RS3_PUBLIC_ORIGIN', 'RS3_LOOPBACK_PORT', 'RS3_LOOPBACK_ROLE', 'RS3_SIGNIN']) delete process.env[key];
const { createServer } = await import('../app/server.mjs');
const { selectedDataset } = await import('../app/dataset-runtime.mjs');
const { createGroupState } = await import('../app/core/state.mjs');
const { createOriginalPasteUpload } = await import('../app/web/backup-transfer.mjs');
const { createOriginalMapCodeUpload } = await import('../app/web/original-map-code.mjs');
const { createScreenDialogs } = await import('../app/web/screen-dialogs.mjs');

async function fixture(t, enabled, codeEnabled = false, state) {
  const previous = process.env.RS3_ORIGINAL_IMPORT_PASTE;
  const previousCode = process.env.RS3_ORIGINAL_IMPORT_MAP_CODE;
  if (codeEnabled) process.env.RS3_ORIGINAL_IMPORT_MAP_CODE = '1'; else delete process.env.RS3_ORIGINAL_IMPORT_MAP_CODE;
  t.after(() => { if (previousCode === undefined) delete process.env.RS3_ORIGINAL_IMPORT_MAP_CODE; else process.env.RS3_ORIGINAL_IMPORT_MAP_CODE = previousCode; });
  if (enabled) process.env.RS3_ORIGINAL_IMPORT_PASTE = '1'; else delete process.env.RS3_ORIGINAL_IMPORT_PASTE;
  const root = await mkdtemp(path.join(tmpdir(), 'synthetic-original-paste-http-'));
  // Synthetic metadata provider, with the exact legacy coordinate contract.
  const dataset = { ...selectedDataset, datasetId: 'duo-legacy', datasetContractVersion: 1, identityNamespace: 'rs3', coordinateSystem: 'surface-grid-v1',
    capabilities: { ...selectedDataset.capabilities, independent: false } };
  const app = await createServer({ dataDir: path.join(root, 'data'), dataset,
    definitions: { chunks: { '12850': {}, '12594': {} }, walkableChunks: ['12850', '12594'], walkableChunksF2P: ['12850', '12594'] }, taskMap: {},
    initialState: state ?? createGroupState([{ id: 'destination', name: 'Synthetic destination' }, { id: 'other', name: 'Synthetic other' }]),
    port: 0, predictionPrewarm: false, shutdownDeadlineMs: 500 });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); if (previous === undefined) delete process.env.RS3_ORIGINAL_IMPORT_PASTE; else process.env.RS3_ORIGINAL_IMPORT_PASTE = previous; });
  await app.listen();
  const origin = new URL(app.inviteUrl).origin;
  const response = await fetch(app.inviteUrl, { redirect: 'manual' });
  const cookie = response.headers.get('set-cookie').split(';')[0];
  const request = (route, options = {}, credential = cookie) => fetch(origin + route, { ...options,
    headers: { ...(credential ? { Cookie: credential } : {}), Origin: origin, ...options.headers } });
  const json = (route, body, credential) => request(route, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, credential);
  const upload = async (route, extra = {}, credential) => {
    const payload = await createOriginalPasteUpload({ chunksText: '12850', rulesText: '{"F2P":true}', gameplayText: '{"chunkinfo":{"checkedAllTasks":{"Mining":{"t_unknown":true}}}}' },
      { memberId: 'destination', sourceMemberId: 'original_paste', ...extra }, { format: codeEnabled ? 'rs3-original-map-code' : 'rs3-original-paste' });
    return request(route, await payload.toBackupRequest(), credential);
  };
  return { app, request, json, upload };
}

test('flag defaults off on the session and rejects paste on the existing import route', async t => {
  const f = await fixture(t, false);
  assert.equal((await (await f.request('/api/session')).json()).originalPasteEnabled, false);
  const response = await f.upload('/api/member-restore/preview');
  assert.equal(response.status, 404, await response.clone().text());
  assert.equal(f.app.store.getInfo().revision, 0);
});

test('guided original export is read-only, includes selected chunks and journal, and enforces player access', async t => {
  const state = createGroupState([{ id: 'destination', name: 'Synthetic destination', unlocked: ['12850'], selected: ['12594'] }, { id: 'other', name: 'Synthetic other' }]);
  state.members[0].journal = 'Synthetic transferable journal';
  const f = await fixture(t, false, false, state);
  const response = await f.request('/api/export/original-chunks?memberId=destination');
  assert.equal(response.status, 200, await response.clone().text());
  const result = await response.json();
  assert.match(result.url, /;[0-9a-zA-Z]+$/); assert.equal(result.journal, state.members[0].journal);
  assert.equal(JSON.parse(result.rulesJSON).Extra, true);
  assert.equal(f.app.store.getInfo().revision, 0);
  const invite = await f.json('/api/invites', { label: 'Synthetic original export invite', memberId: 'other' });
  const joined = await fetch((await invite.json()).link, { redirect: 'manual' });
  assert.equal((await f.request('/api/export/original-chunks?memberId=destination', {}, joined.headers.get('set-cookie').split(';')[0])).status, 403);
});

test('map-code flag works independently of paste and still requires review, mapping and Undo', async t => {
  const f = await fixture(t, false, true);
  const session = await (await f.request('/api/session')).json();
  assert.equal(session.originalMapCodeEnabled, true); assert.equal(session.originalPasteEnabled, false);
  assert.match((await f.request('/')).headers.get('content-security-policy'), /connect-src 'self' https:\/\/chunkpickerrs3.firebaseio.com;/);
  for (const route of ['/original-map-code.mjs', '/original-map-code-worker.mjs', '/original-public.mjs']) assert.equal((await f.request(route)).status, 200);
  const noMapping = await createOriginalPasteUpload({ chunksText: '12850', rulesText: '{}' }, { memberId: 'destination' }, { format: 'rs3-original-map-code' });
  assert.equal((await (await f.request('/api/member-restore/preview', await noMapping.toBackupRequest())).json()).mappingRequired, true);
  assert.equal((await f.upload('/api/member-restore', { expectedRevision: 0 })).status, 409);
  const review = await (await f.upload('/api/member-restore/preview')).json();
  assert.ok(review.previewToken); assert.equal(f.app.store.getInfo().revision, 0);
  assert.equal((await f.upload('/api/member-restore', { expectedRevision: 0, previewToken: review.previewToken })).status, 200);
  assert.deepEqual(f.app.store.getState().members[0].unlocked, ['12850']);
  assert.equal((await f.json('/api/command', { command: { type: 'undo' }, expectedRevision: 1 })).status, 200);
  assert.deepEqual(f.app.store.getState().members[0].unlocked, []);
  assert.equal((await f.upload('/api/member-restore', { expectedRevision: 0, previewToken: review.previewToken })).status, 409);
  const invite = await f.json('/api/invites', { label: 'Synthetic map-code invitation', memberId: 'other' });
  const joined = await fetch((await invite.json()).link, { redirect: 'manual' });
  assert.equal((await f.upload('/api/member-restore/preview', {}, joined.headers.get('set-cookie').split(';')[0])).status, 403);
});

test('paste flag cannot enable map-code imports and flag-off policy stays same-origin', async t => {
  const f = await fixture(t, true);
  assert.equal((await (await f.request('/api/session')).json()).originalMapCodeEnabled, false);
  assert.match((await f.request('/')).headers.get('content-security-policy'), /connect-src 'self';/);
  const payload = await createOriginalPasteUpload({ chunksText: '12850', rulesText: '{}' }, { memberId: 'destination' }, { format: 'rs3-original-map-code' });
  assert.equal((await f.request('/api/member-restore/preview', await payload.toBackupRequest())).status, 404);
});

test('map-code capture with unlocked subsections previews and applies whole cells with exact archive evidence', async t => {
  const f = await fixture(t, false, true);
  const source = { chunks: { unlocked: { '*fb*_12850': '12850', '*fb*_12850-1': '12850-1' } }, rules: { F2P: true } };
  const payload = await createOriginalMapCodeUpload('synthetic303', {}, { memberId: 'destination', sourceMemberId: 'original_paste' }, {
    fetchImpl: async url => Response.json(source[new URL(url).pathname.split('/').at(-1).replace('.json', '')] ?? null),
  });
  const preview = await f.request('/api/member-restore/preview', await payload.toBackupRequest());
  assert.equal(preview.status, 200, await preview.clone().text());
  payload.previewToken = (await preview.json()).previewToken; payload.expectedRevision = 0;
  const applied = await f.request('/api/member-restore', await payload.toBackupRequest());
  assert.equal(applied.status, 200, await applied.clone().text());
  assert.deepEqual(f.app.store.getState().members[0].unlocked, ['12850']);
  const backup = await (await f.request('/api/backup')).json();
  assert.deepEqual(JSON.parse(backup.state.provenance.originalPasteImports[0].gameplayText), source);
});

test('flag-on HTTP preview/apply requires reviewed bytes and destination, retains evidence, and supports Undo', async t => {
  const f = await fixture(t, true);
  assert.equal((await (await f.request('/api/session')).json()).originalPasteEnabled, true);
  assert.equal((await f.upload('/api/member-restore', { expectedRevision: 0 })).status, 409);
  const response = await f.upload('/api/member-restore/preview');
  assert.equal(response.status, 200, await response.clone().text());
  const preview = await response.json();
  assert.ok(preview.previewToken);
  assert.equal(preview.transferReport.rules[0].key, 'F2P');
  const applied = await f.upload('/api/member-restore?view=play-v1', { expectedRevision: 0, previewToken: preview.previewToken });
  assert.equal(applied.status, 200, await applied.clone().text());
  assert.equal((await applied.json()).state.members[0].unlocked[0], '12850');
  assert.equal((await (await f.request('/api/backups')).json()).backups.length, 1);
  const backup = await (await f.request('/api/backup')).json();
  assert.match(backup.state.provenance.originalPasteImports[0].gameplayText, /t_unknown/);
  const undo = await f.json('/api/command?view=play-v1', { command: { type: 'undo' }, expectedRevision: 1 });
  assert.equal(undo.status, 200, await undo.clone().text());
  assert.deepEqual(f.app.store.getState().members[0].unlocked, []);
  assert.equal((await f.upload('/api/member-restore', { expectedRevision: 0, previewToken: preview.previewToken })).status, 409);
  const invite = await f.json('/api/invites', { label: 'Synthetic player invitation', memberId: 'other' });
  assert.equal(invite.status, 201, await invite.clone().text());
  const joined = await fetch((await invite.json()).link, { redirect: 'manual' });
  const cookie = joined.headers.get('set-cookie').split(';')[0];
  assert.equal((await f.upload('/api/member-restore/preview', {}, cookie)).status, 403);
});

function dialogFixture(enabled, overrides = {}) {
  const nodes = [];
  const el = (tag, text = '') => {
    const node = { tag, text, textContent: text, id: `synthetic-node-${nodes.length}`, children: [], value: '', checked: false, hidden: false, disabled: false, listeners: {},
      append(...children) { this.children.push(...children); }, prepend(...children) { this.children.unshift(...children); },
      replaceChildren(...children) { this.children = children; }, setAttribute() {}, addEventListener(event, callback) { this.listeners[event] = callback; } };
    nodes.push(node); return node;
  };
  const c = { el, originalPasteEnabled: enabled, state: createGroupState([{ id: 'destination', name: 'Synthetic player' }]),
    sessionAdmin: true, sessionMember: 'destination', canWrite: () => true, dataset: { capabilities: {} }, advanced: () => false,
    input: type => Object.assign(el('input'), { type, files: [] }),
    select: (options, value) => Object.assign(el('select'), { options, value }), field: (label, node) => Object.assign(el('label', label), { control: node, firstChild: { id: 'synthetic-label' } }),
    button: (text, click) => Object.assign(el('button', text), { click }), $: () => null, openDialog() {}, notice() {}, ...overrides };
  createScreenDialogs(c); c.openDialog = () => {}; c.backupDialog();
  return { c, nodes };
}
test('original entry is absent when off; flag-on UI labels fields and defaults both optional imports off', () => {
  assert.ok(!dialogFixture(false).nodes.some(node => node.tag === 'button' && node.text === 'Import from the original chunk picker'));
  const { nodes } = dialogFixture(true);
  const entry = nodes.find(node => node.tag === 'button' && node.text === 'Import from the original chunk picker');
  assert.ok(entry); entry.click();
  const labels = nodes.filter(node => node.tag === 'label');
  assert.ok(labels.some(node => node.text.startsWith('Rules JSON')));
  for (const node of labels.filter(node => node.text.startsWith('Import '))) assert.equal(node.control.checked, false);
  assert.equal(nodes.find(node => node.tag === 'input' && node.type === 'file').disabled, true);
});

test('move dialog offers ordered backup, chunk, rules and journal controls with selectable copy fallbacks', async () => {
  const { nodes, c } = dialogFixture(false, {
    api: async () => ({ url: 'https://gitgeddes.github.io/ChunkPicker/?fv', rulesJSON: '{"Extra":true}', journal: 'Synthetic journal', message: 'Synthetic replacement warning', resetRules: [], appOnlyRules: [] }) });
  c.beginDialogRequest = () => 1; c.dialogCurrent = () => true;
  await nodes.find(node => node.text === 'Move to the original picker').click();
  assert.deepEqual(nodes.filter(node => node.tag === 'h3' && /^\d\./.test(node.text)).map(node => node.text), ['1. Keep a full backup', '2. Import the chunk link', '3. Import the rules', '4. Paste the journal', '5. Review before playing']);
  assert.equal(nodes.filter(node => node.tag === 'textarea' && node.readOnly).length, 3);
  assert.ok(nodes.filter(node => node.tag === 'summary' && node.text === 'What transfers each way').length >= 2);
});

test('map-code entry is separately gated and can switch back to backup import', () => {
  assert.ok(!dialogFixture(true).nodes.some(node => node.text === 'Import by original map code'));
  const { nodes } = dialogFixture(false, { originalMapCodeEnabled: true });
  nodes.find(node => node.text === 'Import by original map code').click();
  assert.ok(nodes.find(node => node.tag === 'label' && node.text === 'Original map code'));
  const file = nodes.find(node => node.tag === 'input' && node.type === 'file');
  assert.equal(file.disabled, true);
  nodes.find(node => node.text === 'Use a full backup instead').click();
  assert.equal(file.disabled, false);
});

test('paste destinations follow member-restore authorization even for a non-admin picker owner', () => {
  const state = createGroupState([{ id: 'destination', name: 'Synthetic destination' }, { id: 'other', name: 'Synthetic other' }]);
  for (const [sessionAdmin, sessionMember, owner, expected] of [
    [true, 'destination', false, ['destination', 'other']],
    [true, 'destination', true, ['destination', 'other']],
    [false, 'other', false, ['other']],
    [false, 'other', true, ['destination', 'other']],
    [false, undefined, true, ['destination', 'other']],
  ]) {
    const { nodes } = dialogFixture(true, { state, sessionAdmin, sessionMember, panelContext: { account: { isOwner: () => owner } } });
    const selector = nodes.find(node => node.tag === 'label' && node.text === 'Destination player').control;
    assert.deepEqual(selector.options.map(option => option.value), expected);
  }
});
