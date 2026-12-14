// A/B of the default calculation against RS3_INCREMENTAL_UNLOCKS=1 (#296) on
// identical synthetic progressed Members unlocks. Each variant runs in a fresh
// child process with the production calculator (app/tasks/worker.mjs) as a
// worker thread: no server, store, browser, save or network input.
//
//   node scripts/perf/incremental-unlock-ab.mjs --out DIR [--rolls 8] [--order AB|ABBA] [--solver pack|off] [--think-ms 250]
//
// Run sequentially under the shared heavy-work lock. Output holds only
// synthetic chunk ids, timings, hashes and path diagnostics.
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { constants, setPriority } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

const HERE = path.dirname(fileURLToPath(import.meta.url)), ROOT = path.resolve(HERE, '../..');
const PROBE = path.join(HERE, 'incremental-unlock-ab-probe.mjs');
// The December 1 Members roll order (docs/perf/unprepared-unlock-2026-11.md),
// applied cumulatively to player1 of the 100-chunk BFS fixture.
export const MEMBERS_ROLLS = ['13877', '11059', '13613', '13614', '13622', '12344', '13356', '13612', '11057', '14132',
  '11830', '13870', '12857', '12858', '13869', '12088', '12345', '12859', '13112', '13878'];
const VARIANTS = { default: {}, incremental: { RS3_INCREMENTAL_UNLOCKS: '1' } };

export const quantiles = values => {
  const sorted = values.filter(Number.isFinite).toSorted((a, b) => a - b);
  if (!sorted.length) return null;
  const rank = p => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(p * sorted.length) - 1))];
  return { n: sorted.length, median: sorted.length % 2 ? sorted[(sorted.length - 1) / 2] : (sorted[sorted.length / 2 - 1] + sorted[sorted.length / 2]) / 2,
    p95: rank(0.95), max: sorted.at(-1) };
};
export const normalizedHash = value => createHash('sha256').update(JSON.stringify(value,
  (key, child) => ['elapsedMs', 'timingMs', 'evaluationMs', 'cache', 'revision', 'stateRevision'].includes(key) ? undefined : child)).digest('hex');

const isMain = !!process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
const args = isMain ? parseArgs({ options: { out: { type: 'string' }, rolls: { type: 'string', default: '8' }, order: { type: 'string', default: 'AB' },
  solver: { type: 'string', default: 'pack' }, 'think-ms': { type: 'string', default: '250' }, child: { type: 'string' }, report: { type: 'string' } } }).values : {};

async function child() {
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
  const rolls = Number(args.rolls), thinkMs = Number(args['think-ms']);
  const [{ selectedDataset }, { loadDatasetInputs }, { prepareServerDefinitions, preparedDefinitionStages }, { sharedJSONBytes }, { buildWorld }, { createGroupState }, { Worker }] = await Promise.all([
    import('../../app/dataset-runtime.mjs'), import('../../app/dataset-bootstrap.mjs'), import('../../app/dataset-pipeline.mjs'),
    import('../../app/tasks/shared-bytes.mjs'), import('../../app/data/world.mjs'), import('../../app/core/state.mjs'), import('node:worker_threads')]);
  const loaded = await loadDatasetInputs(selectedDataset, { loadTaskMap: false });
  const definitions = prepareServerDefinitions(JSON.parse(loaded.definitionBytes.toString('utf8')), selectedDataset, { reviewedOverlays: true });
  if (Object.keys(definitions.chunks).length < 2500) throw new Error('This A/B requires the full game dataset, not the F2P slice.');
  const datasetOptions = { reviewedOverlays: true }, world = buildWorld(definitions, { dataset: selectedDataset, ...datasetOptions });
  const breadthFirst = (start, size) => {
    const queue = [start], found = new Set();
    while (queue.length && found.size < size) {
      const chunk = queue.shift();
      if (found.has(chunk) || !world.surface.has(chunk)) continue;
      found.add(chunk); queue.push(...[...world.neighbors.get(chunk) ?? []].sort((a, b) => Number(a) - Number(b)));
    }
    if (found.size !== size) throw new Error('BFS fixture is short.');
    return [...found];
  };
  const state = createGroupState([{ id: 'player1', name: 'Player 1' }, { id: 'player2', name: 'Player 2' }]);
  state.rules = { 'content.f2p': false };
  state.members[0].unlocked = breadthFirst('12850', 100);
  state.members[1].unlocked = breadthFirst('12854', 100);
  const fixtureSha256 = normalizedHash(state);
  const sequence = MEMBERS_ROLLS.slice(0, rolls);
  if (sequence.some(chunk => state.members[0].unlocked.includes(chunk) || !world.surface.has(chunk))) throw new Error('Roll sequence overlaps the fixture.');

  const warmStore = args.solver === 'pack' ? await mkdtemp(path.join(args.out, 'warm-store-')) : undefined;
  const worker = new Worker(pathToFileURL(path.join(ROOT, 'app/tasks/worker.mjs')), { workerData: {
    definitionBytes: sharedJSONBytes(definitions), datasetSelection: selectedDataset.workerSelection(), datasetDigest: selectedDataset.digest, datasetOptions,
    preparedDatasetStages: preparedDefinitionStages(definitions), world: { chunks: world.chunks, areas: world.areas, surface: world.surface }, extraRules: [],
    ...(warmStore ? { warmStoreDirectory: warmStore } : {}) } });
  let sequenceId = 0, onReady;
  const pending = new Map(), ready = new Promise((resolve, reject) => { onReady = { resolve, reject }; });
  worker.on('error', error => { onReady.reject(error); for (const entry of pending.values()) entry.reject(error); });
  worker.on('message', message => {
    if (message.type === 'ready') { onReady.resolve(message); return; }
    if (message.type === 'progress' || message.type === 'bookkeeping' || message.id === undefined) return;
    const entry = pending.get(message.id); if (!entry) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(`Worker ${message.error.name}: ${message.error.message}`)); else entry.resolve({ message, roundTripMs: performance.now() - entry.started });
  });
  const send = request => new Promise((resolve, reject) => { const id = ++sequenceId; pending.set(id, { resolve, reject, started: performance.now() }); worker.postMessage({ id, ...request }); });
  const startup = performance.now();
  await ready;
  const readyMs = performance.now() - startup;
  let pack = null;
  if (warmStore) { const { message } = await send({ type: 'cold-solver-pack' }); pack = { published: message.result?.published ?? null, reason: message.result?.reason ?? null }; }
  const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
  const evaluate = async memberId => {
    const started = performance.now(), bytes = Buffer.from(JSON.stringify(state)), stateJSON = new SharedArrayBuffer(bytes.length);
    Buffer.from(stateJSON).set(bytes);
    const input = `synthetic-ab:${state.revision}`;
    const { message, roundTripMs } = await send({ type: 'evaluate', memberId, input, resultView: 'play-v1', resultTransport: 'json-shared-v1',
      stateTransport: 'json-shared-v1', stateJSON, stateJSONBytes: stateJSON.byteLength, stateRevision: state.revision, stateMemberIds: state.members.map(m => m.id),
      snapshotKey: JSON.stringify([state.revision, input]), duoSidebarProjection: true });
    const play = JSON.parse(Buffer.from(message.playJSON).toString('utf8'));
    const parsedMs = performance.now() - started;
    return { memberId, taskReadyMs: parsedMs, roundTripMs, evaluationMs: message.evaluationMs, stages: message.timingMs,
      tasks: Array.isArray(play.tasks) ? play.tasks.length : null, playSha256: normalizedHash(play), diagnostics: message.__abDiagnostics ?? [] };
  };
  const warmup = [];
  for (const member of state.members) warmup.push(await evaluate(member.id));
  const steps = [];
  for (const [index, chunk] of sequence.entries()) {
    await pause(thinkMs);
    state.members[0].unlocked.push(chunk); state.revision++;
    const owner = await evaluate('player1');
    await pause(thinkMs);
    const partner = await evaluate('player2');
    steps.push({ index, chunk, owner, partner });
    console.error(`${args.child} roll ${index + 1}/${sequence.length} ${chunk}: owner ${owner.taskReadyMs.toFixed(0)} ms (${owner.diagnostics.map(d => d.path ?? '?').join(',')}), partner ${partner.taskReadyMs.toFixed(0)} ms`);
  }
  await worker.terminate();
  if (warmStore) await rm(warmStore, { recursive: true, force: true });
  await writeFile(args.report, JSON.stringify({ variant: args.child, env: { RS3_INCREMENTAL_UNLOCKS: process.env.RS3_INCREMENTAL_UNLOCKS ?? null, RS3_WASM_SOLVER: process.env.RS3_WASM_SOLVER ?? null },
    solver: args.solver, pack, node: process.version, datasetId: selectedDataset.datasetId, datasetDigest: selectedDataset.digest, fixtureSha256, readyMs, thinkMs, warmup, steps }, null, 2));
}

export function compareRuns(reports) {
  const reference = reports.find(report => report.variant === 'default');
  if (!reference?.steps.length || !reports.some(report => report.variant === 'incremental'))
    throw new Error('A/B requires default and incremental runs with at least one roll.');
  const mismatches = [];
  let compared = 0;
  for (const [run, report] of reports.entries()) {
    if (report === reference) continue;
    for (const key of ['fixtureSha256', 'datasetDigest', 'solver', 'node', 'thinkMs'])
      if (reference[key] == null || report[key] !== reference[key]) throw new Error(`A/B input mismatch: ${key} in run ${run}`);
    if (report.steps.length !== reference.steps.length) throw new Error('A/B roll count differs.');
    for (const [index, step] of report.steps.entries()) {
      const expected = reference.steps[index];
      if (!step.chunk || step.chunk !== expected.chunk) throw new Error(`A/B roll order differs at ${index}.`);
      for (const lane of ['owner', 'partner']) {
        if (!expected[lane]?.playSha256 || !step[lane]?.playSha256) throw new Error(`Missing ${lane} result at ${index}.`);
        compared++;
        if (step[lane].playSha256 !== expected[lane].playSha256) mismatches.push({ run, variant: report.variant, index, chunk: step.chunk, lane });
      }
    }
  }
  return { compared, mismatches, fixtureSha256: [reference.fixtureSha256], datasetDigest: [reference.datasetDigest] };
}

function summarize(reports) {
  const metric = (rows, pick) => quantiles(rows.map(pick));
  const byVariant = {};
  for (const report of reports) (byVariant[report.variant] ??= []).push(report);
  const summary = {};
  for (const [variant, runs] of Object.entries(byVariant)) {
    const owner = runs.flatMap(run => run.steps.map(step => step.owner)), partner = runs.flatMap(run => run.steps.map(step => step.partner));
    const lane = rows => ({ taskReadyMs: metric(rows, r => r.taskReadyMs), roundTripMs: metric(rows, r => r.roundTripMs), workerTotalMs: metric(rows, r => r.evaluationMs),
      engineMs: metric(rows, r => r.stages?.engineMs), nonEngineWorkerMs: metric(rows, r => r.evaluationMs - (r.stages?.engineMs ?? 0)),
      dispatchResidualMs: metric(rows, r => r.taskReadyMs - r.evaluationMs),
      paths: Object.fromEntries(Object.entries(rows.flatMap(r => r.diagnostics).reduce((counts, d) => {
        const key = `${d.cacheHit ? 'cache-hit' : d.path ?? 'unknown'}:${d.reason ?? '-'}${d.coldSolver ? ':solver' : ''}`; counts[key] = (counts[key] ?? 0) + 1; return counts;
      }, {})).toSorted()),
      reusedChecks: rows.flatMap(r => r.diagnostics).reduce((sum, d) => sum + (d.reusedChecks ?? 0), 0),
      calculatedChecks: rows.flatMap(r => r.diagnostics).reduce((sum, d) => sum + (d.calculatedChecks ?? 0), 0) });
    summary[variant] = { runs: runs.length, readyMs: runs.map(run => run.readyMs), warmupTaskReadyMs: runs.map(run => run.warmup.map(w => w.taskReadyMs)), owner: lane(owner), partner: lane(partner) };
  }
  return { summary, equivalence: compareRuns(reports) };
}

async function parent() {
  if (!args.out) throw new Error('--out DIR is required.');
  if (!Number.isInteger(Number(args.rolls)) || Number(args.rolls) < 1 || Number(args.rolls) > MEMBERS_ROLLS.length)
    throw new Error(`--rolls must be between 1 and ${MEMBERS_ROLLS.length}.`);
  if (!Number.isSafeInteger(Number(args['think-ms'])) || Number(args['think-ms']) < 0) throw new Error('--think-ms must be a nonnegative integer.');
  if (!['AB', 'ABBA'].includes(args.order)) throw new Error('--order must be AB or ABBA.');
  if (!['pack', 'off'].includes(args.solver)) throw new Error('--solver must be pack or off.');
  setPriority(constants.priority.PRIORITY_BELOW_NORMAL);
  const out = path.resolve(args.out); await mkdir(out, { recursive: true });
  const order = args.order === 'AB' ? ['default', 'incremental'] : ['default', 'incremental', 'incremental', 'default'];
  const reports = [];
  for (const [index, variant] of order.entries()) {
    const report = path.join(out, `${index}-${variant}.json`), env = { ...process.env };
    delete env.RS3_INCREMENTAL_UNLOCKS;
    Object.assign(env, VARIANTS[variant], args.solver === 'off' ? { RS3_WASM_SOLVER: '0' } : {});
    if (args.solver !== 'off') delete env.RS3_WASM_SOLVER;
    const code = await new Promise((resolve, reject) => {
      const proc = spawn(process.execPath, ['--import', pathToFileURL(PROBE).href, fileURLToPath(import.meta.url), '--child', variant, '--report', report, '--out', out,
        '--rolls', args.rolls, '--solver', args.solver, '--think-ms', args['think-ms']], { cwd: ROOT, env, stdio: ['ignore', 'inherit', 'inherit'], windowsHide: true });
      proc.on('error', reject); proc.on('exit', resolve);
    });
    if (code !== 0) throw new Error(`${variant} child exited ${code}`);
    reports.push(JSON.parse(await readFile(report, 'utf8')));
  }
  const result = { generatedAt: new Date().toISOString(), order, rolls: Number(args.rolls), solver: args.solver, ...summarize(reports) };
  await writeFile(path.join(out, 'summary.json'), JSON.stringify(result, null, 2));
  console.log(JSON.stringify(result, null, 2));
  if (result.equivalence.mismatches.length) throw new Error('A/B play replies differ. See summary.json.');
}

if (isMain) await (args.child ? child() : parent());
