import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../.local/signin-tests/', import.meta.url));
process.env.RS3_DATASET = 'open-f2p';
for (const key of ['RS3_PACKS_DIR', 'RS3_PACK_SELECTION', 'RS3_DATASET_PROFILE', 'RS3_DATASET_PROFILE_SHA256',
  'RS3_PRIVATE_ADDON', 'RS3_PRIVATE_ADDON_SHA256', 'RS3_PUBLIC_ORIGIN', 'RS3_LOOPBACK_PORT', 'RS3_LOOPBACK_ROLE',
  'RS3_TERRAIN_ASSETS_DIR', 'RS3_ICON_ASSETS_DIR', 'RS3_STARTUP_TIMING_LOG', 'RS3_SIGNIN', 'RS3_ADMIN_ACCOUNT_IDS',
  'RS3_DISCORD_CLIENT_ID', 'RS3_DISCORD_CLIENT_SECRET_FILE', 'RS3_GOOGLE_CLIENT_ID', 'RS3_GOOGLE_CLIENT_SECRET_FILE']) delete process.env[key];
process.env.RS3_GAME_DATA_DIR = path.join(root, 'unused-game-data');
process.env.RS3_MAP_ASSETS_DIR = path.join(root, 'unused-map-assets');
const { createServer } = await import('../app/server.mjs');
const { MAX_GLOBAL_SESSIONS } = await import('../app/storage/invites.mjs');
const { selectedDataset } = await import('../app/dataset-runtime.mjs');
const { createGroupState } = await import('../app/core/state.mjs');

const publicOrigin = 'https://picker.example';
const proxy = { Host: 'picker.example', 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Proto': 'https' };
const definitions = { chunks: { '11825': { Name: 'Port Sarim' }, '11569': { Name: 'Musa Point' } }, challenges: {},
  walkableChunks: ['11825', '11569'], walkableChunksF2P: ['11825', '11569'] };
const endpoints = {
  discord: { authorize: 'https://discord.com/oauth2/authorize', token: 'https://discord.com/api/oauth2/token', user: 'https://discord.com/api/users/@me' },
  google: { authorize: 'https://accounts.google.com/o/oauth2/v2/auth', token: 'https://oauth2.googleapis.com/token' },
};
const invented = label => `${label}-${randomBytes(18).toString('hex')}`;
const digest = value => createHash('sha256').update(value).digest('base64url');
const responseJSON = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const jwt = claims => [Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url'),
  Buffer.from(JSON.stringify(claims)).toString('base64url'), Buffer.from('fixture-signature').toString('base64url')].join('.');

function httpRequest(origin, route, { body, method = body === undefined ? 'GET' : 'POST', headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const requestHeaders = Object.fromEntries(Object.entries({ ...(bytes === undefined ? {} : {
      'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bytes), Origin: origin,
    }), ...headers }).filter(([, value]) => value !== undefined));
    const req = http.request(origin + route, { method, agent: false, headers: requestHeaders }, res => {
      const chunks = []; res.on('data', chunk => chunks.push(chunk)); res.on('error', reject);
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolve({ status: res.statusCode, headers: new Headers(Object.entries(res.headers).flatMap(([key, value]) =>
          (Array.isArray(value) ? value : [value]).map(item => [key, item]))), cookies: res.headers['set-cookie'] ?? [],
        text: async () => text, json: async () => JSON.parse(text) });
      });
    });
    req.setTimeout(10000, () => req.destroy(new Error(`Timed out: ${method} ${route.split('?')[0]}`)));
    req.on('error', reject); req.end(bytes);
  });
}

function providerFixture(config, clock) {
  const grants = new Map(), access = new Map(), calls = [], sensitive = [], exchanges = [], responses = [];
  function reply(document, record, options) {
    if (record.timeout) return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(new DOMException('Fixture timeout', 'AbortError')), { once: true });
      clock.advance(9999); assert.equal(options.signal.aborted, false);
      clock.advance(1); assert.equal(options.signal.aborted, true);
    });
    const bytes = Buffer.from(JSON.stringify(document));
    if (record.oversized === 'content-length') {
      const result = new Response(bytes, { headers: { 'Content-Length': String(64 * 1024 + 1) } });
      responses.push(result); return result;
    }
    if (record.oversized === 'streamed') {
      const result = new Response(new ReadableStream({ start(controller) {
        controller.enqueue(bytes);
        controller.enqueue(new Uint8Array(32 * 1024).fill(32));
        controller.enqueue(new Uint8Array(32 * 1024).fill(32));
        controller.close();
      } }));
      assert.equal(result.headers.has('content-length'), false); responses.push(result); return result;
    }
    return responseJSON(document);
  }
  function grant(provider, authorization, { subject = provider === 'discord' ? String(10n ** 17n + 1n) : 'fixture-google-subject', ...overrides } = {}) {
    const code = invented('fixture-code'); sensitive.push(code);
    sensitive.push(...['state', 'nonce'].map(key => authorization.searchParams.get(key)).filter(Boolean));
    grants.set(code, { provider, subject, authorization, ...overrides }); return code;
  }
  async function fetch(url, options = {}) {
    const target = String(url); calls.push(target);
    const provider = Object.keys(endpoints).find(name => endpoints[name].token === target);
    if (provider) {
      assert.equal(options.method, 'POST');
      const form = new URLSearchParams(options.body), record = grants.get(form.get('code'));
      assert.ok(record, 'Only a code generated by this fake provider may be exchanged'); assert.equal(record.provider, provider);
      assert.equal(form.get('grant_type'), 'authorization_code'); assert.equal(form.get('client_id'), config[provider].id);
      assert.equal(form.get('client_secret'), config[provider].secret);
      assert.equal(form.get('redirect_uri'), `${publicOrigin}/auth/${provider}/callback`);
      assert.match(form.get('code_verifier') ?? '', /^[A-Za-z0-9._~-]{43,128}$/);
      const expectedChallenge = record.pkceMismatch ? digest('fixture-other-verifier') : record.authorization.searchParams.get('code_challenge');
      if (digest(form.get('code_verifier')) !== expectedChallenge) return responseJSON({ error: 'invalid_grant' }, 400);
      assert.equal(digest(form.get('code_verifier')), record.authorization.searchParams.get('code_challenge'));
      sensitive.push(form.get('code_verifier'));
      exchanges.push(form);
      if (record.tokenFailure) return responseJSON({ error: 'invalid_grant', error_description: invented('fixture-private-provider-error') }, 400);
      const accessValue = invented('fixture-access'), refreshValue = invented('fixture-refresh'); sensitive.push(accessValue, refreshValue);
      access.set(accessValue, record);
      if (provider === 'discord') return reply({ access_token: accessValue, refresh_token: refreshValue, token_type: 'Bearer' }, record.profileFailure ? {} : record, options);
      const claims = { iss: 'https://accounts.google.com', aud: config.google.id, sub: record.subject,
        nonce: record.authorization.searchParams.get('nonce'), iat: Math.floor(clock.now() / 1000), exp: Math.floor(clock.now() / 1000) + 3600,
        email: 'fixture-profile@example.invalid', name: 'Fixture private profile', picture: 'https://profile.example.invalid/avatar', ...record.claims };
      const idValue = jwt(claims); sensitive.push(idValue);
      return reply({ access_token: accessValue, refresh_token: refreshValue, id_token: idValue, token_type: 'Bearer' }, record, options);
    }
    if (target === endpoints.discord.user) {
      const authorization = new Headers(options.headers).get('authorization') ?? '', record = access.get(authorization.replace(/^Bearer /i, ''));
      assert.ok(record, 'Discord identity must be fetched with this exchange access credential');
      return reply({ id: record.subject, username: 'fixture-private-username', global_name: 'Fixture private profile',
        email: 'fixture-profile@example.invalid', avatar: 'fixture-private-avatar' }, record.profileFailure ? record : {}, options);
    }
    throw new Error('The fake provider refuses every unlisted URL.');
  }
  return { fetch, grant, calls, sensitive, exchanges, responses };
}

async function fixture(t, mode = 'optional', rateLimits = {}, { multiPicker = false, gallery = false } = {}) {
  await mkdir(root, { recursive: true });
  const directory = await mkdtemp(path.join(root, 'server-')), dataDir = path.join(directory, 'game');
  const multiPickerConfig = { admission: 'open', registryDir: path.join(directory, 'registry'), pickerRoot: path.join(directory, 'pickers'), tombstoneDir: path.join(directory, 'ledger') };
  let currentMultiPicker = multiPicker;
  const config = {}, envKeys = [], oldEnvironment = new Map(), browserSecrets = [];
  for (const provider of ['discord', 'google']) {
    const prefix = `RS3_${provider.toUpperCase()}_CLIENT_`, file = path.join(directory, `${provider}-secret`);
    config[provider] = { id: `fixture-${provider}-client`, secret: invented(`fixture-${provider}`) };
    await writeFile(file, config[provider].secret);
    for (const [key, value] of [[prefix + 'ID', config[provider].id], [prefix + 'SECRET_FILE', file]]) {
      oldEnvironment.set(key, process.env[key]); process.env[key] = value; envKeys.push(key);
    }
  }
  const timers = new Map();
  const clock = { value: Date.now(), now() { return this.value; },
    setTimeout(callback, ms) { assert.equal(ms, 10000); const timer = {}; timers.set(timer, { callback, at: clock.now() + ms }); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
    advance(ms) { this.value += ms; for (const [timer, entry] of timers) if (entry.at <= this.value) { timers.delete(timer); entry.callback(); } },
    get pending() { return timers.size; } };
  const provider = providerFixture(config, clock);
  const initialState = createGroupState([{ id: 'actor1', name: 'Player', unlocked: ['11825'] }, { id: 'reed', name: 'Reed', unlocked: ['11569'] }]);
  const fixtureDataset = gallery ? { ...selectedDataset, capabilities: { ...selectedDataset.capabilities, features: { ...selectedDataset.capabilities?.features, gallery: true } } } : selectedDataset;
  let app, currentMode = mode, currentAdminAccountIds;
  async function start(state) {
    app = await createServer({ dataset: fixtureDataset, dataDir, initialState: state, definitions, taskMap: {},
      multiPicker: currentMultiPicker ? multiPickerConfig : undefined,
      host: '127.0.0.1', port: 0, loopbackPort: 0, loopbackRole: 'public', publicOrigin,
      signIn: currentMode, adminAccountIds: currentAdminAccountIds, signInProvider: { fetch: provider.fetch, now: () => clock.now(), setTimeout: clock.setTimeout, clearTimeout: clock.clearTimeout }, predictionPrewarm: false,
      shutdownDeadlineMs: 500, rateLimits: { failedJoins: 100, unauthenticated: 1000, ...rateLimits } });
    await app.listen();
  }
  t.after(async () => {
    try { await app?.close(); } finally {
      for (const key of envKeys) { const old = oldEnvironment.get(key); if (old === undefined) delete process.env[key]; else process.env[key] = old; }
      await rm(directory, { recursive: true, force: true });
    }
  });
  await start(initialState);
  const privateOrigin = () => `http://127.0.0.1:${app.address().port}`;
  const publicAddress = () => `http://127.0.0.1:${app.loopbackAddress().port}`;
  const admin = (route, body) => httpRequest(privateOrigin(), route, { body, headers: { Authorization: `Bearer ${app.store.getAccessToken()}` } });
  async function invite(input = { label: 'Player', memberId: 'actor1' }) {
    const response = await admin('/api/invites', input); assert.equal(response.status, 201); return response.json();
  }
  function browser() {
    const jar = new Map();
    return {
      jar,
      async request(route, { headers = {}, ...options } = {}) {
        const response = await httpRequest(publicAddress(), route, { ...options,
          headers: { ...proxy, Origin: options.body === undefined && options.method !== 'POST' ? undefined : publicOrigin,
            Cookie: [...jar].map(([key, value]) => `${key}=${value}`).join('; '), ...headers } });
        for (const cookie of response.cookies) {
          const [pair] = cookie.split(';'), index = pair.indexOf('='), name = pair.slice(0, index), value = pair.slice(index + 1);
          if (/max-age=0/i.test(cookie) || !value) jar.delete(name); else { browserSecrets.push(value); jar.set(name, value); }
        }
        return response;
      },
    };
  }
  async function begin(client, name = 'discord', invitation, startRoute = `/auth/${name}`) {
    if (invitation) {
      const joined = await client.request(new URL(invitation.link).pathname); assert.equal(joined.status, 200);
      assert.match(await joined.text(), /sign.in/i);
    }
    const response = await client.request(startRoute); assert.equal(response.status, 303);
    const authorization = new URL(response.headers.get('location'));
    assert.equal(authorization.origin + authorization.pathname, endpoints[name].authorize);
    assert.equal(authorization.searchParams.get('client_id'), config[name].id);
    assert.equal(authorization.searchParams.get('redirect_uri'), `${publicOrigin}/auth/${name}/callback`);
    assert.equal(authorization.searchParams.get('response_type'), 'code');
    assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
    assert.match(authorization.searchParams.get('state') ?? '', /^[A-Za-z0-9_-]{32,}$/);
    assert.match(authorization.searchParams.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43}$/);
    if (name === 'google') assert.match(authorization.searchParams.get('nonce') ?? '', /^[A-Za-z0-9_-]{32,}$/);
    return { authorization, name, state: authorization.searchParams.get('state') };
  }
  async function callback(client, flow, overrides = {}) {
    const code = provider.grant(flow.name, flow.authorization, overrides);
    const route = `/auth/${flow.name}/callback?${new URLSearchParams({ code, state: flow.state })}`;
    return { response: await client.request(route), route, code };
  }
  return { get app() { return app; }, dataDir, get registryOptions() { return currentMultiPicker ? multiPickerConfig : undefined; }, config, provider, clock, browserSecrets, invite, browser, begin, callback, admin, privateOrigin, publicAddress,
    async restart(nextMode = currentMode, { adminAccountIds = currentAdminAccountIds, multiPicker: nextMultiPicker = currentMultiPicker } = {}) { await app.close(); currentMode = nextMode; currentAdminAccountIds = adminAccountIds; currentMultiPicker = nextMultiPicker; await start(); } };
}

async function session(client) {
  const response = await client.request('/api/session'); assert.equal(response.status, 200); return response.json();
}
async function signIn(f, client, name, invitation, identity) {
  const flow = await f.begin(client, name, invitation), completed = await f.callback(client, flow, identity);
  assert.equal(completed.response.status, 303, await completed.response.text());
  assert.ok(client.jar.has('duo_access')); return session(client);
}

test('session overload returns a retryable invitation page and keeps provider sign-in available', async t => {
  const f = await fixture(t), invitation = await f.invite(), client = f.browser();
  await f.app.close();
  const file = path.join(f.dataDir, 'invites.json'), document = JSON.parse(await readFile(file, 'utf8'));
  document.sessions = Array.from({ length: MAX_GLOBAL_SESSIONS }, (_, index) => ({
    tokenHash: index.toString(16).padStart(64, '0'), inviteId: null,
    expiresAt: new Date(Date.now() + 3600000).toISOString(),
  }));
  await writeFile(file, JSON.stringify(document)); await f.restart();
  assert.equal((await client.request(new URL(invitation.link).pathname)).status, 200);
  for (let attempt = 0; attempt < 2; attempt++) {
    const refused = await client.request('/auth/invite', { body: {} });
    assert.equal(refused.status, 429); assert.equal(refused.headers.get('retry-after'), '60');
    assert.match(refused.headers.get('content-type'), /text\/html/);
    const html = await refused.text();
    assert.match(html, /temporarily unable to open your game/); assert.match(html, /minute.*try again/);
    assert.match(html, /action="\/auth\/invite"/); assert.match(html, /href="\/auth\/discord"/);
    assert.doesNotMatch(html, /40000|10000|allowance|Please try again later/);
    assert.ok(client.jar.has('__Host-rs3_preauth'));
  }
  const refused = await f.callback(client, await f.begin(client));
  assert.equal(refused.response.status, 429); assert.equal(refused.response.headers.get('retry-after'), '60');
  assert.equal(client.jar.has('duo_access'), false);
  assert.ok(client.jar.has('__Host-rs3_preauth'));
  assert.equal((await client.request(refused.route)).status, 400);
});

test('cancelled and failed provider attempts can retry the same invitation with fresh single-use state', async t => {
  const f = await fixture(t), client = f.browser(), invitation = await f.invite();
  const first = await f.begin(client, 'discord', invitation);
  const cancelled = await client.request(`/auth/discord/callback?${new URLSearchParams({ state: first.state, error: 'access_denied' })}`);
  assert.equal(cancelled.status, 400); assert.match(await cancelled.text(), /Sign-in cancelled/);
  const retry = await f.begin(client, 'google'); assert.notEqual(retry.state, first.state);
  assert.notEqual(retry.authorization.searchParams.get('code_challenge'), first.authorization.searchParams.get('code_challenge'));
  const replay = await f.browser().request(`/auth/discord/callback?${new URLSearchParams({ state: first.state, error: 'access_denied' })}`);
  assert.equal(replay.status, 400);
  assert.equal(f.provider.calls.length, 0);
  const failed = await f.callback(client, retry, { tokenFailure: true }); assert.equal(failed.response.status, 502);
  const completed = await f.callback(client, await f.begin(client, 'google')); assert.equal(completed.response.status, 303);
  assert.equal((await session(client)).memberId, invitation.invite.memberId);
});

// Provider consent is simulated; these requests exercise the production HTTP routes.
for (const name of ['discord', 'google']) test(`cancelled ${name} consent keeps optional invite entry and sign-in retry visible`, async t => {
  const f = await fixture(t), invitation = await f.invite(), client = f.browser();
  const before = await (await f.admin('/api/state')).json();
  const initial = await client.request(new URL(invitation.link).pathname);
  assert.match(await initial.text(), /action="\/auth\/invite"/);
  const flow = await f.begin(client, name);
  const cancelled = await client.request(`/auth/${name}/callback?${new URLSearchParams({ state: flow.state, error: 'access_denied' })}`);
  assert.equal(cancelled.status, 400);
  const html = await cancelled.text();
  assert.match(html, /Sign-in cancelled/);
  assert.match(html, /href="\/auth\/discord"/);
  assert.match(html, /href="\/auth\/google"/);
  assert.match(html, /<form[^>]+method="post" action="\/auth\/invite"/);
  assert.match(html, /Continue with invite link/);
  assert.equal(f.provider.calls.length, 0);
  assert.equal((await client.request('/api/session')).status, 401);
  assert.equal((await f.browser().request('/auth/invite', { body: {} })).status, 400, 'Continuation is bound to the pending browser');
  assert.equal((await client.request('/auth/invite', { body: {}, headers: { Origin: 'https://foreign.example' } })).status, 403);
  const continued = await client.request('/auth/invite', { method: 'POST', headers: { Origin: 'null', 'Sec-Fetch-Site': 'same-origin' } });
  assert.equal(continued.status, 303);
  assert.equal(continued.headers.get('location'), '/');
  const identity = await session(client);
  assert.equal(identity.kind, 'invite'); assert.equal(identity.memberId, invitation.invite.memberId);
  assert.equal((await client.request('/auth/invite', { body: {} })).status, 400, 'Continuation is single-use');
  assert.equal((await (await f.admin('/api/accounts')).json()).accounts.length, 0);
  assert.deepEqual(await (await f.admin('/api/state')).json(), before, 'Joining never changes gameplay');
});

test('required cancellation retains sign-in retry and rejects invitation-only entry', async t => {
  const f = await fixture(t, 'required'), client = f.browser(), invitation = await f.invite();
  const flow = await f.begin(client, 'discord', invitation);
  const cancelled = await client.request(`/auth/discord/callback?${new URLSearchParams({ state: flow.state, error: 'access_denied' })}`);
  assert.equal(cancelled.status, 400);
  assert.match(await cancelled.text(), /href="\/auth\/discord"/);
  assert.doesNotMatch(await cancelled.text(), /action="\/auth\/invite"/);
  assert.equal((await client.request('/auth/invite', { body: {} })).status, 403);
  assert.equal((await client.request('/api/session')).status, 401);
});

test('claimed invitations stay unavailable for invitation-only entry after cancellation', async t => {
  const f = await fixture(t), invitation = await f.invite(), owner = f.browser(), stranger = f.browser();
  await signIn(f, owner, 'discord', invitation);
  const flow = await f.begin(stranger, 'google', invitation);
  const cancelled = await stranger.request(`/auth/google/callback?${new URLSearchParams({ state: flow.state, error: 'access_denied' })}`);
  assert.equal(cancelled.status, 400);
  assert.doesNotMatch(await cancelled.text(), /action="\/auth\/invite"/);
  assert.equal((await stranger.request('/auth/invite', { body: {} })).status, 403);
  assert.equal((await stranger.request('/api/session')).status, 401);
});

test('an invitation claimed during consent is rechecked when rendering cancellation', async t => {
  const f = await fixture(t), invitation = await f.invite(), owner = f.browser(), client = f.browser();
  const flow = await f.begin(client, 'google', invitation);
  await signIn(f, owner, 'discord', invitation);
  const cancelled = await client.request(`/auth/google/callback?${new URLSearchParams({ state: flow.state, error: 'access_denied' })}`);
  assert.equal(cancelled.status, 400);
  assert.doesNotMatch(await cancelled.text(), /action="\/auth\/invite"/);
  assert.equal((await client.request('/auth/invite', { body: {} })).status, 403);
});

test('off mode keeps direct invite entry and exposes no cancellation flow', async t => {
  const f = await fixture(t, 'off'), invitation = await f.invite(), client = f.browser();
  assert.equal((await client.request(new URL(invitation.link).pathname)).status, 303);
  assert.equal((await session(client)).kind, 'invite');
  for (const route of ['/auth/discord', '/auth/discord/callback?error=access_denied', '/auth/invite']) {
    const result = await client.request(route, route === '/auth/invite' ? { body: {} } : {});
    assert.equal(result.status, 404);
    assert.doesNotMatch(await result.text(), /Continue with invite link/);
  }
});

test('both providers claim player invitations using PKCE and restore account sessions after restart', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  const invitation = await f.invite(), discord = f.browser();
  const identity = await signIn(f, discord, 'discord', invitation);
  assert.equal(identity.kind, 'account'); assert.equal(identity.admin, false); assert.equal(identity.adminAvailable, false);
  assert.equal(identity.memberId, 'actor1'); assert.deepEqual(identity.account.providers, ['discord']);
  assert.equal(identity.account.provider, 'discord'); assert.deepEqual(identity.signIn, { mode: 'optional', providers: ['discord', 'google'] });
  const claimed = (await (await f.admin('/api/invites')).json()).invites.find(item => item.id === invitation.invite.id);
  assert.equal(claimed.claimedAccountId, identity.account.id);
  const google = f.browser(), googleInvite = await f.invite({ label: 'Reed', memberId: 'reed' });
  const other = await signIn(f, google, 'google', googleInvite);
  assert.equal(other.account.provider, 'google'); assert.deepEqual(other.account.providers, ['google']); assert.notEqual(other.account.id, identity.account.id);
  assert.equal(other.memberId, 'reed'); assert.equal(f.provider.exchanges.length, 2);
  const createdKey = await discord.request('/api/game-plugin/keys', { body: { memberId: 'actor1', label: 'Fixture plugin' } });
  assert.equal(createdKey.status, 201); const plugin = await createdKey.json();
  assert.equal((await google.request('/api/game-plugin/keys', { body: { memberId: 'actor1', label: 'Other player' } })).status, 403);
  assert.equal((await google.request(`/api/game-plugin/keys/${plugin.record.id}/revoke`, { body: {} })).status, 404);
  await f.restart();
  assert.equal((await session(discord)).account.id, identity.account.id);
  assert.equal((await session(google)).account.id, other.account.id);
  assert.equal((await discord.request('/api/plugin/v1/status', { headers: { Authorization: `Bearer ${plugin.key}`, Origin: undefined } })).status, 200);
  assert.equal((await discord.request(`/api/game-plugin/keys/${plugin.record.id}/revoke`, { body: {} })).status, 200);
  assert.equal((await discord.request('/api/plugin/v1/status', { headers: { Authorization: `Bearer ${plugin.key}`, Origin: undefined } })).status, 401);
  const returning = f.browser();
  assert.equal((await signIn(f, returning, 'discord')).account.id, identity.account.id);
  assert.equal(f.app.store.getInfo().revision, 0, 'Identity operations never change game History');
});

test('shared sign-in returns to the requested page and invitations replace an old return target', async t => {
  const f = await fixture(t), invitation = await f.invite(), owner = f.browser();
  await signIn(f, owner, 'discord', invitation);
  const returning = f.browser(), target = '/?view=tasks&chunk=11825';
  const page = await returning.request(target);
  assert.equal(page.status, 200);
  const link = (await page.text()).match(/href="(\/auth\/discord[^\"]*)"/)[1].replaceAll('&amp;', '&');
  const completed = await f.callback(returning, await f.begin(returning, 'discord', undefined, link));
  assert.equal(completed.response.headers.get('location'), target);
  assert.equal((await returning.request(target)).status, 200);
  const joining = f.browser();
  await joining.request(`/auth/signin?${new URLSearchParams({ returnTo: target })}`);
  const nextInvite = await f.invite({ label: 'Reed', memberId: 'reed' });
  const joined = await f.callback(joining, await f.begin(joining, 'google', nextInvite));
  assert.equal(joined.response.status, 303); assert.equal(joined.response.headers.get('location'), '/');
});

test('state, cookie binding, callback replay, expiry and cancellation fail before provider exchange', { timeout: 30000 }, async t => {
  const f = await fixture(t), invitation = await f.invite(), client = f.browser();
  const first = await f.begin(client, 'discord', invitation), count = f.provider.calls.length;
  const wrong = await client.request(`/auth/discord/callback?${new URLSearchParams({ code: 'fixture-code', state: invented('wrong-state') })}`);
  assert.equal(wrong.status, 400); assert.equal(f.provider.calls.length, count);
  const flow = await f.begin(client, 'discord', invitation);
  const stolen = f.browser(), code = f.provider.grant('discord', flow.authorization);
  const route = `/auth/discord/callback?${new URLSearchParams({ code, state: flow.state })}`;
  assert.equal((await stolen.request(route)).status, 400); assert.equal(f.provider.calls.length, count);
  const completed = await client.request(route); assert.equal(completed.status, 303);
  const after = f.provider.calls.length;
  assert.equal((await client.request(route)).status, 400); assert.equal(f.provider.calls.length, after);
  const expiredClient = f.browser(), expired = await f.begin(expiredClient, 'discord', await f.invite({ label: 'Reed', memberId: 'reed' }));
  f.clock.advance(10 * 60 * 1000 + 1);
  const stale = await f.callback(expiredClient, expired); assert.equal(stale.response.status, 400); assert.equal(f.provider.calls.length, after);
  const cancelled = f.browser(), cancellation = await f.begin(cancelled, 'discord', await f.invite({ label: 'Reed', memberId: 'reed' }));
  const result = await cancelled.request(`/auth/discord/callback?${new URLSearchParams({ state: cancellation.state, error: 'access_denied' })}`);
  assert.ok([303, 400].includes(result.status)); assert.equal(f.provider.calls.length, after); assert.equal(cancelled.jar.has('duo_access'), false);
  assert.equal((await cancelled.request('/api/session')).status, 401);
  assert.equal(first.name, 'discord');
});

test('Google rejects nonce, issuer, audience, expiry and invalid issued-at claims without issuing a session', { timeout: 30000 }, async t => {
  const f = await fixture(t);
  for (const claims of [{ nonce: 'fixture-wrong-nonce' }, { iss: 'https://issuer.example.invalid' }, { aud: 'fixture-wrong-client' }, { exp: 1 },
    { iat: Math.floor(f.clock.now() / 1000) + 61 }, { iat: 'fixture-invalid-issued-at' }, { iat: 1.5 }]) {
    const client = f.browser(), flow = await f.begin(client, 'google', await f.invite());
    const completed = await f.callback(client, flow, { claims });
    assert.equal(completed.response.status, 502); assert.equal(client.jar.has('duo_access'), false);
    assert.equal((await client.request('/api/session')).status, 401);
  }
  assert.equal((await (await f.admin('/api/accounts')).json()).accounts.length, 0);
});

test('a claimed invitation rejects another account and linking a second provider keeps the original account', { timeout: 30000 }, async t => {
  const f = await fixture(t), invitation = await f.invite(), owner = f.browser();
  const original = await signIn(f, owner, 'discord', invitation);
  const stranger = f.browser(), attempted = await f.callback(stranger, await f.begin(stranger, 'discord', invitation), { subject: String(10n ** 17n + 2n) });
  assert.equal(attempted.response.status, 409); assert.equal(stranger.jar.has('duo_access'), false);
  assert.equal((await (await f.admin('/api/accounts')).json()).accounts.length, 1, 'A claimed invite cannot allocate a stranger account');
  const link = await owner.request('/auth/link/google'); assert.equal(link.status, 303);
  const authorization = new URL(link.headers.get('location'));
  assert.equal(authorization.origin + authorization.pathname, endpoints.google.authorize);
  const linked = await f.callback(owner, { name: 'google', authorization, state: authorization.searchParams.get('state') });
  assert.equal(linked.response.status, 303);
  const current = await session(owner); assert.equal(current.account.id, original.account.id);
  assert.deepEqual([...current.account.providers].sort(), ['discord', 'google']); assert.equal(current.admin, false);
  const google = f.browser();
  assert.equal((await signIn(f, google, 'google')).account.id, original.account.id);
  const signedOut = await google.request('/auth/signout', { body: {} }); assert.equal(signedOut.status, 303);
  assert.equal(google.jar.has('duo_access'), false); assert.equal((await google.request('/api/session')).status, 401);
  assert.equal((await session(owner)).account.id, original.account.id, 'Signing out one session preserves another browser');
  const secondInvitation = await f.invite({ label: 'Reed', memberId: 'reed' });
  const confirm = await owner.request(new URL(secondInvitation.link).pathname); assert.equal(confirm.status, 200);
  assert.match(await confirm.text(), /action=["']\/auth\/claim/);
  const before = (await (await f.admin('/api/accounts')).json()).accounts.find(account => account.id === original.account.id);
  assert.equal(before.memberships.length, 1, 'Opening an invitation does not claim it for a signed-in account');
  assert.equal((await owner.request('/auth/claim', { body: {}, headers: { Origin: 'https://foreign.example' } })).status, 403);
  assert.equal((await owner.request('/auth/claim', { body: {} })).status, 303);
  const claimed = await session(owner); assert.equal(claimed.account.id, original.account.id); assert.equal(claimed.memberId, 'reed');
});

test('provider linking requires the original account session throughout the callback', { timeout: 30000 }, async t => {
  const f = await fixture(t), client = f.browser();
  const original = await signIn(f, client, 'discord', await f.invite());
  const started = await client.request('/auth/link/google'); assert.equal(started.status, 303);
  const authorization = new URL(started.headers.get('location'));
  await client.request('/auth/signout', { body: {} });
  const completed = await f.callback(client, { name: 'google', authorization, state: authorization.searchParams.get('state') });
  assert.ok([400, 401, 403].includes(completed.response.status)); assert.equal(client.jar.has('duo_access'), false);
  const accounts = (await (await f.admin('/api/accounts')).json()).accounts;
  assert.deepEqual(accounts.find(account => account.id === original.account.id).providers, ['discord']);
});

test('required sign-in invalidates legacy player sessions while viewer and private master access continue', { timeout: 30000 }, async t => {
  const f = await fixture(t), invitation = await f.invite(), legacy = f.browser();
  const page = await legacy.request(new URL(invitation.link).pathname); assert.equal(page.status, 200);
  assert.match(await page.text(), /\/auth\/invite/);
  assert.equal((await legacy.request('/auth/invite', { body: {} })).status, 303);
  assert.equal((await session(legacy)).kind, 'invite');
  const viewer = f.browser(), viewerInvite = await f.invite({ label: 'Spectator', viewer: true });
  assert.equal((await viewer.request(new URL(viewerInvite.link).pathname)).status, 303);
  await f.restart('required');
  assert.equal((await legacy.request('/api/session')).status, 401);
  const requiredPage = await legacy.request(new URL(invitation.link).pathname); assert.equal(requiredPage.status, 200);
  assert.doesNotMatch(await requiredPage.text(), /action=["']\/auth\/invite/);
  assert.equal((await legacy.request('/auth/invite', { body: {} })).status, 403);
  assert.equal((await session(viewer)).readOnly, true); assert.equal((await viewer.request('/api/state')).status, 200);
  assert.equal((await f.admin('/api/state')).status, 200);
  const signedIn = await signIn(f, legacy, 'discord', invitation); assert.equal(signedIn.signIn.mode, 'required');
});

test('account administration is private only and provider secrets, tokens and profiles never reach persisted game data', { timeout: 30000 }, async t => {
  const f = await fixture(t), owner = f.browser(), identity = await signIn(f, owner, 'discord', await f.invite());
  const accountId = identity.account.id;
  for (const [route, body] of [['/api/accounts'], [`/api/accounts/${accountId}/unlink`, { provider: 'discord' }],
    [`/api/accounts/${accountId}/revoke-sessions`, {}], [`/api/accounts/${accountId}/delete`, {}]]) {
    for (const headers of [{}, { Authorization: `Bearer ${f.app.store.getAccessToken()}` }]) {
      assert.equal((await owner.request(route, { body, headers })).status, 403, route);
    }
  }
  const listed = await f.admin('/api/accounts'); assert.equal(listed.status, 200);
  assert.equal((await listed.json()).accounts[0].id, accountId);
  const link = await owner.request('/auth/link/google'); assert.equal(link.status, 303);
  const authorization = new URL(link.headers.get('location'));
  assert.equal((await f.callback(owner, { name: 'google', authorization, state: authorization.searchParams.get('state') })).response.status, 303);
  assert.equal((await f.admin(`/api/accounts/${accountId}/unlink`, { provider: 'google' })).status, 200);
  assert.equal((await owner.request('/api/session')).status, 401, 'Private unlink revokes existing account sessions');
  assert.equal((await signIn(f, owner, 'discord')).account.id, accountId);
  const backup = await f.admin('/api/backup'); assert.equal(backup.status, 200);
  const backupText = await backup.text(); assert.equal(backupText.includes(accountId), false);
  const documents = [];
  async function visit(directory) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      const file = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(file); else if (/\.json(?:l)?$/.test(entry.name)) documents.push(await readFile(file, 'utf8'));
    }
  }
  await visit(f.dataDir);
  const persisted = documents.join('\n') + backupText;
  for (const value of [...Object.values(f.config).map(item => item.secret), ...f.provider.sensitive, ...f.browserSecrets,
    'fixture-profile@example.invalid', 'Fixture private profile', 'fixture-private-username', 'fixture-private-avatar']) {
    assert.equal(persisted.includes(value), false, 'Only provider subject IDs and local membership metadata may persist');
  }
  assert.equal((await f.admin(`/api/accounts/${accountId}/revoke-sessions`, {})).status, 200);
  assert.equal((await owner.request('/api/session')).status, 401);
  const returned = f.browser(); assert.equal((await signIn(f, returned, 'discord')).account.id, accountId);
  assert.equal((await f.admin(`/api/accounts/${accountId}/delete`, {})).status, 200);
  assert.equal((await returned.request('/api/session')).status, 401);
  assert.equal((await (await f.admin('/api/accounts')).json()).accounts.length, 0);
});

test('auth routes require the public HTTPS origin, reject cross-site posts and share the unauthenticated budget', { timeout: 30000 }, async t => {
  const f = await fixture(t, 'optional', { unauthenticated: 4 }), client = f.browser();
  assert.equal((await httpRequest(f.privateOrigin(), '/auth/discord')).status, 403);
  assert.equal((await client.request('/auth/discord', { headers: { 'X-Forwarded-Proto': undefined } })).status, 403);
  assert.equal((await client.request('/auth/signout', { body: {}, headers: { Origin: 'https://foreign.example' } })).status, 403);
  assert.equal((await client.request('/auth/signout', { body: {}, headers: { Origin: undefined } })).status, 403);
  assert.equal((await client.request('/auth/discord')).status, 303);
  assert.equal((await client.request('/auth/google')).status, 429);
  assert.equal(f.provider.calls.length, 0, 'Authorization redirects never contact a provider from the server');
});

test('plain form posts with a null Origin need same-origin Fetch Metadata', { timeout: 30000 }, async t => {
  const f = await fixture(t), client = f.browser();
  await signIn(f, client, 'discord', await f.invite());
  const form = site => ({ body: {}, headers: { Origin: 'null', ...(site ? { 'Sec-Fetch-Site': site } : {}) } });
  assert.equal((await client.request('/auth/signout', form())).status, 403);
  assert.equal((await client.request('/auth/signout', form('cross-site'))).status, 403);
  assert.equal((await client.request('/auth/signout', form('same-site'))).status, 403);
  assert.equal((await client.request('/api/session')).status, 200, 'Refused sign-outs keep the session');
  assert.equal((await client.request('/auth/signout', form('same-origin'))).status, 303);
  assert.equal(client.jar.has('duo_access'), false); assert.equal((await client.request('/api/session')).status, 401);
});

test('provider failures remain generic and off mode preserves direct invitation access', { timeout: 30000 }, async t => {
  const f = await fixture(t), client = f.browser();
  const flow = await f.begin(client, 'discord', await f.invite());
  const result = await f.callback(client, flow, { tokenFailure: true });
  assert.equal(result.response.status, 502);
  const text = await result.response.text();
  for (const value of [result.code, f.config.discord.secret, 'invalid_grant', 'fixture-private-provider-error']) assert.equal(text.includes(value), false);
  assert.equal(client.jar.has('duo_access'), false);
  const calls = f.provider.calls.length;
  await f.restart('off');
  const legacy = f.browser(), invitation = await f.invite();
  assert.equal((await legacy.request(new URL(invitation.link).pathname)).status, 303);
  const identity = await session(legacy); assert.equal(identity.kind, 'invite'); assert.equal(identity.signIn, undefined);
  assert.equal((await legacy.request('/auth/discord')).status, 404);
  assert.equal(f.provider.calls.length, calls);
});

test('a private administrator can remove the final provider while the original invitation stays claimed', { timeout: 30000 }, async t => {
  const f = await fixture(t), owner = f.browser(), invitation = await f.invite();
  const original = await signIn(f, owner, 'discord', invitation);
  assert.equal((await f.admin(`/api/accounts/${original.account.id}/unlink`, { provider: 'discord' })).status, 200);
  assert.equal((await owner.request('/api/session')).status, 401);
  const accounts = (await (await f.admin('/api/accounts')).json()).accounts;
  const retained = accounts.find(account => account.id === original.account.id);
  assert.deepEqual(retained.providers, []); assert.equal(retained.memberships[0].inviteId, invitation.invite.id);
  const reentry = f.browser(), flow = await f.begin(reentry, 'discord', invitation);
  assert.equal((await f.callback(reentry, flow)).response.status, 409);
  assert.equal(reentry.jar.has('duo_access'), false);
  const claimed = (await (await f.admin('/api/invites')).json()).invites.find(item => item.id === invitation.invite.id);
  assert.equal(claimed.claimedAccountId, original.account.id);
});

test('a provider rejects a code whose PKCE challenge does not match the exchanged verifier', { timeout: 30000 }, async t => {
  const f = await fixture(t), client = f.browser(), flow = await f.begin(client, 'discord', await f.invite());
  const result = await f.callback(client, flow, { pkceMismatch: true });
  assert.equal(result.response.status, 502); assert.equal(client.jar.has('duo_access'), false);
  assert.deepEqual(f.provider.calls, [endpoints.discord.token], 'A refused proof never proceeds to the identity endpoint');
  assert.equal((await (await f.admin('/api/accounts')).json()).accounts.length, 0);
});

test('unconfigured providers are omitted and invalid secret files fail startup with a generic error', { timeout: 30000 }, async t => {
  const f = await fixture(t), secretKey = 'RS3_GOOGLE_CLIENT_SECRET_FILE', secretFile = process.env[secretKey];
  delete process.env[secretKey];
  await f.restart();
  const client = f.browser(), page = await client.request('/auth/signin');
  assert.equal(page.status, 200); assert.match(await page.text(), /href=["']\/auth\/discord["']/);
  assert.doesNotMatch(await page.text(), /href=["']\/auth\/google["']/);
  assert.equal((await client.request('/auth/google')).status, 404);
  const identity = await signIn(f, client, 'discord', await f.invite());
  assert.deepEqual(identity.signIn.providers, ['discord']);
  const missing = path.join(f.dataDir, 'fixture-missing-provider-secret');
  process.env[secretKey] = missing;
  try {
    await assert.rejects(f.restart(), error => {
      assert.equal(error.message, 'Sign-in provider configuration could not be loaded.');
      assert.equal(error.message.includes(missing), false);
      assert.equal(error.message.includes(f.config.google.secret), false);
      return true;
    });
    assert.equal(f.provider.calls.filter(url => url.startsWith('https://oauth2.googleapis.com/')).length, 0);
  } finally { process.env[secretKey] = secretFile; }
});

test('unknown identities without an invite store nothing and can later join through a player invite', { timeout: 30000 }, async t => {
  const f = await fixture(t), client = f.browser();
  const before = (await (await f.admin('/api/accounts')).json()).accounts;
  const first = await f.callback(client, await f.begin(client, 'discord'));
  assert.equal(first.response.status, 403); assert.match(await first.response.text(), /invite required/i);
  assert.equal(client.jar.has('duo_access'), false);
  const accounts = (await (await f.admin('/api/accounts')).json()).accounts;
  assert.deepEqual(accounts, before); assert.equal(accounts.length, 0);
  await assert.rejects(readFile(path.join(f.dataDir, 'accounts.json')), { code: 'ENOENT' });
  await assert.rejects(readFile(path.join(f.dataDir, 'invites.json')), { code: 'ENOENT' });
  assert.equal(client.jar.has('__Host-rs3_preauth'), false);
  const joined = await signIn(f, client, 'discord', await f.invite());
  assert.equal(joined.memberId, 'actor1');
  assert.equal((await (await f.admin('/api/accounts')).json()).accounts.length, 1);
  const unknownGoogle = f.browser(), denied = await f.callback(unknownGoogle, await f.begin(unknownGoogle, 'google'));
  assert.equal(denied.response.status, 403); assert.match(await denied.response.text(), /Invite required/);
  assert.equal((await (await f.admin('/api/accounts')).json()).accounts.length, 1);
  assert.equal(unknownGoogle.jar.has('duo_access'), false);
});

test('invites revoked or unassigned during OAuth cannot allocate new accounts', async t => {
  const f = await fixture(t);
  for (const action of ['revoke', 'player']) {
    const client = f.browser(), invitation = await f.invite(), flow = await f.begin(client, 'discord', invitation);
    assert.equal((await f.admin(`/api/invites/${invitation.invite.id}/${action}`, action === 'player' ? { memberId: null } : {})).status, 200);
    const result = await f.callback(client, flow);
    assert.equal(result.response.status, 409); assert.equal(client.jar.has('duo_access'), false);
    assert.equal((await (await f.admin('/api/accounts')).json()).accounts.length, 0);
  }
  await assert.rejects(readFile(path.join(f.dataDir, 'accounts.json')), { code: 'ENOENT' });
});

test('simultaneous callbacks for one invite allocate only its winning account', async t => {
  const f = await fixture(t), invitation = await f.invite(), one = f.browser(), two = f.browser();
  const first = await f.begin(one, 'discord', invitation), second = await f.begin(two, 'google', invitation);
  const results = await Promise.all([f.callback(one, first), f.callback(two, second)]);
  assert.deepEqual(results.map(result => result.response.status).sort(), [303, 409]);
  const accounts = (await (await f.admin('/api/accounts')).json()).accounts;
  assert.equal(accounts.length, 1); assert.equal(accounts[0].memberships.length, 1);
  const invites = (await (await f.admin('/api/invites')).json()).invites;
  assert.equal(invites[0].claimedAccountId, accounts[0].id);
});

for (const existing of [false, true]) test(`replacement invite refuses a different ${existing ? 'existing' : 'new'} sign-in without persisting a character transfer`, async t => {
  const f = await fixture(t, 'required', {}, { multiPicker: true });
  const original = await f.invite(), owner = f.browser();
  const originalIdentity = await signIn(f, owner, 'discord', original);
  if (existing) await signIn(f, f.browser(), 'google', await f.invite({ label: 'Reed', memberId: 'reed' }));
  assert.equal((await f.admin(`/api/invites/${original.invite.id}/revoke`, {})).status, 200);
  const replacement = await f.invite(), stranger = f.browser();
  const flow = await f.begin(stranger, 'google', replacement);
  const files = [path.join(f.dataDir, 'accounts.json'), path.join(f.dataDir, 'invites.json'),
    path.join(f.registryOptions.registryDir, 'registry.json'), path.join(f.registryOptions.tombstoneDir, 'ledger.json'), path.join(f.dataDir, 'state.json')];
  const before = await Promise.all(files.map(file => readFile(file)));
  const result = await f.callback(stranger, flow);
  assert.equal(result.response.status, 409);
  assert.match(await result.response.text(), /ownership transfers are unavailable/i);
  assert.equal(stranger.jar.has('duo_access'), false);
  assert.deepEqual(await Promise.all(files.map(file => readFile(file))), before, 'A refused transfer changes no account, claim, registry, ledger or gameplay bytes.');
  const invites = JSON.parse(await readFile(files[1])).invites;
  assert.equal(invites.find(invite => invite.id === replacement.invite.id).claimedAccountId, undefined);
  await f.restart();
  assert.equal((await f.admin('/api/accounts')).status, 200, 'The refused claim cannot poison server startup.');
  // Replacing a revoked grant for its established controller is still supported.
  const reopened = await signIn(f, f.browser(), 'discord', replacement);
  assert.equal(reopened.account.id, originalIdentity.account.id);
  await f.restart();
  assert.equal((await f.admin('/api/accounts')).status, 200);
});

for (const mode of ['optional', 'required']) test(`${mode} unassigned player invites explain assignment and only optional links can continue`, async t => {
  const f = await fixture(t, mode), client = f.browser(), invitation = await f.invite({ label: 'Unassigned player' });
  const page = await client.request(new URL(invitation.link).pathname);
  assert.equal(page.status, 200);
  const text = await page.text();
  assert.match(text, /Ask the admin to choose a player for this invite before signing in/);
  assert.doesNotMatch(text, /href=["']\/auth\/(discord|google)|action=["']\/auth\/claim|No sign-in providers/);
  assert.equal(text.includes('Continue with invite link'), mode === 'optional');
  // Even a manually entered provider URL must not claim an unassigned invite.
  const result = await f.callback(client, await f.begin(client, 'discord'));
  assert.equal(result.response.status, 409); assert.equal(client.jar.has('duo_access'), false);
  assert.equal((await (await f.admin('/api/accounts')).json()).accounts.length, 0);
  await client.request(new URL(invitation.link).pathname);
  const continued = await client.request('/auth/invite', { body: {} });
  assert.equal(continued.status, mode === 'optional' ? 303 : 403);
  if (mode === 'optional') { const identity = await session(client); assert.equal(identity.kind, 'invite'); assert.equal(identity.memberId, null); }
  else assert.equal(client.jar.has('duo_access'), false);
});

for (const failure of [{ timeout: true }, { oversized: 'content-length' }, { oversized: 'streamed' }]) {
  const label = failure.timeout ? 'ten-second timeout' : `oversized ${failure.oversized} response`;
  test(`provider ${label} fails generically, consumes state and stores no account or session`, async t => {
    const f = await fixture(t);
    for (const [name, profileFailure] of [['discord', false], ['discord', true], ['google', false]]) {
      const client = f.browser(), invitation = await f.invite(), flow = await f.begin(client, name, invitation);
      const callsBefore = f.provider.calls.length;
      const result = await f.callback(client, flow, { ...failure, profileFailure });
      assert.equal(result.response.status, 502);
      const text = await result.response.text();
      assert.match(text, /Sign-in could not be completed\. Please try again\./);
      for (const value of [result.code, f.config[name].secret, 'Fixture timeout', 'content-length', 'access_token', 'id_token']) assert.equal(text.includes(value), false);
      assert.equal(client.jar.has('duo_access'), false);
      assert.equal(f.provider.calls.length - callsBefore, profileFailure ? 2 : 1);
      assert.equal(f.clock.pending, 0, 'Provider request timers are cleared after failure');
      if (failure.oversized === 'content-length') assert.equal(f.provider.responses.at(-1).bodyUsed, false, 'Oversized declared responses are rejected before reading');
      const callsAfter = f.provider.calls.length;
      assert.equal((await client.request(result.route)).status, 400);
      assert.equal(f.provider.calls.length, callsAfter, 'A consumed callback cannot exchange its code again');
      assert.equal(client.jar.has('__Host-rs3_preauth'), false);
      assert.equal((await (await f.admin('/api/accounts')).json()).accounts.length, 0);
      const stored = JSON.parse(await readFile(path.join(f.dataDir, 'invites.json'), 'utf8'));
      assert.equal(stored.invites.some(invite => invite.claimedAccountId), false);
      assert.equal(stored.sessions.length, 0);
      assert.equal((await client.request('/api/session')).status, 401);
    }
    await assert.rejects(readFile(path.join(f.dataDir, 'accounts.json')), { code: 'ENOENT' });
  });
}

test('an existing optional invitation session upgrades from Settings sign-in without reopening its invite', { timeout: 30000 }, async t => {
  const f = await fixture(t), client = f.browser(), invitation = await f.invite();
  assert.equal((await client.request(new URL(invitation.link).pathname)).status, 200);
  assert.equal((await client.request('/auth/invite', { body: {} })).status, 303);
  assert.equal((await session(client)).kind, 'invite');
  assert.equal(client.jar.has('__Host-rs3_preauth'), false, 'The legacy continuation consumed its pending invitation');
  const legacyCookie = client.jar.get('duo_access');
  const identity = await signIn(f, client, 'discord');
  assert.equal(identity.kind, 'account'); assert.equal(identity.memberId, 'actor1');
  assert.notEqual(client.jar.get('duo_access'), legacyCookie);
  const stale = f.browser(); stale.jar.set('duo_access', legacyCookie);
  assert.equal((await stale.request('/api/session')).status, 401, 'Claiming the invitation invalidates its legacy sessions');
  const claimed = (await (await f.admin('/api/invites')).json()).invites.find(item => item.id === invitation.invite.id);
  assert.equal(claimed.claimedAccountId, identity.account.id);
});

test('claiming an older invitation keeps its unlinked History attributed to the same person', async t => {
  const f = await fixture(t), client = f.browser(), invitation = await f.invite({ label: 'Player' });
  const legacy = await httpRequest(f.privateOrigin(), new URL(invitation.link).pathname);
  assert.equal(legacy.status, 303);
  client.jar.set('duo_access', legacy.cookies.find(cookie => cookie.startsWith('duo_access=')).split(';')[0].slice('duo_access='.length));
  const changed = await client.request('/api/command', { body: { expectedRevision: 0, command: { type: 'set-rule', ruleId: 'access.shared', value: false } } });
  assert.equal(changed.status, 200);
  assert.equal((await f.admin(`/api/invites/${invitation.invite.id}/player`, { memberId: 'actor1' })).status, 200);
  await signIn(f, client, 'discord');
  const coordination = await client.request('/api/coordination'); assert.equal(coordination.status, 200);
  assert.equal((await coordination.json()).history.length, 0, 'The account must not report its own earlier invitation edits as partner changes');
  assert.equal(f.app.store.getInfo().revision, 1, 'Claiming never rewrites game History');
});

test('allowlisted OAuth account gets full Admin UI over public HTTPS while private-only secrets and other accounts stay blocked', { timeout: 30000 }, async t => {
  const f = await fixture(t, 'required', {}, { gallery: true });
  const ownerInvite = await f.invite({ label: 'Owner', memberId: 'actor1' });
  const otherInvite = await f.invite({ label: 'Reed', memberId: 'reed' });
  const owner = f.browser(), other = f.browser();
  const ownerBefore = await signIn(f, owner, 'discord', ownerInvite);
  await signIn(f, other, 'google', otherInvite);
  assert.equal(ownerBefore.admin, false);
  assert.equal(ownerBefore.adminAvailable, false);
  assert.equal((await owner.request('/api/invites')).status, 403);

  await f.restart('required', { adminAccountIds: ownerBefore.account.id });

  const ownerSession = await session(owner);
  assert.equal(ownerSession.admin, true);
  assert.equal(ownerSession.adminAvailable, undefined);

  const invitesResponse = await owner.request('/api/invites');
  assert.equal(invitesResponse.status, 200);
  const invitesBody = await invitesResponse.json();
  assert.equal(invitesBody.adminInvitesAllowed, false);

  const createdPlayer = await owner.request('/api/invites', { body: { label: 'Guest', memberId: 'reed' } });
  assert.equal(createdPlayer.status, 201);
  assert.match((await createdPlayer.json()).link, /^https:\/\/picker\.example\/join\//);

  const refusedAdminInvite = await owner.request('/api/invites', { body: { label: 'BadAdmin', admin: true } });
  assert.equal(refusedAdminInvite.status, 403);

  assert.equal((await owner.request('/api/accounts')).status, 200);
  assert.equal((await owner.request('/api/overlays')).status, 200);
  const createdOverlay = await owner.request('/api/overlays', { body: { widget: 'count', player: 'actor1' } });
  assert.equal(createdOverlay.status, 201);
  assert.equal((await owner.request('/api/usage')).status, 200);
  assert.equal((await owner.request('/api/feedback')).status, 200);
  assert.equal((await owner.request('/api/backup-status')).status, 200);
  assert.equal((await owner.request('/admin/live-timings')).status, 200);
  assert.equal((await owner.request('/api/admin/live-timings')).status, 200);
  assert.equal((await owner.request('/gallery')).status, 200);
  assert.equal((await owner.request('/gallery/preview')).status, 200);

  // Private-only operator endpoints remain blocked over public HTTPS even for allowlisted admins.
  assert.equal((await owner.request('/api/admin/master-link')).status, 403);
  assert.equal((await owner.request('/api/shutdown', { body: {} })).status, 403);

  // Non-allowlisted OAuth accounts stay strictly non-admin over public HTTPS.
  const otherSession = await session(other);
  assert.equal(otherSession.admin, false);
  assert.equal(otherSession.adminAvailable, false);
  for (const route of ['/api/invites', '/api/accounts', '/api/overlays', '/api/usage', '/api/feedback', '/api/backup-status', '/admin/live-timings', '/api/admin/live-timings']) {
    assert.equal((await other.request(route)).status, 403, route);
  }
  assert.equal((await other.request('/gallery')).status, 404);
});

test('multi-picker allowlisted OAuth admin works on legacy-shared and keeps solo pickers non-admin', { timeout: 30000 }, async t => {
  const f = await fixture(t, 'required', {}, { multiPicker: true, gallery: true });
  const ownerInvite = await f.invite({ label: 'Owner', memberId: 'actor1' });
  const owner = f.browser();
  const initial = await signIn(f, owner, 'discord', ownerInvite);
  assert.equal(initial.admin, false);

  await f.restart('required', { adminAccountIds: initial.accountId });

  // Create a second character on a separate default picker to verify admin stays scoped to legacy-shared
  // while root admin pages (/admin/live-timings, /gallery) still resolve cleanly.
  const added = await owner.request('/api/characters', { body: { requestId: 'solo-char-1', runescapeName: 'SoloAlt' } });
  assert.equal(added.status, 200);
  const { character: soloChar } = await added.json();
  const chars = await (await owner.request('/api/characters')).json();
  const legacyChar = chars.characters.find(c => c.id !== soloChar.id);
  assert.ok(legacyChar);

  // Remember solo character so the default fallback without ?character= points at the solo picker.
  const openSolo = await owner.request(`/characters/${soloChar.id}`);
  assert.equal(openSolo.status, 303);

  const soloSession = await (await owner.request(`/pickers/${soloChar.placement.pickerId}/api/session?character=${soloChar.id}`)).json();
  assert.equal(soloSession.admin, false);
  assert.equal(soloSession.adminAvailable, false);
  assert.equal((await owner.request(`/pickers/${soloChar.placement.pickerId}/api/invites?character=${soloChar.id}`)).status, 403);

  const legacySession = await (await owner.request(`/pickers/${legacyChar.placement.pickerId}/api/session?character=${legacyChar.id}`)).json();
  assert.equal(legacySession.admin, true);
  assert.equal(legacySession.adminAvailable, undefined);
  assert.equal((await owner.request(`/pickers/${legacyChar.placement.pickerId}/api/invites?character=${legacyChar.id}`)).status, 200);
  assert.equal((await owner.request(`/pickers/${legacyChar.placement.pickerId}/api/accounts?character=${legacyChar.id}`)).status, 200);
  assert.equal((await owner.request(`/pickers/${legacyChar.placement.pickerId}/api/overlays?character=${legacyChar.id}`)).status, 200);
  assert.equal((await owner.request(`/pickers/${legacyChar.placement.pickerId}/api/backup-status?character=${legacyChar.id}`)).status, 200);
  assert.equal((await owner.request(`/pickers/${legacyChar.placement.pickerId}/api/admin/master-link?character=${legacyChar.id}`)).status, 403);

  // Root-level Admin links opened in a new tab without ?character= still work even when solo character is remembered.
  assert.equal((await owner.request('/admin/live-timings')).status, 200);
  assert.equal((await owner.request('/api/admin/live-timings')).status, 200);
  assert.equal((await owner.request('/gallery')).status, 200);

  // Owned-picker feedback from an outside beta user lands in the global Admin Feedback inbox
  // while remaining strictly private from other beta accounts' /api/feedback/own views.
  const secondInvite = await f.invite({ label: 'BetaTester', memberId: 'reed' });
  const beta = f.browser();
  await signIn(f, beta, 'google', secondInvite);
  const betaCharRes = await beta.request('/api/characters', { body: { requestId: 'beta-char-1', runescapeName: 'BetaOne' } });
  assert.equal(betaCharRes.status, 200);
  const { character: betaChar } = await betaCharRes.json();

  const submitOwnerSolo = await owner.request(`/pickers/${soloChar.placement.pickerId}/api/feedback?character=${soloChar.id}`, {
    body: { kind: 'idea', text: 'Owner solo report' },
  });
  assert.equal(submitOwnerSolo.status, 201);
  const submitBeta = await beta.request(`/pickers/${betaChar.placement.pickerId}/api/feedback?character=${betaChar.id}`, {
    body: { kind: 'bug', text: 'Outside beta bug report' },
  });
  assert.equal(submitBeta.status, 201);
  const betaItem = (await submitBeta.json()).item;

  // Beta user sees ONLY their own report and cannot access the admin inbox.
  const betaOwn = await (await beta.request(`/pickers/${betaChar.placement.pickerId}/api/feedback/own?character=${betaChar.id}`)).json();
  assert.deepEqual(betaOwn.items.map(i => i.text), ['Outside beta bug report']);
  assert.equal((await beta.request(`/pickers/${betaChar.placement.pickerId}/api/feedback?character=${betaChar.id}`)).status, 403);

  // Global admin sees BOTH owned-picker reports in Admin -> Feedback and unread summary, and can triage them.
  const adminList = await (await owner.request(`/pickers/${legacyChar.placement.pickerId}/api/feedback?character=${legacyChar.id}`)).json();
  assert.deepEqual(adminList.items.map(i => i.text), ['Outside beta bug report', 'Owner solo report']);
  const adminSummary = await (await owner.request(`/pickers/${legacyChar.placement.pickerId}/api/feedback/summary?character=${legacyChar.id}`)).json();
  assert.equal(adminSummary.unread, 2);

  const markDone = await owner.request(`/pickers/${legacyChar.placement.pickerId}/api/feedback/${betaItem.id}/status?character=${legacyChar.id}`, { body: { status: 'done' } });
  assert.equal(markDone.status, 200);
  const betaOwnAfter = await (await beta.request(`/pickers/${betaChar.placement.pickerId}/api/feedback/own?character=${betaChar.id}`)).json();
  assert.equal(betaOwnAfter.items[0].status, 'done');

  // Pre-upgrade feedback stored inside an owned picker directory is idempotently imported on startup.
  const preUpgradeId = randomUUID();
  const preUpgradePath = path.join(path.dirname(f.dataDir), 'pickers', betaChar.placement.pickerId, 'feedback.json');
  await writeFile(preUpgradePath, JSON.stringify({
    schemaVersion: 1,
    items: [{
      id: preUpgradeId,
      at: '2026-11-30T10:00:00.000Z',
      kind: 'bug',
      text: 'Pre-upgrade owned picker report',
      from: { label: 'BetaOne', kind: 'invite', memberId: 'owner' },
      status: 'new',
    }],
  }));
  await f.restart('required', { adminAccountIds: initial.accountId });
  await f.restart('required', { adminAccountIds: initial.accountId });
  const adminAfterUpgrade = await (await owner.request(`/pickers/${legacyChar.placement.pickerId}/api/feedback?character=${legacyChar.id}`)).json();
  assert.equal(adminAfterUpgrade.items.filter(i => i.id === preUpgradeId).length, 1);
  const betaOwnMigrated = await (await beta.request(`/pickers/${betaChar.placement.pickerId}/api/feedback/own?character=${betaChar.id}`)).json();
  assert.ok(betaOwnMigrated.items.some(i => i.id === preUpgradeId && i.text === 'Pre-upgrade owned picker report'));
});

test('legacy invite-scoped session redirects to sign-in when switching to a newly created character', { timeout: 30000 }, async t => {
  // Sign in while single-picker (no multiPicker) so the browser holds a pre-multi-picker
  // invite-scoped session (accountScope absent), then upgrade the server to multiPicker.
  const f = await fixture(t, 'required', {}, { multiPicker: false });
  const ownerInvite = await f.invite({ label: 'Owner', memberId: 'actor1' });
  const owner = f.browser();
  await signIn(f, owner, 'discord', ownerInvite);

  const invitesBefore = JSON.parse(await readFile(path.join(f.dataDir, 'invites.json'), 'utf8'));
  assert.equal(invitesBefore.sessions.length, 1);
  assert.equal(invitesBefore.sessions[0].accountScope, undefined);

  // Restart with multiPicker enabled while keeping the existing legacy invite-scoped cookie.
  await f.restart('required', { multiPicker: true });

  // Creating a second character succeeds with the legacy session.
  const added = await owner.request('/api/characters', { body: { requestId: 'legacy-switch-1', runescapeName: 'SwitchAlt' } });
  assert.equal(added.status, 200);
  const { character: newChar } = await added.json();
  const targetPickerPath = `/pickers/${newChar.placement.pickerId}/?character=${newChar.id}`;

  // Opening /characters/<newId> or /pickers/<newPicker>/?character=<newId> redirects to sign-in
  // with reason=switch and returnTo instead of showing a misleading "Map unavailable" error.
  const openChar = await owner.request(`/characters/${newChar.id}`);
  assert.equal(openChar.status, 303);
  assert.equal(openChar.headers.get('location'), `/auth/signin?reason=switch&returnTo=${encodeURIComponent(`/characters/${newChar.id}`)}`);

  const openPicker = await owner.request(targetPickerPath);
  assert.equal(openPicker.status, 303);
  assert.equal(openPicker.headers.get('location'), `/auth/signin?reason=switch&returnTo=${encodeURIComponent(targetPickerPath)}`);

  // The sign-in page shows the character-switch explanation and carries returnTo into OAuth.
  const signInPage = await owner.request(openChar.headers.get('location'));
  assert.equal(signInPage.status, 200);
  const html = await signInPage.text();
  assert.match(html, /Sign in again to switch characters\./);
  assert.match(html, new RegExp(`returnTo=${encodeURIComponent(`/characters/${newChar.id}`).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`));

  // API requests still receive HTTP 403 JSON (never an HTML/303 redirect).
  const apiRes = await owner.request(`/pickers/${newChar.placement.pickerId}/api/session?character=${newChar.id}`);
  assert.equal(apiRes.status, 403);
  assert.equal((await apiRes.json()).message, 'Sign in again to switch characters.');

  // A nonexistent/foreign character on the legacy session still shows "Map unavailable" directly.
  const missingId = `c_${'0'.repeat(32)}`;
  const missingLegacy = await owner.request(`/characters/${missingId}`);
  assert.equal(missingLegacy.status, 403);
  assert.match(await missingLegacy.text(), /Map unavailable/);

  // Completing OAuth via the returned sign-in link upgrades the session to accountScope and
  // lands cleanly on the newly created character.
  const flow = await f.begin(owner, 'discord', undefined, `/auth/discord?returnTo=${encodeURIComponent(`/characters/${newChar.id}`)}`);
  const completed = await f.callback(owner, flow);
  assert.equal(completed.response.status, 303);
  assert.equal(completed.response.headers.get('location'), `/characters/${newChar.id}`);

  const switched = await owner.request(`/characters/${newChar.id}`);
  assert.equal(switched.status, 303);
  assert.equal(switched.headers.get('location'), targetPickerPath);

  // Genuine missing/foreign character on an upgraded accountScope session still shows "Map unavailable".
  const missing = await owner.request(`/characters/${missingId}`);
  assert.equal(missing.status, 403);
  assert.match(await missing.text(), /Map unavailable/);
});
