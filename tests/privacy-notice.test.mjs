// @test dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fixture, origin } from './helpers/picker-routing-fixture.mjs';
import { siteNoticeSettings, siteNoticeFooter, renderPrivacyPage } from '../app/privacy-page.mjs';
import { renderSignInPage } from '../app/signin-page.mjs';
import { groupInvitePage } from '../app/group-invite-page.mjs';
import { characterMenuPage } from '../app/character-menu.mjs';

const { createServer } = await import('../app/server.mjs');
const { createGroupState } = await import('../app/core/state.mjs');
const { selectedDataset } = await import('../app/dataset-runtime.mjs');
const proxy = { Host: 'picker.example', 'X-Forwarded-For': '203.0.113.9', 'X-Forwarded-Proto': 'https' };
const definitions = { challenges: {}, chunks: { '12341': {}, '12342': {} }, walkableChunks: ['12341', '12342'], walkableChunksF2P: ['12341', '12342'] };
const noticeKeys = ['RS3_OPERATOR_CONTACT', 'RS3_STATUS_URL', 'RS3_DATA_LOCATION'];
const privacyLink = /<a href="\/privacy"[^>]*>What this site stores<\/a>/;
const generic = 'Contact the person who invited you or who runs this site.';

function get(port, route, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request(`http://127.0.0.1:${port}${route}`, { agent: false, headers: { ...proxy, ...headers } }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('error', reject); req.end();
  });
}
function withNoticeEnv(t, values) {
  const saved = noticeKeys.map(key => process.env[key]);
  for (const key of noticeKeys) delete process.env[key];
  Object.assign(process.env, values);
  t.after(() => { for (const [i, key] of noticeKeys.entries()) { if (saved[i] === undefined) delete process.env[key]; else process.env[key] = saved[i]; } });
}
async function singlePicker(t, signIn, settings = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'privacy-notice-'));
  const app = await createServer({ dataDir: path.join(root, 'game'), dataset: selectedDataset, definitions, taskMap: {},
    initialState: createGroupState([{ id: 'one', name: 'Player 1' }]), port: 0, loopbackPort: 0, loopbackRole: 'public',
    publicOrigin: origin, signIn, predictionPrewarm: false, shutdownDeadlineMs: 500, ...settings });
  await app.listen();
  t.after(async () => { await app.close(); assert.match(path.basename(root), /^privacy-notice-/); await rm(root, { recursive: true }); });
  return app.loopbackAddress().port;
}
function assertPrivacyPage(response) {
  assert.equal(response.status, 200, response.text);
  assert.equal(response.headers['cache-control'], 'private, no-store');
  assert.equal(response.headers['set-cookie'], undefined, 'reading the notice never starts a session');
  const style = response.text.match(/<style>([\s\S]*?)<\/style>/)?.[1];
  assert.ok(style, 'the notice carries its own styles');
  assert.ok(response.headers['content-security-policy'].includes(`style-src 'sha256-${createHash('sha256').update(style).digest('base64')}'`));
  assert.match(response.headers['content-type'], /^text\/html/);
  assert.match(response.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(response.headers['x-frame-options'], 'DENY');
  assert.match(response.text, /<h1 id="privacy-title">What this site stores<\/h1>/);
  assert.equal(/<script|<form|<iframe/i.test(response.text), false);
}

test('settings accept plain text and http(s) addresses and refuse markup, other schemes and overlong values', () => {
  const empty = siteNoticeSettings({});
  assert.deepEqual({ ...empty }, { contact: null, contactUrl: null, statusUrl: null, dataLocation: null, backupRetention: null });
  const configured = siteNoticeSettings({ operatorContact: ' https://chat.example/synthetic ', statusUrl: 'http://status.example/beta', dataLocation: 'Example region', backupRetentionMs: 30 * 86400000 });
  assert.equal(configured.contact, 'https://chat.example/synthetic');
  assert.equal(configured.contactUrl, 'https://chat.example/synthetic');
  assert.equal(configured.statusUrl, 'http://status.example/beta');
  assert.equal(configured.backupRetention, '30 days');
  assert.equal(siteNoticeSettings({ backupRetentionMs: 3600000 }).backupRetention, '1 hour', 'short periods are not rounded up to a day');
  assert.equal(siteNoticeSettings({ backupRetentionMs: 1000 }).backupRetention, '1 second');
  assert.equal(siteNoticeSettings({ backupRetentionMs: 500 }).backupRetention, '500 milliseconds');
  assert.equal(siteNoticeSettings({ operatorContact: 'Ask in Discord: #beta' }).contactUrl, null, 'sentences stay plain text');
  assert.equal(siteNoticeSettings({ operatorContact: 'Email desk@example.invalid' }).contact, 'Email desk@example.invalid', 'an email address is allowed');
  // Built at run time so the repository holds no URL with sign-in details in it.
  const withSignInDetails = Object.assign(new URL('https://status.example/'), { username: 'tester' }).href;
  for (const input of [{ operatorContact: '<b>operator</b>' }, { dataLocation: 'Region<script>' }, { operatorContact: 'x'.repeat(201) },
    { operatorContact: 'line\nbreak' }, { statusUrl: 'javascript:alert(1)' }, { statusUrl: 'mailto:operator@example.invalid' },
    { statusUrl: withSignInDetails }, { statusUrl: `https://status.example/${'a'.repeat(290)}` }, { statusUrl: 'not a url' },
    { operatorContact: withSignInDetails }, { operatorContact: `${withSignInDetails} (preferred)` }, { operatorContact: 'javascript:alert(1)' }, { operatorContact: ' \u0007padded' },
    { operatorContact: `Write to ${withSignInDetails.replace('https://', 'https:/')} please` }, { dataLocation: `Backups at ${withSignInDetails}` },
    { dataLocation: `Backups at (${withSignInDetails.replace('https://', 'https:/')})` },
    { backupRetentionMs: 0 }, { backupRetentionMs: 1.5 }]) {
    assert.throws(() => siteNoticeSettings(input), TypeError, JSON.stringify(input));
  }
});

test('configured values are escaped and unconfigured pages use generic wording', () => {
  const plain = renderPrivacyPage(siteNoticeSettings({}));
  assert.ok(plain.includes(generic));
  assert.match(plain, /this site has not stated a period/);
  assert.match(plain, /anyone holding a view-only link/); assert.match(plain, /plugin testing mode on/);
  assert.doesNotMatch(plain, /warranty/i, 'the notice makes no legal claims');
  assert.match(plain, /Ask the site operator where the server and its backups are kept/);
  assert.equal(plain.includes('Service status'), false);
  assert.match(plain, /cover the last 180 days/);
  const tricky = { contact: 'Ask "Synthetic" & co\'s desk', contactUrl: null, statusUrl: 'https://status.example/?a=1&b="2"', dataLocation: 'Region & "zone"', backupRetention: '1 day' };
  const page = renderPrivacyPage(tricky);
  assert.ok(page.includes('Contact the site operator: Ask &quot;Synthetic&quot; &amp; co&#39;s desk'));
  assert.ok(page.includes('href="https://status.example/?a=1&amp;b=&quot;2&quot;"'));
  assert.ok(page.includes('Region &amp; &quot;zone&quot;'));
  assert.match(page, /stated policy is to keep backup copies for about 1 day\./);
  // Even if unvalidated markup reached the renderer, it stays text.
  const forced = renderPrivacyPage({ contact: '<img src=x onerror=alert(1)>', contactUrl: null, dataLocation: '<b>x</b>' });
  assert.equal(forced.includes('<img'), false); assert.equal(forced.includes('<b>x'), false);
  const footer = siteNoticeFooter(siteNoticeSettings({ operatorContact: 'https://chat.example/synthetic', statusUrl: 'https://status.example/' }));
  assert.match(footer, /<a href="\/privacy" target="_blank" rel="noopener noreferrer">What this site stores<\/a>/, 'the notice opens beside a sign-in or beta-link exchange');
  assert.match(footer, /<a href="https:\/\/chat\.example\/synthetic" target="_blank" rel="noopener noreferrer">https:\/\/chat\.example\/synthetic<\/a>/);
  assert.match(footer, /<a href="https:\/\/status\.example\/" target="_blank" rel="noopener noreferrer">Service status<\/a>/);
  assert.ok(siteNoticeFooter(undefined).includes(generic));
});

test('sign-in, beta, group invitation and character pages link the notice', () => {
  const notice = siteNoticeSettings({ operatorContact: 'Synthetic desk' });
  for (const page of [renderSignInPage({ providers: ['discord'], notice }), renderSignInPage({ heading: 'Welcome to the beta', betaBootstrap: true, help: false, notice }),
    groupInvitePage({ providers: ['google'], signedIn: false, status: 'open', playerCount: 2, notice }),
    groupInvitePage({ providers: ['google'], signedIn: true, status: 'open', playerCount: 2, notice })]) {
    assert.match(page, privacyLink); assert.ok(page.includes('Contact the site operator: Synthetic desk'));
  }
  assert.ok(renderSignInPage({ providers: ['discord'] }).includes(generic));
  assert.match(characterMenuPage(), privacyLink);
});

for (const signIn of ['off', 'optional', 'required']) test(`single picker with sign-in ${signIn} serves the notice without a session`, async t => {
  withNoticeEnv(t, { RS3_OPERATOR_CONTACT: 'Ask in the "synthetic" channel & thread', RS3_STATUS_URL: 'https://status.example/beta' });
  const port = await singlePicker(t, signIn);
  const privacy = await get(port, '/privacy');
  assertPrivacyPage(privacy);
  assert.ok(privacy.text.includes('Ask in the &quot;synthetic&quot; channel &amp; thread'));
  assert.ok(privacy.text.includes('href="https://status.example/beta"'));
  assert.equal((await get(port, '/privacy', { 'Sec-Fetch-Dest': 'document', Accept: 'text/html' })).status, 200);
  const head = await new Promise((resolve, reject) => http.request(`http://127.0.0.1:${port}/privacy`, { method: 'HEAD', agent: false, headers: proxy }, res => {
    let bytes = 0; res.on('data', chunk => { bytes += chunk.length; }); res.on('end', () => resolve({ status: res.statusCode, bytes, headers: res.headers }));
  }).on('error', reject).end());
  assert.equal(head.status, 200); assert.equal(head.bytes, 0); assert.equal(head.headers['x-frame-options'], 'DENY');
  if (signIn !== 'off') {
    const signin = await get(port, '/auth/signin');
    assert.equal(signin.status, 200); assert.match(signin.text, privacyLink);
    assert.ok(signin.text.includes('Ask in the &quot;synthetic&quot; channel &amp; thread'));
    assert.match(signin.text, /Service status/);
  }
});

for (const [backupRetentionMs, expected] of [[30 * 86400000, /stated policy is to keep backup copies for about 30 days\./], [-1, /this site has not stated a period/]]) {
  test(`single picker with backup retention ${backupRetentionMs} starts and states only a usable period`, async t => {
    withNoticeEnv(t, {});
    const privacy = await get(await singlePicker(t, 'off', { backupRetentionMs }), '/privacy');
    assertPrivacyPage(privacy);
    assert.match(privacy.text, expected);
  });
}

test('invite-only multi-picker serves the notice to visitors and links it from entry pages', async t => {
  withNoticeEnv(t, {});
  const f = await fixture(t, { admission: undefined });
  const privacy = await f.send('/privacy');
  assertPrivacyPage(privacy);
  assert.ok(privacy.text.includes(generic));
  for (const route of ['/auth/beta', '/auth/signin']) {
    const page = await f.send(route);
    assert.equal(page.status, 200, route); assert.match(page.text, privacyLink); assert.ok(page.text.includes(generic));
  }
  const viaDocument = await f.send('/privacy', null, { headers: { 'Sec-Fetch-Dest': 'document', Accept: 'text/html' } });
  assertPrivacyPage(viaDocument);
});

test('open multi-picker serves the notice to a signed-in player and links it from Your characters', async t => {
  withNoticeEnv(t, {});
  const f = await fixture(t);
  const cookie = await f.login('90410');
  assertPrivacyPage(await f.send('/privacy', cookie));
  const characters = await f.send('/characters', cookie);
  assert.equal(characters.status, 200); assert.match(characters.text, privacyLink);
});

for (const admission of [undefined, 'open']) test(`multi-picker (${admission ?? 'invite-only'}) answers GET and HEAD anonymously and only those methods`, async t => {
  withNoticeEnv(t, {});
  const f = await fixture(t, { admission });
  const anonymous = await f.send('/privacy');
  assertPrivacyPage(anonymous);
  const signin = await f.send('/auth/signin');
  for (const header of ['permissions-policy', 'strict-transport-security']) {
    assert.ok(signin.headers[header], header); assert.equal(anonymous.headers[header], signin.headers[header], `/privacy matches the sign-in page's ${header}`);
  }
  const head = await f.send('/privacy', null, { method: 'HEAD' });
  assert.equal(head.status, 200); assert.equal(head.text, ''); assert.equal(head.headers['set-cookie'], undefined);
  const post = await f.send('/privacy', null, { body: {} });
  assert.equal(post.text.includes('What this site stores</h1>'), false, 'other methods never get the notice');
  if (admission === 'open') {
    const cookie = await f.login('90411');
    assert.equal((await f.send('/privacy', cookie)).text, anonymous.text, 'the notice is the same for everyone');
  }
});

test('invalid notice settings stop startup', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'privacy-notice-'));
  try {
    const withSignInDetails = Object.assign(new URL('https://status.example/'), { username: 'tester' }).href;
    for (const settings of [{ operatorContact: withSignInDetails }, { statusUrl: 'javascript:alert(1)' }, { dataLocation: 'Region<b>' }]) {
      await assert.rejects(async () => createServer({ dataDir: path.join(root, 'game'), dataset: selectedDataset, definitions, taskMap: {},
        initialState: createGroupState([{ id: 'one', name: 'Player 1' }]), port: 0, loopbackPort: 0, loopbackRole: 'public',
        publicOrigin: origin, signIn: 'off', predictionPrewarm: false, shutdownDeadlineMs: 500, ...settings }), TypeError, JSON.stringify(settings));
    }
  } finally { assert.match(path.basename(root), /^privacy-notice-/); await rm(root, { recursive: true }); }
});

test('About, Feedback and the Usage row link the notice in a new tab', async () => {
  const { readFile } = await import('node:fs/promises');
  const anchor = /'What this site stores'[^\n]*href: '\/privacy', target: '_blank', rel: 'noopener noreferrer'|'What this site stores'[^\n]*\.href = '\/privacy'; \w+\.target = '_blank'; \w+\.rel = 'noopener noreferrer'/;
  for (const file of ['app/web/screen-dialogs.mjs', 'app/web/feedback.mjs', 'app/web/screen-usage.mjs']) {
    assert.match(await readFile(new URL(`../${file}`, import.meta.url), 'utf8'), anchor, file);
  }
});
