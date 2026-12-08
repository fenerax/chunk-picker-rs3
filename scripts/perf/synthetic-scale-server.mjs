// Isolated synthetic server for synthetic-scale-bench.mjs (Lane C). It is
// forked with a scrubbed environment, keeps every file inside the workspace
// directory it is given, serves synthetic definitions and states only, and is
// reachable on 127.0.0.1 only. Credentials travel over the IPC channel only.
import http from 'node:http';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { writeFile } from 'node:fs/promises';

if (!process.send) throw new Error('Launch through scripts/perf/synthetic-scale-bench.mjs.');
const workspace = path.resolve(process.argv[2] ?? '');
if (!process.argv[2] || !path.isAbsolute(workspace)) throw new Error('INVALID_WORKSPACE');

const { createServer } = await import('../../app/server.mjs');
const { createGroupState } = await import('../../app/core/state.mjs');
const { SURFACE_GRID } = await import('../../app/data/surface-grid.mjs');

// Multi-picker mode sits behind a synthetic proxy origin with a synthetic OAuth provider.
const origin = 'https://picker.example';
const proxy = { Host: 'picker.example', 'X-Forwarded-For': '203.0.113.7', 'X-Forwarded-Proto': 'https' };
let app = null, mode = null, sequence = 0;
const grants = new Map(), access = new Map();
const provider = { async fetch(url, options) {
  if (url.endsWith('/oauth2/token')) {
    const form = new URLSearchParams(options.body), grant = grants.get(form.get('code'));
    if (!grant || createHash('sha256').update(form.get('code_verifier')).digest('base64url') !== grant.challenge) throw new Error('ProviderError');
    const token = 'synthetic-' + form.get('code'); access.set(token, grant.subject);
    return Response.json({ access_token: token });
  }
  if (url !== 'https://discord.com/api/users/@me') throw new Error('ProviderError');
  return Response.json({ id: access.get(options.headers.Authorization.slice(7)) });
} };

function request(base, route, { method = 'GET', body, headers = {} } = {}) {
  return new Promise((resolve, reject) => {
    const bytes = body === undefined ? undefined : JSON.stringify(body);
    const req = http.request(base + route, { method, agent: false, headers: {
      ...(bytes === undefined ? {} : { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(bytes) }), ...headers } }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: Buffer.concat(chunks).toString() }));
    });
    req.on('error', reject);
    req.end(bytes);
  });
}

async function login(subject) {
  const base = `http://127.0.0.1:${app.loopbackAddress().port}`;
  const begin = await request(base, '/auth/discord', { headers: proxy });
  if (begin.status !== 303) throw new Error(`LoginBegin ${begin.status}`);
  const auth = new URL(begin.headers.location), code = String(++sequence);
  grants.set(code, { subject, challenge: auth.searchParams.get('code_challenge') });
  const preauth = begin.headers['set-cookie'][0].split(';')[0];
  const callback = await request(base, `/auth/discord/callback?state=${auth.searchParams.get('state')}&code=${code}`, { headers: { ...proxy, Cookie: preauth } });
  if (callback.status !== 303) throw new Error(`LoginCallback ${callback.status}`);
  const cookie = callback.headers['set-cookie']?.find(value => value.startsWith('duo_access='));
  if (!cookie) throw new Error('LoginCookie');
  return cookie.split(';')[0];
}

async function start(config) {
  if (app) throw new Error('ALREADY_STARTED');
  const dataDir = path.join(workspace, `server-${config.name}`);
  if (path.relative(workspace, dataDir).startsWith('..')) throw new Error('INVALID_DATA_DIR');
  const members = createGroupState(config.members.map(member => ({ id: member.id, name: member.name, unlocked: member.unlocked ?? [], ...(member.preferences ? { preferences: member.preferences } : {}) })));
  const initialState = { ...members, rules: { ...(config.rules ?? {}) } };
  const common = {
    dataDir, definitions: config.definitions, taskMap: {}, initialState, predictionPrewarm: false, retention: false,
    taskWorkerOptions: { idleMs: config.idleMs ?? 3600000, startupDeadlineMs: 180000 },
    runeMetrics: { fetchImpl: async () => { throw new Error('Offline'); } },
    originalSync: { fetchImpl: async () => { throw new Error('Offline'); } },
    rateLimits: { unauthenticated: 100000, expensivePerIdentity: 100000 }, shutdownDeadlineMs: 5000,
  };
  // Session residency keeps an active picker's calculator warm for hours; the
  // wake scenario shortens it to the worker idle deadline so a sleep can happen.
  for (const key of ['RS3_SESSION_ACTIVE_MS', 'RS3_SESSION_IDLE_MS']) delete process.env[key];
  if (config.sessionMs) process.env.RS3_SESSION_ACTIVE_MS = process.env.RS3_SESSION_IDLE_MS = String(config.sessionMs);
  mode = config.mode;
  if (mode === 'multi') {
    const secret = path.join(workspace, 'synthetic-secret');
    await writeFile(secret, 'synthetic-secret', { mode: 0o600 });
    process.env.RS3_DISCORD_CLIENT_ID = 'synthetic-client';
    process.env.RS3_DISCORD_CLIENT_SECRET_FILE = secret;
    app = await createServer({ ...common, host: '127.0.0.1', port: 0, loopbackPort: 0, loopbackRole: 'public', publicOrigin: origin,
      signIn: 'optional', signInProvider: provider,
      multiPicker: { admission: 'open', registryDir: path.join(workspace, 'registry'), pickerRoot: path.join(workspace, 'pickers'), tombstoneDir: path.join(workspace, 'tombstones'),
        registrationsPerAccount: 20, registrationsGlobal: 40, maxOpenContexts: config.maxOpenContexts ?? 2, idleCloseMs: 3600000 } });
  } else {
    app = await createServer({ ...common, host: '127.0.0.1', port: 0, loopbackPort: undefined, publicOrigin: undefined });
  }
  await app.listen();
  const inviteUrl = mode === 'multi' ? null : app.inviteUrl;
  if (inviteUrl && new URL(inviteUrl).hostname !== '127.0.0.1') throw new Error('SERVER_ORIGIN');
  return {
    inviteUrl,
    privateBase: `http://127.0.0.1:${app.address().port}`,
    publicBase: mode === 'multi' ? `http://127.0.0.1:${app.loopbackAddress().port}` : null,
    accessToken: app.store.getAccessToken(),
  };
}

async function stop() {
  const current = app;
  app = null; mode = null;
  await current?.close();
  return {};
}

process.on('message', async message => {
  if (!message || typeof message !== 'object') return;
  try {
    let value;
    if (message.type === 'start') value = await start(message.config);
    else if (message.type === 'login') value = { cookie: await login(String(message.subject)) };
    else if (message.type === 'stop') value = await stop();
    else if (message.type === 'exit') { await stop(); process.send({ id: message.id, value: {} }, () => process.exit(0)); return; }
    else throw new Error('UNKNOWN_MESSAGE');
    process.send({ id: message.id, value });
  } catch (error) {
    process.send({ id: message.id, error: String(error?.message ?? error).slice(0, 300) });
  }
});
process.once('disconnect', () => { void stop().finally(() => process.exit(0)); });
process.send({ type: 'hello', grid: SURFACE_GRID, origin, proxy });
