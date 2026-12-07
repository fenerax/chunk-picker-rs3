import { copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { gunzipSync } from 'node:zlib';

const DEFAULT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function seededRandom(seed) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function sleep(ms, signal) {
  if (signal?.aborted) return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
  return new Promise((resolve, reject) => {
    const onAbort = () => { clearTimeout(timer); reject(Object.assign(new Error('Aborted'), { name: 'AbortError' })); };
    const timer = setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
const exists = file => stat(file).then(() => true, () => false);

function bfsSurface(world, startId, count) {
  const visited = new Set();
  const queue = [String(startId)];
  const out = [];
  while (queue.length && out.length < count) {
    const id = queue.shift();
    if (visited.has(id)) continue;
    visited.add(id);
    const chunk = world.chunks.get(id);
    if (!chunk || (world.surface && !world.surface.has(id))) continue;
    out.push(id);
    const neighbors = [...(world.neighbors.get(id) ?? [])]
      .filter(n => !visited.has(n) && (!world.surface || world.surface.has(n)))
      .sort((a, b) => Number(a) - Number(b));
    for (const n of neighbors) queue.push(n);
  }
  return out;
}

// A section claimed by hand: a split section of an unlocked chunk that the
// walk from Player 1's start area does not reach (12082-1 on the native map),
// else an unlocked chunk's first section (synthetic test worlds).
const CLAIMED_SECTIONS = ['12082-1'];
function claimedSection(world, unlocked) {
  const owned = new Set(unlocked);
  return CLAIMED_SECTIONS.find(key => { const [base, section] = key.split('-'); return owned.has(base) && world.sectionTopology?.get(base)?.has(section); }) ?? `${unlocked[0]}-1`;
}

function frontierChunks(world, unlocked, count) {
  const owned = new Set(unlocked);
  const candidates = [];
  const seen = new Set();
  for (const id of unlocked) {
    for (const neighbor of world.neighbors.get(id) ?? []) {
      if (owned.has(neighbor) || seen.has(neighbor)) continue;
      if (world.surface && !world.surface.has(neighbor)) continue;
      if (!world.chunks.has(neighbor)) continue;
      seen.add(neighbor);
      candidates.push(neighbor);
    }
  }
  candidates.sort((a, b) => Number(a) - Number(b));
  return candidates.slice(0, count);
}

/** Rows suitable for state.tasks from an engine identity catalogue. */
export function catalogueTaskRows(catalogue) {
  return (catalogue ?? []).filter(task => task && typeof task.id === 'string' && task.id
    && typeof task.category === 'string' && task.category && typeof (task.label ?? task.rawLabel) === 'string' && (task.label ?? task.rawLabel))
    .map(({ id, label, rawLabel, category }) => ({ id, label: label || rawLabel, category }));
}

/**
 * Build a 100% synthetic Members duo state. Zero personal data.
 *
 * scope 'real-shape' mirrors a real migrated production save (rules, legacy
 * envelope, observed skills, quests, completed tasks and player overrides).
 * scope 'control' keeps the same roster, map and progress in the default
 * catalogue variant. Both scopes stay inside the WASM cold solver's compiled
 * scope; a real-shape run first primes its variant's pack (see the bench).
 *
 * catalogueTasks are engine catalogue rows ({ id, label, category }); they
 * become state.tasks so completions and quest progress validate.
 */
export function buildRealShapeDuoState({ world, definitions, createGroupState, observedSkills, catalogueTasks = [], membersMode = true, unlockedCount = 16,
  scope = 'real-shape', completedTaskCount = 140, completedQuestCount = 18 }) {
  if (scope !== 'real-shape' && scope !== 'control') throw new TypeError(`Unknown state scope: ${scope}`);
  const realShape = scope === 'real-shape';
  const startA = world.chunks.has('12850') ? '12850' : [...world.chunks.keys()][0];
  const startB = world.chunks.has('12854') ? '12854' : [...world.chunks.keys()][Math.min(1, world.chunks.size - 1)];
  const unlockedA = bfsSurface(world, startA, unlockedCount);
  const unlockedB = bfsSurface(world, startB, unlockedCount);

  const state = createGroupState([
    { id: 'player1', name: 'Synthetic Player 1' },
    { id: 'player2', name: 'Synthetic Player 2' },
  ]);

  state.rules = realShape ? {
    ...state.rules,
    'content.f2p': !membersMode,
    'tasks.cache-skill-guide': true,
    'tasks.cache-combat-corrections': true,
    'travel.automatic': true,
    'access.transport': true,
  } : { ...state.rules, 'content.f2p': !membersMode };

  const p1 = state.members[0];
  const p2 = state.members[1];
  p1.unlocked = unlockedA;
  p2.unlocked = unlockedB;

  if (realShape) {
    // Migrated-save envelope mirroring saves imported from the original picker.
    state.legacy = {
      maps: {
        'synth-map-0': { rules: {} },
        'synth-map-1': { rules: {} },
      },
      // The marker app/tasks/migration.mjs writes (schema 2, every owner migrated).
      gameplayMigration: {
        schemaVersion: 2,
        progressAliasesVersion: 1,
        migratedMembers: [
          { memberId: 'player1', sourceMapId: 'synth-map-0' },
          { memberId: 'player2', sourceMapId: 'synth-map-1' },
        ],
        journalMigratedMembers: [],
        imported: {},
        unresolved: [],
        taskStatusProvenance: [],
        warnings: [],
      },
    };
    p1.sourceMapId = 'synth-map-0';
    p2.sourceMapId = 'synth-map-1';
  }
  p1.runescapeName = 'SynthOne';
  p2.runescapeName = 'SynthTwo';
  p1.preferences = { ...p1.preferences, setupGuide: 'skipped' };
  p2.preferences = { ...p2.preferences, setupGuide: 'skipped' };

  // Realistic personal progress on Player 1 (levels up to 77, completed tasks & quests).
  const skills = observedSkills ?? ['Attack', 'Defence', 'Strength', 'Constitution', 'Ranged', 'Prayer', 'Magic',
    'Cooking', 'Woodcutting', 'Fletching', 'Fishing', 'Firemaking', 'Crafting', 'Smithing', 'Mining',
    'Herblore', 'Agility', 'Thieving', 'Slayer', 'Farming', 'Runecrafting', 'Hunter', 'Construction',
    'Summoning', 'Dungeoneering', 'Divination', 'Invention', 'Archaeology', 'Necromancy'];
  p1.skillProgress = {};
  skills.forEach((skill, idx) => {
    const level = Math.min(77, 25 + ((idx * 7) % 53));
    p1.skillProgress[skill] = {
      level,
      xp: level * 15000,
      source: 'runemetrics',
      runescapeName: 'SynthOne',
      fetchedAt: '2026-01-01T00:00:00.000Z',
    };
  });

  // Completed catalogue tasks and quests need their state.tasks rows.
  const rows = catalogueTaskRows(catalogueTasks);
  const isQuest = task => task.category.toLowerCase() === 'quest';
  const questTasks = rows.filter(isQuest).slice(0, completedQuestCount);
  const regularTasks = rows.filter(task => !isQuest(task)).slice(0, completedTaskCount);
  const savedRows = new Map(state.tasks.map(task => [task.id, task]));
  for (const task of rows) if (!savedRows.has(task.id)) savedRows.set(task.id, task);
  state.tasks = [...savedRows.values()];
  p1.completedTasks = [...questTasks.map(t => t.id), ...regularTasks.map(t => t.id)];
  p1.questProgress = {};
  for (const q of questTasks) {
    p1.questProgress[q.id] = {
      title: q.label,
      source: 'runemetrics',
      runescapeName: 'SynthOne',
      fetchedAt: '2026-01-01T00:00:00.000Z',
    };
  }

  if (realShape) {
    // Player overrides mirroring real duo play, on real game keys that change
    // what each player can do: a section claimed by hand, a manual boss
    // unlock, backlogged sources, blocked and claimed areas and a Slayer lock.
    // (A catalogue teleport override is outside the compiled scope, so
    // --require-wasm could not pass with one; none is set.)
    p1.sectionOverrides = { [claimedSection(world, unlockedA)]: true };
    p1.bossUnlocks = { 'kalphite-queen': true };
    p1.sourceBacklogs = { monsters: { Cow: true }, items: { Feather: true } };
    p1.transportFacts = { currencies: { Coins: 25000 } };

    p2.areaOverrides = { 'Kalphite Hive': false, Zanaris: true };
    p2.slayerLock = { level: 30 };
  }

  return state;
}

function summarize(vals) {
  const clean = vals.filter(v => typeof v === 'number' && Number.isFinite(v)).sort((a, b) => a - b);
  if (!clean.length) return { median: null, mean: null, p95: null, min: null, max: null };
  const mid = Math.floor(clean.length / 2);
  const median = clean.length % 2 ? clean[mid] : (clean[mid - 1] + clean[mid]) / 2;
  const mean = clean.reduce((a, b) => a + b, 0) / clean.length;
  const p95 = clean[Math.min(clean.length - 1, Math.ceil(0.95 * clean.length) - 1)];
  return {
    median: Number(median.toFixed(1)),
    mean: Number(mean.toFixed(1)),
    p95: Number(p95.toFixed(1)),
    min: Number(clean[0].toFixed(1)),
    max: Number(clean[clean.length - 1].toFixed(1)),
  };
}

function parseArgs(argv) {
  const opts = {
    coreRoot: DEFAULT_ROOT,
    releaseDir: null,
    companionRoot: process.env.RS3_PERF_COMPANION_ROOT ?? null,
    mode: 'real-shape',
    rolls: 5,
    toggles: 4,
    rapidClicks: 5,
    rapidIntervalMs: 250,
    maxCalculators: 2,
    requireWasm: false,
    maxCancelledKills: null,
    maxResidentKills: null,
    label: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--release-dir') opts.releaseDir = argv[++i];
    else if (arg === '--core-root') opts.coreRoot = argv[++i];
    else if (arg === '--companion-root') opts.companionRoot = argv[++i];
    else if (arg === '--mode') opts.mode = argv[++i];
    else if (arg === '--in-scope-control') opts.mode = 'control';
    else if (arg === '--rolls') opts.rolls = Number(argv[++i]);
    else if (arg === '--toggles') opts.toggles = Number(argv[++i]);
    else if (arg === '--rapid-clicks') opts.rapidClicks = Number(argv[++i]);
    else if (arg === '--rapid-interval-ms') opts.rapidIntervalMs = Number(argv[++i]);
    else if (arg === '--max-calculators') opts.maxCalculators = Number(argv[++i]);
    else if (arg === '--require-wasm') opts.requireWasm = true;
    else if (arg === '--max-cancelled-kills') opts.maxCancelledKills = Number(argv[++i]);
    else if (arg === '--max-resident-kills') opts.maxResidentKills = Number(argv[++i]);
    else if (arg === '--label') opts.label = argv[++i];
    else throw new TypeError(`Unknown argument: ${arg}`);
  }
  if (opts.mode !== 'real-shape' && opts.mode !== 'control') throw new TypeError(`--mode must be real-shape or control, not ${opts.mode}`);
  opts.label ??= opts.mode;
  return opts;
}

const RS3_ENV = /^RS3_/;

export async function runRealShapeBench(opts) {
  opts = { mode: 'real-shape', rolls: 5, toggles: 4, rapidClicks: 5, rapidIntervalMs: 250, maxCalculators: 2,
    requireWasm: false, maxCancelledKills: null, maxResidentKills: null, ...opts };
  opts.label ??= opts.mode;
  // The caller's RS3_* environment is restored however this run ends.
  const savedEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => RS3_ENV.test(key)));
  const runSignal = opts.signal ?? null;
  const checkAborted = () => { if (runSignal?.aborted) throw Object.assign(new Error('Aborted'), { name: 'AbortError' }); };
  let scratchRoot, primer, server, agent;
  try {
    let coreRoot = opts.coreRoot ?? DEFAULT_ROOT;
    scratchRoot = await mkdtemp(path.join(os.tmpdir(), `rs3-real-shape-${opts.label}-`));
    const serverDataDir = path.join(scratchRoot, 'data');
    await mkdir(serverDataDir, { recursive: true });

    for (const key of Object.keys(process.env)) if (RS3_ENV.test(key)) delete process.env[key];

    if (opts.releaseDir) {
      const config = JSON.parse(await readFile(path.join(opts.releaseDir, 'config.json'), 'utf8'));
      coreRoot = config.coreRoot;
      process.env.RS3_DATASET = config.datasetId ?? 'duo-legacy';
      process.env.RS3_TASK_WORKER_MODE = config.runtimeOptions?.taskWorkerMode ?? 'process';
      if (config.packsDir) process.env.RS3_PACKS_DIR = config.packsDir;
      if (config.selection?.path) process.env.RS3_PACK_SELECTION = config.selection.path;
      if (config.profile?.path) process.env.RS3_DATASET_PROFILE = config.profile.path;
      if (config.profile?.sha256) process.env.RS3_DATASET_PROFILE_SHA256 = config.profile.sha256;
      if (config.addons?.path) process.env.RS3_PRIVATE_ADDON = config.addons.path;
      if (config.addons?.sha256) process.env.RS3_PRIVATE_ADDON_SHA256 = config.addons.sha256;
      opts.maxCalculators = config.multiPicker?.maxCalculators ?? opts.maxCalculators;
    } else if (opts.companionRoot) {
      process.env.RS3_PERF_COMPANION_ROOT = opts.companionRoot;
      const { selectCompanion } = await import(pathToFileURL(path.join(coreRoot, 'scripts/perf/inputs.mjs')).href);
      await selectCompanion(path.join(scratchRoot, 'companion'));
      process.env.RS3_TASK_WORKER_MODE = 'process';
    } else {
      process.env.RS3_TASK_WORKER_MODE = 'process';
    }

    // Leave RS3_WASM_SOLVER and RS3_JOURNALED_SAVE unset (exact production defaults).
    process.env.RS3_COLD_SOLVER_PUBLISH_DELAY_MS = '500';
    process.env.RS3_SIGNIN = 'off';

    const coreImport = rel => import(pathToFileURL(path.join(coreRoot, rel)).href);
    const { selectedDataset } = await coreImport('app/dataset-runtime.mjs');
    const { loadDatasetInputs } = await coreImport('app/dataset-bootstrap.mjs');
    const { buildWorld } = await coreImport('app/data/world.mjs');
    const { createGroupState, validateState } = await coreImport('app/core/state.mjs');
    const { observedSkills } = await coreImport('app/core/game-progress.mjs');
    const { createTaskEngine } = await coreImport('app/tasks/engine.mjs');
    const { createServer } = await coreImport('app/server.mjs');
    const { stateScopeProblems } = await coreImport('app/tasks/cold-solver/state-bind.mjs');
    // Older checkouts used one fixed 25 ms watchdog and did not export it.
    const schedulerModule = await coreImport('app/tasks/scheduler.mjs');
    const cancelledGraceMs = schedulerModule.CANCELLED_GRACE_MS ?? 25;
    const residentCancelledGraceMs = schedulerModule.RESIDENT_CANCELLED_GRACE_MS ?? cancelledGraceMs;
    const predictCancelledGraceMs = schedulerModule.PREDICT_CANCELLED_GRACE_MS ?? cancelledGraceMs;
    let playV2HydrateMod = null;
    try { playV2HydrateMod = await coreImport('app/play-v2-hydrate.mjs'); } catch {}

    const originalData = await loadDatasetInputs(selectedDataset, { loadDefinitions: true, loadTaskMap: false });
    const definitions = JSON.parse(originalData.definitionBytes.toString('utf8'));
    const world = buildWorld(definitions, { dataset: selectedDataset });
    // Definition-derived identities are stable across catalogue variants.
    const catalogueTasks = createTaskEngine(definitions).catalogue;

    const initialState = buildRealShapeDuoState({
      world,
      definitions,
      createGroupState,
      observedSkills,
      catalogueTasks,
      scope: opts.mode,
      membersMode: selectedDataset.id === 'duo-legacy',
      unlockedCount: selectedDataset.id === 'duo-legacy' ? 16 : 10,
    });
    validateState(initialState);
    const fixture = {
      catalogueTasks: initialState.tasks.length,
      completedTasks: initialState.members[0].completedTasks.length,
      completedQuests: Object.keys(initialState.members[0].questProgress ?? {}).length,
    };
    if (!fixture.completedTasks || !fixture.completedQuests) {
      throw new Error(`Synthetic fixture has no completed tasks or quests (${JSON.stringify(fixture)}).`);
    }

    const scopeProblemsByMember = {};
    for (const member of initialState.members) {
      scopeProblemsByMember[member.id] = stateScopeProblems(initialState, member.id, { maxMembers: 5 });
    }
    if (opts.mode === 'control') {
      const problems = Object.values(scopeProblemsByMember).flat();
      if (problems.length) throw new Error(`Control fixture is outside the WASM solver scope: ${problems.join('; ')}`);
    }

    const frontier = frontierChunks(world, initialState.members[0].unlocked, Math.max(8, opts.rapidClicks + 2));
    if (frontier.length < 2 + opts.rapidClicks) {
      throw new Error(`Only ${frontier.length} frontier chunks; the workload needs ${2 + opts.rapidClicks} (two quiet clicks + ${opts.rapidClicks} storm clicks).`);
    }


    agent = new http.Agent({ keepAlive: true, maxSockets: 8 });
    function httpRequest({ port, method = 'GET', path: reqPath, headers = {}, body, signal }) {
      const combinedSignal = signal && runSignal ? AbortSignal.any([signal, runSignal]) : (signal ?? runSignal);
      if (combinedSignal?.aborted) {
        return Promise.reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
      }
      return new Promise((resolve, reject) => {
        const started = performance.now();
        const req = http.request({
          hostname: '127.0.0.1',
          port,
          method,
          path: reqPath,
          agent,
          headers: { 'accept-encoding': 'gzip', ...headers },
        }, res => {
          const chunks = [];
          res.on('data', chunk => chunks.push(chunk));
          res.on('end', () => {
            try {
              const raw = Buffer.concat(chunks);
              const enc = (res.headers['content-encoding'] ?? '').toLowerCase();
              const decoded = enc === 'gzip' && raw.length ? gunzipSync(raw) : raw;
              const json = decoded.length && (res.headers['content-type'] ?? '').includes('json')
                ? JSON.parse(decoded.toString('utf8')) : null;
              resolve({ status: res.statusCode, headers: res.headers, wireBytes: raw.length, elapsedMs: performance.now() - started, json });
            } catch (error) { reject(error); }
          });
        });
        req.on('error', reject);
        if (combinedSignal) {
          const onAbort = () => { req.destroy(Object.assign(new Error('Aborted'), { name: 'AbortError' })); };
          if (combinedSignal.aborted) { onAbort(); return; }
          combinedSignal.addEventListener('abort', onAbort, { once: true });
          req.on('close', () => combinedSignal.removeEventListener('abort', onAbort));
        }
        if (body !== undefined) req.write(body);
        req.end();
      });
    }

    // Every measured step must succeed: a failed or empty step is not a timing.
    const failures = [];
    const stepChecks = [];
    function checkStep(name, res, checks) {
      const missing = checks.filter(([, valid]) => !valid(res?.json)).map(([label]) => label);
      const ok = res?.status === 200 && missing.length === 0;
      stepChecks.push({ step: name, status: res?.status ?? null, ok, ...(missing.length ? { missing } : {}) });
      if (!ok) failures.push(`${name}: expected HTTP 200 with ${checks.map(([label]) => label).join(', ')}; got ${res?.status ?? 'no response'}${missing.length ? `, invalid/missing ${missing.join(', ')}` : ''}.`);
      return ok;
    }
    const tasksFields = [['tasks', j => Array.isArray(j?.tasks) || j?.format === 'play-v2']];
    const predictFields = [['delta.tasksAdded', j => Array.isArray(j?.delta?.tasksAdded)], ['stateRevision', j => Number.isSafeInteger(j?.stateRevision)]];
    const planningFields = [['format', j => j?.format === 'chunk-planning-v1'], ['rows', j => Array.isArray(j?.rows)], ['stateRevision', j => Number.isSafeInteger(j?.stateRevision)]];
    const ms = value => Number.isFinite(value) ? Number(value.toFixed(1)) : null;

    // Steady state: a production server keeps each catalogue variant's pack in
    // its warm store, published after that variant's first miss. The
    // real-shape rules select one non-default variant, so a priming server
    // with its own scratch data publishes it (and the default), and the
    // measured server starts with only those pack files copied in: no saved
    // state, reply results or residency from priming. Its initial cold loads
    // can then use the solver, as they would after any earlier restart.
    const packFiles = async directory => (await readdir(directory).catch(() => [])).filter(name => name.endsWith('.warm'));
    const anyMemberInScope = Object.values(scopeProblemsByMember).some(problems => Array.isArray(problems) && problems.length === 0);
    let variantPackPriming = null;
    if (opts.mode === 'real-shape' && anyMemberInScope) {
      checkAborted();
      const primeStarted = performance.now();
      const primeDir = path.join(scratchRoot, 'prime');
      primer = await createServer({ dataDir: primeDir, initialState: structuredClone(initialState), port: 0, host: '127.0.0.1',
        loopbackPort: undefined, publicOrigin: undefined, predictionPrewarm: false, taskWorkerOptions: { maxCalculators: opts.maxCalculators }, random: seededRandom(1729) });
      const primePackDir = path.join(primeDir, 'warm-store', 'cold-solver');
      let primed = [];
      try {
        checkAborted();
        await primer.listen();
        checkAborted();
        const invite = new URL(primer.inviteUrl), primePort = Number(invite.port);
        const primeAuth = await httpRequest({ port: primePort, path: invite.pathname + invite.search });
        const headers = { cookie: primeAuth.headers['set-cookie']?.[0]?.split(';')[0], origin: invite.origin, 'sec-fetch-site': 'same-origin' };
        const primeRev = (await httpRequest({ port: primePort, path: '/api/state?view=play-v1', headers })).json?.state?.revision;
        await Promise.all([
          httpRequest({ port: primePort, path: `/api/tasks?view=play-v1&projection=duo-sidebar-v1&memberId=player1&revision=${primeRev}`, headers }),
          httpRequest({ port: primePort, path: `/api/tasks?view=play-v1&lane=duo-v1&peerFor=player1&memberId=player2&revision=${primeRev}`, headers }),
        ]);
        // The default pack and the fixture variant's pack.
        const primeDeadline = performance.now() + 240_000;
        while ((primed = await packFiles(primePackDir)).length < 2 && performance.now() < primeDeadline) {
          await sleep(250, runSignal);
        }
      } finally {
        await primer.close().catch(() => {});
        primer = null;
      }
      checkAborted();
      const packDir = path.join(serverDataDir, 'warm-store', 'cold-solver');
      await mkdir(packDir, { recursive: true });
      for (const name of primed) await copyFile(path.join(primePackDir, name), path.join(packDir, name));
      variantPackPriming = { packs: primed.length, ms: ms(performance.now() - primeStarted) };
      if (opts.requireWasm && primed.length < 2) {
        failures.push(`Priming published ${primed.length} cold-solver pack(s); the real-shape fixture needs the default and its own variant.`);
      }
    } else if (opts.mode === 'real-shape') {
      variantPackPriming = { skipped: true, reason: 'no-member-in-scope', packs: 0, ms: 0 };
    }

    checkAborted();
    let workerSpawns = 0;
    const retirements = [];
    server = await createServer({
      dataDir: serverDataDir,
      initialState,
      port: 0,
      host: '127.0.0.1',
      loopbackPort: undefined,
      publicOrigin: undefined,
      predictionPrewarm: false,
      taskWorkerOptions: {
        maxCalculators: opts.maxCalculators,
        onWorker() { workerSpawns++; },
        onCalculatorLifecycle(event) {
          if (event.event === 'retirement' || event.event === 'failure') {
            retirements.push({ event: event.event, initiator: event.initiator, reason: event.reason });
          }
        },
      },
      random: seededRandom(1729),
    });

    checkAborted();
    await server.listen();
    checkAborted();
    const inviteUrl = new URL(server.inviteUrl);
    const port = Number(inviteUrl.port);
    const origin = inviteUrl.origin;
    const authRes = await httpRequest({ port, path: inviteUrl.pathname + inviteUrl.search });
    const cookie = authRes.headers['set-cookie']?.[0]?.split(';')[0];
    const baseHeaders = { cookie, origin, 'sec-fetch-site': 'same-origin' };
    const adminHeaders = { ...baseHeaders, authorization: `Bearer ${server.store.getAccessToken()}` };

    const stateRes = await httpRequest({ port, path: '/api/state?view=play-v1', headers: baseHeaders });
    if (stateRes.status !== 200 || !stateRes.json?.state) {
      throw new Error(`GET /api/state failed (${stateRes.status}): ${JSON.stringify(stateRes.json)}`);
    }
    const rev = stateRes.json.state.revision;
    const datasetDigest = stateRes.json?.dataset?.digest ?? selectedDataset.digest;
    // Startup migration may rewrite saved progress: report what the server kept.
    const startedMember = server.store.getState().members.find(member => member.id === 'player1');
    fixture.completedTasksAfterStart = startedMember?.completedTasks?.length ?? 0;
    fixture.completedQuestsAfterStart = Object.keys(startedMember?.questProgress ?? {}).length;
    if (!fixture.completedTasksAfterStart || !fixture.completedQuestsAfterStart) {
      failures.push(`Server startup dropped the fixture's completed tasks or quests (${JSON.stringify(fixture)}).`);
    }

    // Wait briefly for initial background cold-solver pack publication (steady-state server).
    const packDir = path.join(serverDataDir, 'warm-store', 'cold-solver');
    const packDeadline = performance.now() + 15_000;
    let coldPackPublished = false;
    while (performance.now() < packDeadline) {
      try {
        const files = await readdir(packDir);
        if (files.some(n => !n.startsWith('.') && !n.endsWith('.tmp'))) { coldPackPublished = true; break; }
      } catch {}
      await sleep(100, runSignal);
    }
    await sleep(300, runSignal);

    // Action 1: Cold first task load (sidebar + duo, matching Chrome's real load sequence)
    const coldStart = performance.now();
    const [sidebarRes, duoRes] = await Promise.all([
      httpRequest({ port, path: `/api/tasks?view=play-v1&projection=duo-sidebar-v1&memberId=player1&revision=${rev}`, headers: baseHeaders }),
      httpRequest({ port, path: `/api/tasks?view=play-v1&lane=duo-v1&peerFor=player1&memberId=player2&revision=${rev}`, headers: baseHeaders }),
    ]);
    const coldWallMs = performance.now() - coldStart;
    checkStep('cold sidebar tasks', sidebarRes, tasksFields);
    checkStep('cold duo tasks', duoRes, tasksFields);
    // Each member's initial evaluation: player1's in the sidebar load, player2's
    // in the duo lane. Live timings flag a computed reply that used the solver.
    const coldTimings = (await httpRequest({ port, path: '/api/admin/live-timings', headers: adminHeaders })).json?.windows?.['24h'] ?? [];
    const initialMemberWasm = Object.fromEntries([['player1', 'tasks-sidebar'], ['player2', 'tasks-duo']].map(([memberId, action]) => {
      const row = coldTimings.find(r => r.action === action);
      return [memberId, { scopeProblems: scopeProblemsByMember[memberId] ?? null, coldLoad: action, computed: (row?.count ?? 0) - (row?.cached ?? 0), coldSolverHit: (row?.coldSolverHit ?? 0) > 0 }];
    }));

    let catalogueIndex = null, catalogueDigest = null;
    if (playV2HydrateMod && datasetDigest) {
      const catRes = await httpRequest({ port, path: `/api/task-catalogue?digest=${encodeURIComponent(datasetDigest)}`, headers: baseHeaders });
      if (catRes.status === 200 && catRes.json) {
        catalogueIndex = playV2HydrateMod.indexTaskCatalogue(catRes.json);
        catalogueDigest = catalogueIndex.catalogueDigest;
      }
    }
    await sleep(300, runSignal);

    // Action 2: Quiet chunk clicks (click #1 builds planningIndex; click #2 reuses it)
    async function chunkClick(name, chunkId, signal) {
      const started = performance.now();
      const [predictRes, planRes] = await Promise.all([
        httpRequest({ port, path: `/api/predict?memberId=player1&chunkId=${chunkId}`, headers: baseHeaders, signal }),
        httpRequest({ port, path: `/api/chunk-planning?memberId=player1&chunkId=${chunkId}`, headers: baseHeaders, signal }),
      ]);
      const wallMs = performance.now() - started;
      checkStep(`${name} predict`, predictRes, predictFields);
      checkStep(`${name} chunk-planning`, planRes, planningFields);
      return { chunkId, wallMs, predictRes, planRes };
    }
    const quietClickSummary = click => ({
      chunkId: click.chunkId,
      wallMs: ms(click.wallMs),
      chunkPlanningMs: ms(click.planRes.elapsedMs),
      chunkPlanningWorkerMs: ms(click.planRes.json?.cache?.evaluationMs),
      predictMs: ms(click.predictRes.elapsedMs),
      predictWorkerMs: ms(click.predictRes.json?.cache?.evaluationMs),
      predictEngineMs: ms(click.predictRes.json?.cache?.timingMs?.engineMs),
    });
    const quiet1 = await chunkClick('quiet click #1', frontier[0]);
    await sleep(300, runSignal);
    const quiet2 = await chunkClick('quiet click #2', frontier[1]);
    await sleep(300, runSignal);

    // Action 3: Rapid chunk-click storm (click N chunks rapidly, aborting previous requests like a real user browsing chunks)
    const spawnsBeforeStorm = workerSpawns;
    const retirementsBeforeStorm = retirements.length;
    const stormChunks = frontier.slice(2, 2 + opts.rapidClicks);
    let prevController = null, lastAbortAt = null;
    let finalStormPair = null;
    const stormStarted = performance.now();
    for (let i = 0; i < stormChunks.length; i++) {
      if (prevController) { prevController.abort(); lastAbortAt = performance.now(); }
      const ctrl = new AbortController();
      prevController = ctrl;
      const cid = stormChunks[i];
      if (i < stormChunks.length - 1) {
        // Abandoned clicks are meant to abort: their outcome is not a measurement.
        for (const route of ['predict', 'chunk-planning']) {
          httpRequest({ port, path: `/api/${route}?memberId=player1&chunkId=${cid}`, headers: baseHeaders, signal: ctrl.signal }).catch(() => {});
        }
        await sleep(opts.rapidIntervalMs, runSignal);
      } else {
        const click = await chunkClick('final storm click', cid, ctrl.signal).catch(error => {
          if (runSignal?.aborted) throw error;
          return { error };
        });
        if (click.error) failures.push(`final storm click failed: ${click.error.message}`);
        finalStormPair = {
          chunkId: cid,
          lastClickPredictMs: ms(click.predictRes?.elapsedMs),
          lastClickChunkPlanningMs: ms(click.planRes?.elapsedMs),
          lastClickWallMs: ms(click.wallMs),
          predictStatus: click.predictRes?.status ?? null,
          planStatus: click.planRes?.status ?? null,
        };
      }
    }
    if (!Number.isSafeInteger(opts.rapidClicks) || opts.rapidClicks < 1 || stormChunks.length < opts.rapidClicks || !finalStormPair) {
      failures.push(`Rapid chunk-click storm must run at least 1 click (requested ${opts.rapidClicks}, ran ${stormChunks.length}).`);
    }
    const stormTotalMs = performance.now() - stormStarted;
    // A cancelled calculation is killed only when its grace expires: observe
    // the whole window after the last abandoned click, including the longest
    // (advisory Preview) grace, so no late kill escapes the count.
    if (lastAbortAt !== null) await sleep(Math.max(0, lastAbortAt + Math.max(cancelledGraceMs, residentCancelledGraceMs, predictCancelledGraceMs) + 250 - performance.now()), runSignal);
    const stormRetirements = retirements.slice(retirementsBeforeStorm);
    const stormSpawns = workerSpawns - spawnsBeforeStorm;
    const advisoryCancelledGraceKills = stormRetirements.filter(r => r.reason === 'cancelled-grace').length;
    const residentCancelledGraceKills = stormRetirements.filter(r => r.reason === 'resident-cancelled-grace').length;
    const cancelledGraceKills = advisoryCancelledGraceKills + residentCancelledGraceKills;
    await sleep(200, runSignal);

    // Action 4: Unprepared rolls + task toggles
    const commandQuery = catalogueDigest
      ? `/api/command?view=play-v1&tasks=play-v2&tasksMemberId=player1&tasksCatalogue=${catalogueDigest}`
      : '/api/command?view=play-v1&tasks=play-v1&tasksMemberId=player1';
    const tasksQuery = catalogueDigest
      ? `/api/tasks?view=play-v2&memberId=player1&catalogue=${catalogueDigest}`
      : '/api/tasks?view=play-v1&memberId=player1';

    async function runCommand(name, command) {
      const before = server.store.getState();
      const body = Buffer.from(JSON.stringify({ expectedRevision: before.revision, command }));
      const started = performance.now();
      const cmdRes = await httpRequest({
        port, method: 'POST', path: commandQuery,
        headers: { ...baseHeaders, 'content-type': 'application/json', 'content-length': String(body.length) },
        body,
      });
      // Only an accepted command that advanced the save is a measurement.
      const after = server.store.getState().revision;
      if (cmdRes.status !== 200 || after !== before.revision + 1) {
        failures.push(`${name}: command was not accepted (HTTP ${cmdRes.status}, revision ${before.revision} -> ${after}): ${String(JSON.stringify(cmdRes.json?.error ?? cmdRes.json)).slice(0, 200)}`);
        return { accepted: false, status: cmdRes.status, tasks: [] };
      }
      let wireBytes = cmdRes.wireBytes;
      let rawTasks = cmdRes.json?.tasks ?? null;
      const inline = Boolean(rawTasks && typeof rawTasks === 'object' && rawTasks.stateRevision === before.revision + 1
        && (Array.isArray(rawTasks.tasks) || rawTasks.format === 'play-v2'));
      if (!inline) {
        const tRes = await httpRequest({ port, path: tasksQuery, headers: baseHeaders });
        if (!checkStep(`${name} follow-up tasks`, tRes, tasksFields)) return { accepted: false, status: tRes.status, tasks: [] };
        wireBytes += tRes.wireBytes;
        rawTasks = tRes.json;
      }
      const hydrated = rawTasks?.format === 'play-v2' && catalogueIndex ? playV2HydrateMod.hydratePlayV2(rawTasks, catalogueIndex) : rawTasks;
      if (!Array.isArray(hydrated?.tasks) || hydrated?.stateRevision !== before.revision + 1) {
        failures.push(`${name}: task payload invalid after ${inline ? 'inline' : 'follow-up'} read (stateRevision=${hydrated?.stateRevision}).`);
        return { accepted: false, status: cmdRes.status, tasks: [] };
      }
      return {
        accepted: true,
        status: cmdRes.status,
        totalHttpMs: ms(performance.now() - started),
        workerTotalMs: ms(hydrated?.cache?.evaluationMs),
        engineMs: ms(hydrated?.cache?.timingMs?.engineMs),
        wireBytes,
        inline,
        tasks: hydrated?.tasks ?? [],
      };
    }

    const rollResults = [];
    let lastTasks = sidebarRes.json?.tasks ?? [];
    for (let i = 0; i < opts.rolls; i++) {
      const r = await runCommand(`roll #${i + 1}`, { type: 'roll', memberId: 'player1', count: 1 });
      if (r.tasks.length) lastTasks = r.tasks;
      rollResults.push(r);
      await sleep(50, runSignal);
    }

    const toggleTask = lastTasks.find(t => t && t.id && !t.completed && t.status !== 'completed') ?? lastTasks[0];
    const toggleResults = [];
    if (opts.toggles > 0 && !toggleTask?.id) failures.push('No task was available to toggle.');
    if (toggleTask?.id) {
      for (let i = 0; i < opts.toggles; i++) {
        toggleResults.push(await runCommand(`toggle #${i + 1}`, { type: 'complete-task', memberId: 'player1', taskId: toggleTask.id, completed: i % 2 === 0 }));
        await sleep(30, runSignal);
      }
    }
    const acceptedRolls = rollResults.filter(r => r.accepted);
    const acceptedToggles = toggleResults.filter(r => r.accepted);

    // Read live-timings summary (including zero-PII coldSolverHit counts!)
    const timingsRes = await httpRequest({ port, path: '/api/admin/live-timings', headers: adminHeaders });
    const rows24h = timingsRes.json?.windows?.['24h'] ?? [];
    const liveTimingsSummary = Object.fromEntries(
      rows24h.filter(r => r.count > 0).map(r => [r.action, {
        count: r.count,
        cached: r.cached,
        coldSolverHit: r.coldSolverHit ?? 0,
        calculatorStarted: r.calculatorStarted,
        failed: r.failed,
        p50: Math.round(r.p50),
        max: Math.round(r.max),
      }])
    );
    const totalColdSolverHits = rows24h.reduce((sum, r) => sum + (r.coldSolverHit ?? 0), 0);

    await server.close();
    server = null;

    const report = {
      label: opts.label,
      mode: opts.mode,
      datasetId: selectedDataset.id,
      nodeVersion: process.version,
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      cpuCount: os.cpus().length,
      maxCalculators: opts.maxCalculators,
      fixture,
      coldPackPublished,
      variantPackPriming,
      playV2Active: Boolean(catalogueDigest),
      scopeProblemsByMember,
      initialMemberWasm,
      totalColdSolverHits,
      workerSpawns,
      retirements,
      steps: stepChecks,
      actions: {
        coldFirstLoad: {
          wallMs: ms(coldWallMs),
          sidebarMs: ms(sidebarRes.elapsedMs),
          sidebarEngineMs: ms(sidebarRes.json?.cache?.timingMs?.engineMs),
          duoMs: ms(duoRes.elapsedMs),
          duoEngineMs: ms(duoRes.json?.cache?.timingMs?.engineMs),
        },
        quietChunkClick: quietClickSummary(quiet1),
        quietChunkClick2: quietClickSummary(quiet2),
        rapidChunkClickStorm: {
          clicks: stormChunks.length,
          intervalMs: opts.rapidIntervalMs,
          totalStormMs: ms(stormTotalMs),
          stormSpawns,
          cancelledGraceMs,
          residentCancelledGraceMs,
          predictCancelledGraceMs,
          cancelledGraceKills,
          advisoryCancelledGraceKills,
          residentCancelledGraceKills,
          stormRetirements,
          finalClick: finalStormPair,
        },
        unpreparedRolls: {
          count: rollResults.length,
          accepted: acceptedRolls.length,
          inlineCount: acceptedRolls.filter(r => r.inline).length,
          totalHttpMs: summarize(acceptedRolls.map(r => r.totalHttpMs)),
          workerTotalMs: summarize(acceptedRolls.map(r => r.workerTotalMs)),
          engineMs: summarize(acceptedRolls.map(r => r.engineMs)),
          wireBytes: summarize(acceptedRolls.map(r => r.wireBytes)),
        },
        taskToggles: {
          count: toggleResults.length,
          accepted: acceptedToggles.length,
          totalHttpMs: summarize(acceptedToggles.map(r => r.totalHttpMs)),
          workerTotalMs: summarize(acceptedToggles.map(r => r.workerTotalMs)),
        },
      },
      liveTimingsSummary,
    };

    if (opts.requireWasm) {
      for (const [memberId, initial] of Object.entries(initialMemberWasm)) {
        if (!Array.isArray(initial.scopeProblems) || initial.scopeProblems.length) failures.push(`${memberId}: WASM out-of-scope: ${JSON.stringify(initial.scopeProblems)}`);
        if (!initial.coldSolverHit) failures.push(`${memberId}: the initial ${initial.coldLoad} load did not use the WASM solver (${initial.computed} computed replies).`);
      }
      if (totalColdSolverHits === 0) failures.push('WASM coldSolverHit count was 0 across all requests.');
    }
    // Advisory (Preview, sandbox) kills are the Phase 1 gate. Resident kills are
    // reported, and gated only on request: resident demotion pauses remain until
    // the Phase 3 per-chunk planning index.
    if (opts.maxCancelledKills !== null && advisoryCancelledGraceKills > opts.maxCancelledKills) {
      failures.push(`Rapid chunk clicks triggered ${advisoryCancelledGraceKills} advisory cancelled-grace worker kills (max allowed: ${opts.maxCancelledKills}; resident kills: ${residentCancelledGraceKills}).`);
    }
    if (opts.maxResidentKills !== null && residentCancelledGraceKills > opts.maxResidentKills) {
      failures.push(`Rapid chunk clicks triggered ${residentCancelledGraceKills} resident cancelled-grace worker kills (max allowed: ${opts.maxResidentKills}).`);
    }
    report.assertions = { passed: failures.length === 0, failures };
    return report;
  } finally {
    agent?.destroy();
    if (primer) await primer.close().catch(() => {});
    if (server) await server.close().catch(() => {});
    if (scratchRoot) await rm(scratchRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {});
    for (const key of Object.keys(process.env)) if (RS3_ENV.test(key)) delete process.env[key];
    Object.assign(process.env, savedEnv);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const opts = parseArgs(process.argv.slice(2));
  const controller = new AbortController();
  let interrupted = null;
  const onSignal = sig => {
    const code = sig === 'SIGINT' ? 130 : 143;
    if (interrupted) process.exit(code);
    interrupted = sig;
    controller.abort(Object.assign(new Error(`Interrupted by ${sig}`), { name: 'AbortError' }));
  };
  const onSigint = () => onSignal('SIGINT');
  const onSigterm = () => onSignal('SIGTERM');
  process.on('SIGINT', onSigint);
  process.on('SIGTERM', onSigterm);
  try {
    const report = await runRealShapeBench({ ...opts, signal: controller.signal });
    if (interrupted) {
      process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
    } else {
      console.log(JSON.stringify(report, null, 2));
      if (!report.assertions.passed) {
        console.error('BENCHMARK ASSERTIONS FAILED:\n' + report.assertions.failures.join('\n'));
        process.exitCode = 1;
      }
    }
  } catch (error) {
    if (interrupted) {
      process.exitCode = interrupted === 'SIGINT' ? 130 : 143;
    } else {
      throw error;
    }
  } finally {
    process.off('SIGINT', onSigint);
    process.off('SIGTERM', onSigterm);
  }
}
