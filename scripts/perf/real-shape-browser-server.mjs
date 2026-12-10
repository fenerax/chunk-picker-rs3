// Isolated server for real-shape-browser-bench.mjs. Forked with a scrubbed
// environment (scrubbedServerEnv), it keeps every file inside the workspace it
// is given, serves synthetic duo-legacy saves only (a progressed real-shape duo
// or a zero-level control with the same map) and listens on 127.0.0.1 only.
// Calculator start, ready, retirement and exit events, and Preview request
// in-flight/end events, are reported over IPC (ids, chunk ids and causes only).
import path from 'node:path';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

if (!process.send) throw new Error('Launch through scripts/perf/real-shape-browser-bench.mjs.');
const workspace = path.resolve(process.argv[2] ?? '');
if (!process.argv[2] || !path.isAbsolute(workspace)) throw new Error('INVALID_WORKSPACE');

const { createServer } = await import('../../app/server.mjs');
const { createGroupState, validateState } = await import('../../app/core/state.mjs');
const { selectedDataset } = await import('../../app/dataset-runtime.mjs');
const { loadDatasetInputs } = await import('../../app/dataset-bootstrap.mjs');
const { buildWorld } = await import('../../app/data/world.mjs');
const { observedSkills } = await import('../../app/core/game-progress.mjs');
const { createTaskEngine } = await import('../../app/tasks/engine.mjs');
const { buildRealShapeDuoState } = await import('./real-shape-bench.mjs');

const inputs = await loadDatasetInputs(selectedDataset, { loadDefinitions: true, loadTaskMap: false });
const definitions = JSON.parse(inputs.definitionBytes.toString('utf8'));
const world = buildWorld(definitions, { dataset: selectedDataset });
const catalogueTasks = createTaskEngine(definitions).catalogue;
// The lightweight transition observer exists from the honest-bench change on.
// Older app code (a baseline on an earlier main) only offers the diagnostic
// lifecycle observer; receipts record which one reported retirements.
const schedulerSource = await readFile(fileURLToPath(new URL('../../app/tasks/scheduler.mjs', import.meta.url)), 'utf8');
const retirementObserver = schedulerSource.includes('onCalculatorTransition') ? 'transition' : 'lifecycle';
const membersMode = selectedDataset.id === 'duo-legacy';

/** Progressed: the real-shape duo (skills, quests, completions, travel rules, overrides). */
function progressedState() {
  return buildRealShapeDuoState({ world, definitions, createGroupState, observedSkills, catalogueTasks, scope: 'real-shape', membersMode, unlockedCount: membersMode ? 16 : 10 });
}
/** Zero-level control: the same two players and unlocked chunks, no progress and default rules. */
function zeroLevelState() {
  const progressed = progressedState();
  const state = createGroupState(progressed.members.map(member => ({ id: member.id, name: member.name, unlocked: [...member.unlocked] })));
  state.rules = { ...state.rules, 'content.f2p': !membersMode };
  for (const member of state.members) member.preferences = { ...member.preferences, setupGuide: 'skipped' };
  return state;
}
/** Locked surface neighbours of the first player's map, in a stable order. */
function frontier(unlocked, count = 24) {
  const owned = new Set(unlocked), seen = new Set(), out = [];
  for (const id of unlocked) for (const neighbour of world.neighbors.get(id) ?? []) {
    if (owned.has(neighbour) || seen.has(neighbour) || !world.chunks.has(neighbour) || world.surface && !world.surface.has(neighbour)) continue;
    seen.add(neighbour); out.push(neighbour);
  }
  return out.sort((a, b) => Number(a) - Number(b)).slice(0, count);
}
/** Counts only; no names or ids leave this process in receipts. */
function shape(state) {
  const sum = fn => state.members.reduce((total, member) => total + fn(member), 0);
  return { members: state.members.length, unlocked: sum(member => member.unlocked.length), completedTasks: sum(member => member.completedTasks?.length ?? 0),
    skillsAboveOne: sum(member => Object.values(member.skillProgress ?? {}).filter(skill => Number(skill?.level) > 1).length),
    quests: sum(member => Object.keys(member.questProgress ?? {}).length), rules: Object.keys(state.rules ?? {}).filter(key => state.rules[key] === true).length };
}

let app = null, dataDirectory = null, nextWorker = 0, nextRequest = 0;
const origin = performance.timeOrigin;
const report = event => { try { process.send({ type: 'lifecycle', at: origin + performance.now(), ...event }); } catch {} };
const reportRequest = event => { try { process.send({ type: 'request', at: origin + performance.now(), ...event }); } catch {} };
// Calculator ids: per-worker start, ready and exit events, so the bench can
// tell a running calculator from one that is still loading.
const workerIds = new WeakMap();
const workerId = worker => { if (!workerIds.has(worker)) workerIds.set(worker, ++nextWorker); return workerIds.get(worker); };
function watchWorker(worker, start) {
  const id = workerId(worker), previous = start?.previous;
  report({ event: 'start', worker: id, previous: previous ? { event: previous.event ?? null, initiator: previous.initiator ?? null, reason: previous.reason ?? null } : null });
  let ready = false;
  const onMessage = message => { if (!ready && message?.type === 'ready') { ready = true; report({ event: 'ready', worker: id }); } };
  worker.on?.('message', onMessage);
  worker.once?.('exit', () => { worker.off?.('message', onMessage); report({ event: 'exit', worker: id }); });
}
/**
 * Observes Preview requests (path and chunk id only) without changing them:
 * the server confirms a request is in flight, then reports how its response
 * ended (finished, or closed unfinished because the client went away).
 */
function observePreviews(server) {
  server.prependListener('request', (request, response) => {
    let url;
    try { url = new URL(request.url ?? '', 'http://127.0.0.1'); } catch { return; }
    if (!url.pathname.endsWith('/api/predict')) return;
    const id = ++nextRequest, chunkId = url.searchParams.get('chunkId');
    reportRequest({ event: 'predict-in-flight', request: id, chunkId });
    response.once('close', () => reportRequest({ event: 'predict-end', request: id, chunkId, finished: response.writableFinished, status: response.statusCode }));
  });
}

async function start(config) {
  if (app) throw new Error('ALREADY_STARTED');
  const dataDir = path.join(workspace, `server-${config.name}`);
  if (path.relative(workspace, dataDir).startsWith('..')) throw new Error('INVALID_DATA_DIR');
  dataDirectory = dataDir;
  const initialState = config.fixture === 'zero-level' ? zeroLevelState() : progressedState();
  validateState(initialState);
  // Short idle and residency deadlines let a calculator retire within a bench run.
  const idleMs = Number.isSafeInteger(config.idleMs) && config.idleMs > 0 ? config.idleMs : 3600000;
  for (const key of ['RS3_SESSION_ACTIVE_MS', 'RS3_SESSION_IDLE_MS', 'RS3_WORKER_IDLE_MS']) delete process.env[key];
  process.env.RS3_WORKER_IDLE_MS = String(idleMs);
  if (config.sessionMs) process.env.RS3_SESSION_ACTIVE_MS = process.env.RS3_SESSION_IDLE_MS = String(config.sessionMs);
  app = await createServer({
    dataDir, definitions, taskMap: {}, initialState, host: '127.0.0.1', port: 0, loopbackPort: undefined, publicOrigin: undefined,
    predictionPrewarm: config.predictionPrewarm !== false, retention: false,
    taskWorkerOptions: { idleMs, startupDeadlineMs: 180000,
      // The lightweight observer production uses: one event per retirement,
      // attributed to the calculator that retired.
      ...(retirementObserver === 'transition'
        ? { onCalculatorTransition: ({ worker, event, initiator, reason }) => report({ event, worker: worker ? workerId(worker) : null, initiator, reason }) }
        : { onCalculatorLifecycle: ({ worker, event, initiator, reason }) => report({ event, worker: worker ? workerId(worker) : null, initiator, reason }) }),
      onWorker: watchWorker },
    runeMetrics: { fetchImpl: async () => { throw new Error('Offline'); } },
    originalSync: { fetchImpl: async () => { throw new Error('Offline'); } },
    rateLimits: { unauthenticated: 100000, expensivePerIdentity: 100000 }, shutdownDeadlineMs: 5000,
  });
  observePreviews(app.server);
  await app.listen();
  if (new URL(app.inviteUrl).hostname !== '127.0.0.1') throw new Error('SERVER_ORIGIN');
  return { inviteUrl: app.inviteUrl, privateBase: `http://127.0.0.1:${app.address().port}`, accessToken: app.store.getAccessToken(),
    shape: shape(initialState), candidates: frontier(initialState.members[0].unlocked), dataset: selectedDataset.id, retirementObserver };
}

async function stop() {
  const current = app;
  app = null;
  await current?.close();
  return {};
}

process.on('message', async message => {
  if (!message || typeof message !== 'object' || message.type === 'lifecycle') return;
  try {
    let value;
    if (message.type === 'start') value = await start(message.config);
    else if (message.type === 'stop') value = await stop();
    // Published cold-solver packs: the warm store a restarted production server would reuse.
    else if (message.type === 'warm-store') value = { packs: dataDirectory ? (await readdir(path.join(dataDirectory, 'warm-store', 'cold-solver')).catch(() => [])).filter(name => name.endsWith('.warm')).length : null };
    // This process's event clock, for calibrating against the bench and the page.
    else if (message.type === 'clock') value = { at: origin + performance.now() };
    else if (message.type === 'exit') { await stop(); process.send({ id: message.id, value: {} }, () => process.exit(0)); return; }
    else throw new Error('UNKNOWN_MESSAGE');
    process.send({ id: message.id, value });
  } catch (error) {
    process.send({ id: message.id, error: String(error?.message ?? error).slice(0, 300) });
  }
});
process.once('disconnect', () => { void stop().finally(() => process.exit(0)); });
process.send({ type: 'hello', dataset: selectedDataset.id });
