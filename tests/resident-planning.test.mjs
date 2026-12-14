// @test solo dataset=open-f2p
import test from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { once, EventEmitter } from 'node:events';
import { createTaskScheduler } from '../app/tasks/scheduler.mjs';
import { createCalculatorPool } from '../app/tasks/calculator-pool.mjs';
import { ProcessWorker } from '../app/tasks/process-worker.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { genericWorkerData } from './helpers/worker-dataset.mjs';
import { buildChunkPlanningIndex, buildChunkPlanningIndexIncremental } from '../app/tasks/chunk-planning-index.mjs';

const A = 'p_' + 'a'.repeat(32), B = 'p_' + 'b'.repeat(32);
const definitions = {
  challenges: { Extra: { Alpha: { Chunks: ['12850'] }, Beta: { Objects: ['Anvil'] }, Cave: { Chunks: ['12851-1'] } } },
  drops: {}, equipment: {}, codeItems: {},
  chunks: { '12850': { Object: { Anvil: true } }, '12851': { Sections: { '1': { Object: { Anvil: true } } } } },
  clues: { easy: { '12851-1': true } }, walkableChunks: ['12850', '12851'], walkableChunksF2P: ['12850', '12851'],
};
const world = buildWorld(definitions);
const workerData = genericWorkerData({ definitions, world: { chunks: world.chunks, surface: world.surface },
  skillGuideCatalogue: { skills: [], tasks: [] } });
const state = () => createGroupState(['one', 'two'].map(id => ({ id, name: 'Explorer', unlocked: ['12850'] })));
const probeURL = new URL('./fixtures/resident-planning-probe.mjs', import.meta.url);

async function fixture(t, { pool, processWorker = false, pause = false, stuck = false, cacheBytes, deadlineClock, fixedEngineTiming = false, holdBookkeeping = false } = {}) {
  const workers = [], messages = [], sent = [];
  const create = data => {
    const worker = processWorker ? new ProcessWorker(data, { probeImport: probeURL.href })
      : new Worker(new URL('../app/tasks/worker.mjs', import.meta.url), {
        workerData: data, execArgv: ['--import', probeURL.href],
        env: { ...process.env, ...(cacheBytes === undefined ? {} : { RS3_CALCULATOR_CACHE_BYTES: String(cacheBytes) }) },
      });
    const post = worker.postMessage.bind(worker);
    worker.postMessage = message => { sent.push({ worker, message }); post(message); };
    worker.on('message', message => messages.push({ worker, message }));
    workers.push(worker); return worker;
  };
  const scheduler = await createTaskScheduler({ workerFactory: create, predictionWorkerFactory: create,
    workerData: { ...workerData, pauseResidentPlanning: pause, stuckResidentPlanning: stuck, fixedEngineTiming, holdBookkeeping }, ...(pool ? { maxCalculators: pool } : {}),
    ...(deadlineClock ? { deadlineClock } : {}),
    fairness: { maxOutstandingJobsPerPicker: 4 }, deadlineMs: 30000 });
  t.after(() => scheduler.close());
  const scope = scheduler.forPicker(A);
  let sequence = 0;
  const evaluate = ({ scope: target = scope, value = state(), member = 'one', input = 'baseline', type = 'evaluate',
    chunk = '12851', lane = 'foreground', signal, serialized = false } = {}) => {
    let captured, inputState = value;
    if (serialized) {
      const bytes = Buffer.from(JSON.stringify(value)), stateJSON = new SharedArrayBuffer(bytes.length);
      Buffer.from(stateJSON).set(bytes);
      captured = { inputKey: input, stateJSON };
      inputState = { revision: value.revision, members: value.members.map(({ id }) => ({ id })) };
    }
    return target.evaluate(inputState, member, type, type === 'chunk-planning' ? chunk : undefined,
      'request-' + ++sequence, input, signal, [], 'play-v1', captured, lane);
  };
  return { scheduler, scope, workers, messages, sent, evaluate,
    planning: options => evaluate({ ...options, type: 'chunk-planning', lane: 'side' }) };
}
const finalMessages = f => f.messages.filter(({ message }) => message.id !== undefined && message.type !== 'progress');
function balanced(probe) {
  assert.ok(probe);
  const snapshots = probe.snapshots.map(({ owner, charge }) => ({ owner, cost: charge })).sort((a, b) => a.cost - b.cost);
  assert.deepEqual(probe.ledger.filter(row => row.owner !== 'eligibility').sort((a, b) => a.cost - b.cost), snapshots);
  for (const row of probe.snapshots) assert.ok(row.charge >= row.measured, 'charge covers the complete native graph');
  const own = probe.ledger.filter(row => row.owner === 'picker:' + A).reduce((sum, row) => sum + row.cost, 0);
  assert.ok(own <= 192 * 1024 * 1024);
  assert.ok(probe.ledger.reduce((sum, row) => sum + row.cost, 0) <= 384 * 1024 * 1024);
}

for (const options of [{}, { pool: 2 }, { pool: 1 }, { processWorker: true, pool: 2 }]) {
  test(`resident baseline uses foreground without another full evaluation ${JSON.stringify(options)}`, async t => {
    const f = await fixture(t, options);
    await f.evaluate({ serialized: true });
    const baseline = finalMessages(f).at(-1);
    assert.equal(baseline.message.probe.evaluateFull, 1);
    const planned = await f.planning({ serialized: true });
    assert.equal(planned.result.format, 'chunk-planning-v1');
    assert.equal(f.workers.length, 1, 'prediction calculator never starts');
    assert.equal(f.scheduler.getHealth().prediction.status, 'idle');
    const after = finalMessages(f).at(-1);
    assert.equal(after.worker, baseline.worker);
    assert.equal(after.message.probe.evaluateFull, 1);
    assert.equal(f.sent.at(-1).message.residentOnly, true);
    // A per-chunk lookup retains no location index, so the owner's charge is unchanged.
    assert.ok(after.message.probe.snapshots.every(row => !row.planning && row.planningCharge === 0));
    assert.equal(after.message.probe.ledger.filter(row => row.owner === 'picker:' + A).reduce((sum, row) => sum + row.cost, 0),
      baseline.message.probe.ledger.filter(row => row.owner === 'picker:' + A).reduce((sum, row) => sum + row.cost, 0));
    balanced(after.message.probe);
    // Use the same cold prediction path as before the change for the oracle.
    const oracle = await fixture(t, options);
    const expected = await oracle.planning({ serialized: true });
    assert.deepEqual(planned.result, expected.result);
    assert.equal(finalMessages(oracle).at(-1).message.probe.evaluateFull, 1);
    balanced(finalMessages(oracle).at(-1).message.probe);
    await f.planning({ chunk: '12851-1', serialized: true });
    assert.equal(finalMessages(f).at(-1).message.probe.evaluateFull, 1);
    balanced(finalMessages(f).at(-1).message.probe);
    await f.evaluate({ member: 'two', serialized: true });
    for (const chunk of ['12850', '12851', '12851-1']) {
      const secondMember = await f.planning({ member: 'two', chunk, serialized: true });
      assert.deepEqual(secondMember.result, (await oracle.planning({ member: 'two', chunk, serialized: true })).result);
      balanced(finalMessages(f).at(-1).message.probe);
    }
  });
}

test('cold, changed revision/member/input/rules/picker and evicted snapshots fall back to prediction', async t => {
  const f = await fixture(t);
  const cases = [
    {},
    { value: { ...state(), revision: 1 } },
    { member: 'two' },
    { input: 'other-input' },
    { value: { ...state(), rules: { 'chunks.members': true } } },
    { value: { ...state(), taskRules: { 'Show Best in Slot Tasks': false } } },
    { value: { ...state(), members: state().members.map(member => ({ ...member, taskRules: { 'Show Best in Slot Tasks': false } })) } },
    { scope: f.scheduler.forPicker(B) },
  ];
  // First probe is genuinely cold. Later probes all have a baseline for A/one.
  for (let i = 0; i < cases.length; i++) {
    await f.evaluate({ value: { ...state(), revision: 2 * i } });
    const foregroundCalls = finalMessages(f).filter(({ worker }) => worker === f.workers[0]).at(-1).message.probe.evaluateFull;
    const candidate = { ...cases[i], value: { ...(cases[i].value ?? state()), revision: 2 * i + (i === 1 ? 1 : 0) } };
    if (i === 0) candidate.input = 'cold-input';
    const start = f.sent.length;
    const result = await f.planning(candidate);
    assert.equal(result.result.format, 'chunk-planning-v1');
    const jobs = f.sent.slice(start).filter(({ message }) => !['cancel', 'supersede'].includes(message.type));
    assert.equal(jobs.at(-1).message.residentOnly, undefined);
    assert.notEqual(jobs.at(-1).worker, f.workers[0]);
    assert.equal(jobs.at(-1).message.type, 'chunk-planning');
    assert.equal(finalMessages(f).filter(({ worker }) => worker === f.workers[0]).at(-1).message.probe.evaluateFull, foregroundCalls);
    balanced(finalMessages(f).at(-1).message.probe);
  }
  const evicted = await fixture(t, { cacheBytes: 16 });
  await evicted.evaluate(); await evicted.planning();
  assert.equal(evicted.sent.filter(({ message }) => message.type === 'chunk-planning').at(-1).message.residentOnly, undefined);
  assert.equal(finalMessages(evicted).at(-1).message.probe.snapshots.length, 0);
  balanced(finalMessages(evicted).at(-1).message.probe);
});

test('a demoted (wire-only) snapshot is a resident miss; the resident read never decodes or promotes it', async t => {
  const f = await fixture(t);
  await f.evaluate();
  // One hot slot: evaluating the other member demotes member one to wire bytes.
  await f.evaluate({ member: 'two' });
  const before = finalMessages(f).filter(({ worker }) => worker === f.workers[0]).at(-1).message.probe;
  assert.equal(before.snapshots.length, 2);
  assert.equal(before.snapshots.filter(row => row.decoded).length, 1, 'member one is cold');
  const start = f.messages.length;
  const planned = await f.planning();
  assert.equal(planned.result.format, 'chunk-planning-v1');
  assert.ok(f.sent.some(({ worker, message }) => worker === f.workers[0] && message.residentOnly), 'a resident read was attempted');
  const miss = finalMessages({ messages: f.messages.slice(start) }).find(({ message }) => message.residentPlanningMiss);
  assert.ok(miss, 'the resident read missed');
  assert.equal(miss.worker, f.workers[0]);
  assert.equal(miss.message.probe.hydrations, before.hydrations, 'no cold snapshot was decoded');
  assert.deepEqual(miss.message.probe.snapshots.map(row => row.decoded), before.snapshots.map(row => row.decoded), 'nothing was promoted');
  assert.equal(miss.message.probe.locations, before.locations, 'no lookup ran');
  assert.equal(miss.message.probe.evaluateFull, before.evaluateFull);
  balanced(miss.message.probe);
  const oracle = await fixture(t);
  await oracle.evaluate();
  assert.deepEqual(planned.result, (await oracle.planning()).result, 'the ordinary lane answers exactly');
});

for (const pool of [undefined, 1]) test(`pending deferred bookkeeping skips resident dispatch without settling it or restarting, pool=${pool ?? 'none'}`, async t => {
  const clock = retirementClock(), f = await fixture(t, { pool, holdBookkeeping: true, deadlineClock: clock });
  // The repeat is a decoded, admitted hit; each reply leaves a held job queued
  // and announces bookkeeping-state: { pending: true } before the slot is idle.
  await f.evaluate(); await f.evaluate();
  const before = finalMessages(f).filter(({ worker }) => worker === f.workers[0]).at(-1).message.probe;
  assert.ok(before.bookkeepingPending >= 1, 'bookkeeping is pending');
  assert.ok(before.heldJobs >= 1, 'an ordinary request drained the earlier held job');
  assert.ok(before.snapshots.some(row => row.decoded && row.owner === 'picker:' + A), 'the baseline is hot');
  const sentBefore = f.sent.length;
  // Run planning and another picker's foreground evaluation concurrently while
  // bookkeeping is pending: the scheduler skips the resident attempt cleanly,
  // arms no 25 ms resident-cancelled-grace watchdog, and never restarts.
  const [planned] = await Promise.all([
    f.planning(),
    f.evaluate({ scope: f.scheduler.forPicker(B) }),
  ]);
  assert.equal(planned.result.format, 'chunk-planning-v1');
  assert.equal(f.sent.slice(sentBefore).filter(({ worker, message }) => worker === f.workers[0] && message.residentOnly).length, 0,
    'scheduler skipped resident dispatch while bookkeeping was pending');
  assert.equal([...clock.timers].filter(timer => timer.ms === 25).length, 0, 'no 25 ms resident-cancelled-grace timer was armed');
  assert.equal(f.scheduler.getDiagnostics().counts.retired, 0, 'foreground worker was not retired');
  assert.equal(f.scheduler.getDiagnostics().worker.restarts, 0, 'foreground worker was not restarted');
  // Defense in depth: a direct residentOnly message while bookkeeping is still
  // pending also returns a miss without draining the held queue.
  const afterEval = finalMessages(f).filter(({ worker }) => worker === f.workers[0]).at(-1).message.probe;
  assert.ok(afterEval.bookkeepingPending >= 1, 'bookkeeping is still pending after the foreground reply');
  assert.ok(afterEval.heldJobs > before.heldJobs, 'the ordinary lane drained the earlier held queue');
  const directId = 99999;
  const directMiss = new Promise(resolve => {
    const onMsg = message => { if (message.id === directId) { f.workers[0].off('message', onMsg); resolve(message); } };
    f.workers[0].on('message', onMsg);
  });
  f.workers[0].postMessage({ id: directId, pickerId: A, type: 'chunk-planning', residentOnly: true, state: state(), memberId: 'one', input: 'input', chunkId: '12851' });
  const miss = await directMiss;
  assert.equal(miss.residentPlanningMiss, true, 'worker-side guard also misses when bookkeeping is pending');
  assert.equal(miss.probe.heldJobs, afterEval.heldJobs, 'direct resident miss ran no queued job');
  assert.equal(miss.probe.locations, afterEval.locations, 'direct resident miss ran no lookup');
  const oracle = await fixture(t);
  await oracle.evaluate();
  assert.deepEqual(planned.result, (await oracle.planning()).result, 'the ordinary lane answers exactly');
});

test('planning retains no index, so a foreground snapshot sized to the owner share stays decoded', async t => {
  // Match the baseline exactly. A per-chunk lookup adds no retained bytes, so
  // the decoded graph keeps fitting the same heap allowance.
  const measure = await fixture(t, { fixedEngineTiming: true });
  await measure.evaluate();
  const charge = finalMessages(measure).at(-1).message.probe.snapshots[0].charge;
  const f = await fixture(t, { cacheBytes: 2 * charge, fixedEngineTiming: true });
  await f.evaluate();
  assert.equal(finalMessages(f).at(-1).message.probe.snapshots.length, 1);
  const planned = await f.planning();
  const reply = finalMessages(f).at(-1).message;
  assert.equal(planned.result.format, 'chunk-planning-v1');
  assert.equal(reply.probe.evaluateFull, 1);
  assert.equal(reply.probe.snapshots.length, 1);
  assert.equal(reply.probe.snapshots[0].decoded, true, 'planning does not grow the decoded graph');
  assert.equal(reply.probe.snapshots[0].charge, charge);
  balanced(reply.probe);
  assert.deepEqual(planned.result, (await measure.planning()).result);
});

for (const options of [{}, { pool: 1 }, { processWorker: true, pool: 1 }]) {
  test(`foreground arriving between locations preempts partial planning ${JSON.stringify(options)}`, async t => {
    const f = await fixture(t, { ...options, pause: true, deadlineClock: retirementClock() });
    await f.evaluate();
    const foreground = f.workers[0];
    const paused = new Promise(resolve => foreground.on('message', message => { if (message.planningPaused) resolve(message); }));
    const planning = f.planning();
    const progress = await paused;
    assert.equal(progress.type, 'progress');
    const next = f.evaluate({ member: 'two' });
    const cancellation = f.sent.find(({ message }) => message.type === 'cancel' && message.id === progress.id);
    assert.ok(cancellation, 'foreground arrival sends cancellation before waiting');
    const resident = f.sent.find(({ message }) => message.residentOnly).message;
    assert.equal(Atomics.load(new Int32Array(resident.cancellation), 0), 1);
    await next;
    assert.equal((await planning).result.format, 'chunk-planning-v1');
    const cancelled = finalMessages(f).find(({ message }) => message.residentPlanningMiss);
    assert.ok(cancelled);
    assert.equal(cancelled.message.probe.evaluateFull, 1);
    assert.ok(cancelled.message.probe.snapshots.every(row => !row.planning), 'partial index is discarded');
    balanced(cancelled.message.probe);
    const jobs = f.sent.filter(({ message }) => !['cancel', 'supersede'].includes(message.type));
    assert.ok(jobs.some(({ message }) => message.type === 'chunk-planning' && !message.residentOnly), 'original path handles the waiter');
    assert.equal(f.scheduler.getDiagnostics().worker.restarts, 0, 'cooperative cancellation retains foreground');
  });
}

for (const pool of [undefined, 1]) test(`an abandoned resident request arms retirement without prediction, pool=${pool ?? 'none'}`, async t => {
  const clock = retirementClock(), f = await fixture(t, { pool, pause: true, deadlineClock: clock });
  await f.evaluate();
  const foreground = f.workers[0], controller = new AbortController();
  const paused = new Promise(resolve => foreground.on('message', message => { if (message.planningPaused) resolve(); }));
  const cancelled = new Promise(resolve => foreground.on('message', message => { if (message.residentPlanningMiss) resolve(message); }));
  const planning = f.planning({ signal: controller.signal });
  const rejected = assert.rejects(planning, { name: 'AbortError' });
  await paused; controller.abort(); await rejected;
  assert.equal([...clock.timers].filter(timer => timer.ms === 25).length, 1);
  balanced((await cancelled).probe);
  assert.equal([...clock.timers].filter(timer => timer.ms === 25).length, 0);
  assert.equal(f.workers.length, 1);
  assert.equal(f.scheduler.getHealth().prediction.status, 'idle');
});

test('cancellation is checked between locations within one task and incremental output is identical', async () => {
  const result = { tasks: [{ id: 'synthetic', record: { Chunks: ['12850', '12851', '12851-1'] } }] };
  const expected = buildChunkPlanningIndex(definitions, result);
  const actual = await buildChunkPlanningIndexIncremental(definitions, result);
  assert.deepEqual(actual.byLocation, expected.byLocation);
  assert.deepEqual(actual.clueLocations, expected.clueLocations);
  let checks = 0;
  await assert.rejects(buildChunkPlanningIndexIncremental(definitions, result, undefined, () => ++checks < 4), /viewed chunk changed/);
  assert.equal(checks, 4);
});

test('rejected source candidates and their selectors observe cancellation', async () => {
  const data = { chunks: Object.fromEntries(Array.from({ length: 40 }, (_, i) => [String(i), { Object: { Anvil: true } }])) };
  // Prime declaration metadata so all subsequent checks belong to the scan.
  buildChunkPlanningIndex(data, { tasks: [] });
  let checks = 0;
  const result = { tasks: [{ id: 'rejected', record: { Objects: ['Anvil'],
    SourceLocations: [{ field: 'Objects', name: 'Anvil', locations: [] }] } }] };
  await assert.rejects(buildChunkPlanningIndexIncremental(data, result, undefined, () => ++checks < 12), /viewed chunk changed/);
  assert.equal(checks, 12);
});

function retirementClock() {
  const timers = new Set();
  return { timers,
    setTimeout(callback, ms) { const timer = { ms, fire() { timers.delete(timer); callback(); } }; timers.add(timer); return timer; },
    clearTimeout(timer) { timers.delete(timer); },
  };
}
// Planning no longer charges a retained index, so there is no charge stage.
for (const pool of [undefined, 1]) for (const stage of ['scan', 'projection']) {
  for (const stuck of [false, true]) test(`another picker preempts ${stage}, pool=${pool ?? 'none'}, stuck=${stuck}`, async t => {
    const clock = retirementClock(), f = await fixture(t, { pool, pause: stage, stuck, deadlineClock: clock });
    await f.evaluate();
    const old = f.workers[0];
    const paused = new Promise(resolve => old.on('message', message => { if (message.planningPaused) resolve(message); }));
    const cancelled = new Promise(resolve => old.on('message', message => { if (message.residentPlanningMiss) resolve(message); }));
    const planning = f.planning();
    assert.equal((await paused).stage, stage);
    const next = f.evaluate({ scope: f.scheduler.forPicker(B) });
    const grace = [...clock.timers].filter(timer => timer.ms === 25);
    assert.equal(grace.length, 1, 'every resident cancellation has a short retirement watchdog');
    if (stuck) {
      const exited = once(old, 'exit');
      grace[0].fire(); await exited;
    } else {
      const reply = await cancelled;
      balanced(reply.probe);
      assert.ok(reply.probe.snapshots.every(row => !row.planning), 'no planning index is retained');
    }
    await next;
    assert.equal((await planning).result.format, 'chunk-planning-v1');
    assert.equal([...clock.timers].filter(timer => timer.ms === 25).length, 0);
    assert.equal(f.scheduler.getDiagnostics().counts.retired, stuck ? 1 : 0);
    if (stuck) {
      assert.ok(f.sent.some(({ worker, message }) => worker !== old && message.pickerId === B && message.type === 'evaluate'),
        'the other picker dispatches after one 25 ms grace, without a resident reply or ordinary deadline');
    }
    for (const { message } of finalMessages(f)) balanced(message.probe);
  });
}

function fakeFactory(extraSupports = []) {
  const workers = [];
  const create = () => {
    const worker = new EventEmitter(); worker.messages = [];
    worker.postMessage = message => worker.messages.push(message);
    worker.terminate = async () => {};
    worker.finish = () => {
      const message = worker.messages.findLast(message => !['cancel', 'supersede'].includes(message.type));
      worker.emit('message', { id: message.id, pickerId: message.pickerId, result: { format: 'chunk-planning-v1' } });
    };
    workers.push(worker);
    queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [], supports: ['evaluate', 'chunk-planning', 'resident-chunk-planning', ...extraSupports] }));
    return worker;
  };
  return { create, workers };
}

test('a foreground cache hit also preempts resident planning', async t => {
  const foreground = fakeFactory(), prediction = fakeFactory();
  const scheduler = await createTaskScheduler({ workerFactory: foreground.create, predictionWorkerFactory: prediction.create });
  t.after(() => scheduler.close());
  const evaluate = (type, key) => scheduler.evaluate(state(), 'one', type, '12851', key, 'input');
  const baseline = evaluate('evaluate', 'saved'); foreground.workers[0].finish(); await baseline;
  const planning = evaluate('chunk-planning', 'planning');
  const resident = foreground.workers[0].messages.at(-1);
  assert.equal(resident.residentOnly, true);
  assert.equal((await evaluate('evaluate', 'saved')).hit, true);
  assert.equal(Atomics.load(new Int32Array(resident.cancellation), 0), 1);
  foreground.workers[0].finish();
  await new Promise(resolve => setImmediate(resolve));
  prediction.workers[0].finish();
  assert.equal((await planning).result.format, 'chunk-planning-v1');
  assert.equal(foreground.workers[0].messages.filter(message => message.type === 'evaluate').length, 1);
});

test('a resident miss preserves the first full calculation deadline', async t => {
  const foreground = fakeFactory(), prediction = fakeFactory(), timers = [];
  const deadlineClock = { setTimeout(_callback, ms) { const timer = { ms }; timers.push(timer); return timer; }, clearTimeout() {} };
  const scheduler = await createTaskScheduler({ workerFactory: foreground.create, predictionWorkerFactory: prediction.create,
    deadlineMs: 50, firstCalculationDeadlineMs: 1000, deadlineClock, idleClock: { now: () => 0, setTimeout, clearTimeout } });
  t.after(() => scheduler.close());
  const planning = scheduler.evaluate(state(), 'one', 'chunk-planning', '12851', 'planning', 'input');
  const worker = foreground.workers[0], resident = worker.messages.at(-1);
  assert.equal(timers.at(-1).ms, 50);
  worker.emit('message', { id: resident.id, residentPlanningMiss: true });
  await new Promise(resolve => setImmediate(resolve));
  prediction.workers[0].finish(); await planning;
  const tasks = scheduler.evaluate(state(), 'one', 'evaluate', undefined, 'first', 'input');
  assert.equal(timers.at(-1).ms, 1000);
  worker.finish(); await tasks;
});

test('active and queued foreground jobs skip the resident attempt unchanged', async t => {
  for (const maxCalculators of [undefined, 1, 2]) {
    const f = fakeFactory(), prediction = fakeFactory();
    const scheduler = await createTaskScheduler({ workerFactory: f.create, predictionWorkerFactory: prediction.create, maxCalculators });
    t.after(() => scheduler.close());
    const evaluate = (type, key) => scheduler.evaluate(state(), 'one', type, '12851', key, 'input');
    const active = evaluate('evaluate', 'active');
    const queued = evaluate('evaluate', 'queued');
    const planning = evaluate('chunk-planning', 'planning');
    assert.ok(f.workers.every(worker => worker.messages.every(message => !message.residentOnly)));
    f.workers[0].finish(); await active;
    f.workers[0].finish(); await queued;
    if (maxCalculators) {
      // With one physical slot, prediction follows the queued foreground work.
      await new Promise(resolve => setImmediate(resolve));
      const worker = f.workers.find(worker => worker.messages.some(message => message.type === 'chunk-planning'));
      assert.ok(worker); worker.finish();
    } else {
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(prediction.workers.length, 1); prediction.workers[0].finish();
    }
    assert.equal((await planning).result.format, 'chunk-planning-v1');
  }
});

test('pooled resident attempts never allocate or wait, including a queued foreground endpoint', async t => {
  const f = fakeFactory(), pool = createCalculatorPool({ limit: 1, workerFactory: f.create, workerData: () => ({}) });
  t.after(() => pool.close());
  const foreground = pool.createEndpoint(true), other = pool.createEndpoint(true);
  await Promise.all([once(foreground, 'message'), once(other, 'message')]);
  assert.equal(foreground.tryIdle(A, () => assert.fail('no previous calculator')), false);
  const submit = (endpoint, id) => endpoint.schedule(() => ({ pickerId: A, interactive: true }), () => endpoint.postMessage({ id, pickerId: A, type: 'evaluate' }));
  submit(foreground, 1);
  submit(other, 2);
  foreground.once('message', () => assert.equal(foreground.tryIdle(A, () => assert.fail('queued foreground')), false));
  f.workers[0].finish();
  assert.equal(foreground.tryIdle(A, () => assert.fail('busy physical calculator')), false);
  f.workers[0].finish();
  assert.equal(foreground.tryIdle(A, () => foreground.postMessage({ id: 3, pickerId: A, type: 'chunk-planning' })), true);
  f.workers[0].finish();
  assert.equal(f.workers.length, 1);
});

test('optional work refused admission does not block a resident read', async t => {
  // Residency disabled: prewarm admission is refused, so the optional waiter
  // can never use the idle slot and stays queued.
  const sessions = { enabled: false, memoryBytes: 1024 ** 4, estimatedBytes: 1, remaining: () => 0, remainingAny: () => 0,
    lastActive: () => -Infinity, diagnostics: () => ({}) };
  const f = fakeFactory(), pool = createCalculatorPool({ limit: 1, sessions, workerFactory: f.create, workerData: () => ({}) });
  t.after(() => pool.close());
  const foreground = pool.createEndpoint(true), optional = pool.createEndpoint(true);
  await Promise.all([once(foreground, 'message'), once(optional, 'message')]);
  foreground.schedule(() => ({ pickerId: A, interactive: true }), () => foreground.postMessage({ id: 1, pickerId: A, type: 'evaluate' }));
  f.workers[0].finish();
  optional.schedule(() => ({ pickerId: B, interactive: false }), () => assert.fail('refused optional work never starts'));
  assert.equal(pool.diagnostics().waiting, 1);
  assert.equal(foreground.tryIdle(A, () => foreground.postMessage({ id: 2, pickerId: A, type: 'chunk-planning' })), true);
  f.workers[0].finish();
  assert.equal(pool.diagnostics().waiting, 1, 'the refused optional waiter is still queued');
  assert.equal(f.workers.length, 1);
});

test('bookkeeping-state blocks resident tryIdle for chunk-planning while allowing proof export, and re-enables once idle', async t => {
  const f = fakeFactory(), pool = createCalculatorPool({ limit: 1, workerFactory: f.create, workerData: () => ({}) });
  t.after(() => pool.close());
  const foreground = pool.createEndpoint(true);
  await once(foreground, 'message');
  foreground.schedule(() => ({ pickerId: A, interactive: true }), () => foreground.postMessage({ id: 1, pickerId: A, type: 'evaluate' }));
  f.workers[0].emit('message', { type: 'bookkeeping-state', pending: true });
  f.workers[0].finish();
  assert.equal(foreground.tryIdle(A, () => assert.fail('must skip chunk-planning while bookkeeping is pending/draining')), false);
  // Proof export drains bookkeeping safely and must not be blocked by pending bookkeeping.
  assert.equal(foreground.tryIdle(A, () => foreground.postMessage({ id: 2, pickerId: A, type: 'eligibility-proof-export' }), { skipBookkeepingPending: false }), true);
  f.workers[0].finish();
  f.workers[0].emit('message', { type: 'bookkeeping-state', pending: false });
  assert.equal(foreground.tryIdle(A, () => foreground.postMessage({ id: 3, pickerId: A, type: 'chunk-planning' })), true);
  f.workers[0].finish();
  assert.equal(f.workers.length, 1);

  // Verify the scheduler-level dispatch path (both non-pooled and pooled) allows
  // eligibility-proof-export while bookkeeping is pending, while skipping chunk-planning.
  for (const maxCalculators of [undefined, 2]) {
    const fg = fakeFactory(['predict', 'eligibility-proof-export']), pred = fakeFactory(['predict', 'eligibility-proof-export']);
    const scheduler = await createTaskScheduler({ workerFactory: fg.create, predictionWorkerFactory: pred.create, maxCalculators });
    t.after(() => scheduler.close());
    const init = scheduler.evaluate(state(), 'one', 'evaluate', undefined, 'init', 'input');
    fg.workers[0].emit('message', { type: 'bookkeeping-state', pending: true });
    fg.workers[0].finish();
    await init;
    // Preview triggers an eligibilitySeedRequest -> scheduler calls exportEligibilityProof on foreground.
    const fgBefore = fg.workers[0].messages.length;
    const predict = scheduler.evaluate(state(), 'one', 'predict', '12851', 'pred', 'input');
    await new Promise(resolve => setImmediate(resolve));
    const predWorker = maxCalculators ? fg.workers.find(w => w.messages.some(m => m.type === 'predict')) : pred.workers[0];
    assert.ok(predWorker, `prediction worker started (pool=${maxCalculators ?? 'none'})`);
    const predMsg = predWorker.messages.findLast(m => m.type === 'predict');
    predWorker.emit('message', { id: predMsg.id, type: 'progress', eligibilitySeedRequest: { namespace: 'ns', key: 'k', maxBytes: 1024, offset: 0 } });
    await new Promise(resolve => setImmediate(resolve));
    const exportMsg = fg.workers[0].messages.slice(fgBefore).find(m => m.type === 'eligibility-proof-export');
    assert.ok(exportMsg, `eligibility-proof-export dispatched while bookkeeping pending (pool=${maxCalculators ?? 'none'})`);
    fg.workers[0].finish();
    await new Promise(resolve => setImmediate(resolve));
    predWorker.finish();
    await predict;
  }
});

for (const limit of [2, 3]) test(`starting advisory calculator does not block foreground resident planning (limit=${limit})`, async t => {
  const workers = [];
  let holdAdvisoryReady = false;
  const create = () => {
    const worker = new EventEmitter();
    worker.messages = [];
    worker.postMessage = message => worker.messages.push(message);
    worker.finish = () => {
      const last = worker.messages.findLast(message => message.id !== undefined && !['cancel', 'supersede'].includes(message.type));
      worker.emit('message', { id: last.id, result: last.type === 'chunk-planning'
        ? { format: 'chunk-planning-v1', chunkId: last.chunkId, rows: [], clueLocations: [], access: {} }
        : last.type === 'predict' ? { delta: { tasksAdded: [], tasksRemoved: [] } } : { tasks: [], metrics: {} } });
    };
    worker.releaseReady = () => worker.emit('message', { type: 'ready', catalogue: [], supports: ['evaluate', 'predict', 'chunk-planning', 'resident-chunk-planning'] });
    worker.terminate = async () => { worker.emit('exit', 0); };
    workers.push(worker);
    if (!holdAdvisoryReady || workers.length === 1) queueMicrotask(() => worker.releaseReady());
    return worker;
  };
  const scheduler = await createTaskScheduler({ workerFactory: create, maxCalculators: limit, eligibilityProofSeeding: false });
  t.after(() => scheduler.close());
  const baseline = scheduler.evaluate(state(), 'one', 'evaluate', undefined, 'init', 'input');
  workers[0].finish();
  await baseline;

  // Hold the cold advisory worker's startup while an interactive prediction waits on it.
  holdAdvisoryReady = true;
  const predict = scheduler.evaluate(state(), 'one', 'predict', '12851', 'pred-1', 'input');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workers.length, 2, 'cold advisory worker started');
  assert.equal(workers[1].messages.length, 0, 'advisory startup is still held');

  // Foreground chunk-planning must run immediately on the idle foreground worker.
  const planning = scheduler.evaluate(state(), 'one', 'chunk-planning', '12851', 'plan-1', 'input', undefined, [], 'full', undefined, 'side');
  await new Promise(resolve => setImmediate(resolve));
  const planMsg = workers[0].messages.findLast(message => message.type === 'chunk-planning');
  assert.ok(planMsg, 'chunk-planning dispatched to foreground while advisory is starting');
  assert.equal(planMsg.residentOnly, true);
  workers[0].finish();
  assert.equal((await planning).result.format, 'chunk-planning-v1');

  // Release advisory startup and verify prediction finishes cleanly.
  workers[1].releaseReady();
  await new Promise(resolve => setImmediate(resolve));
  workers[1].finish();
  await predict;
});

test('saturated advisory share ceiling allows foreground resident planning, while queued foreground or limit=1 still blocks it', async t => {
  const manualFactory = () => {
    const workers = [];
    return {
      workers,
      create() {
        const worker = new EventEmitter();
        worker.messages = [];
        worker.postMessage = message => worker.messages.push(message);
        worker.finish = () => {
          const last = worker.messages.findLast(message => message.id !== undefined);
          worker.emit('message', { id: last.id, result: {} });
        };
        worker.terminate = async () => { worker.emit('exit', 0); };
        workers.push(worker);
        queueMicrotask(() => worker.emit('message', { type: 'ready' }));
        return worker;
      },
    };
  };

  // limit=2: 1 advisory slot is already busy (advisoryCount === limit - 1), and a second
  // advisory endpoint waits interactively. Foreground resident reads remain unblocked,
  // unless a foreground endpoint is also waiting interactively.
  const f = manualFactory(), pool = createCalculatorPool({ limit: 2, workerFactory: f.create, workerData: () => ({}) });
  t.after(() => pool.close());
  const fg = pool.createEndpoint(true), fg2 = pool.createEndpoint(true), adv1 = pool.createEndpoint(false), adv2 = pool.createEndpoint(false);
  await Promise.all([once(fg, 'message'), once(fg2, 'message'), once(adv1, 'message'), once(adv2, 'message')]);
  fg.schedule(() => ({ pickerId: A, interactive: true }), () => fg.postMessage({ id: 1, pickerId: A, type: 'evaluate' }));
  f.workers[0].finish();
  adv1.schedule(() => ({ pickerId: A, interactive: true }), () => adv1.postMessage({ id: 2, pickerId: A, type: 'predict' }));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.workers.length, 2, 'advisory slot allocated');
  // Second advisory waiter is queued at the advisory share ceiling (limit - 1 = 1).
  adv2.schedule(() => ({ pickerId: B, interactive: true }), () => adv2.postMessage({ id: 3, pickerId: B, type: 'predict' }));
  assert.equal(pool.diagnostics().waiting, 1);
  assert.equal(fg.tryIdle(A, () => fg.postMessage({ id: 4, pickerId: A, type: 'chunk-planning' })), true,
    'saturated advisory waiter cannot reclaim foreground and must not block resident planning');
  f.workers[0].finish();
  // Adding an interactive foreground waiter behind the exempt advisory waiter must still block.
  fg.schedule(() => ({ pickerId: A, interactive: true }), () => fg.postMessage({ id: 5, pickerId: A, type: 'evaluate' }));
  fg2.schedule(() => ({ pickerId: B, interactive: true }), () => fg2.postMessage({ id: 6, pickerId: B, type: 'evaluate' }));
  fg.once('message', () => assert.equal(fg.tryIdle(A, () => assert.fail('foreground waiter must still block')), false));
  f.workers[0].finish();
  f.workers[0].finish();
  f.workers[1].finish();
  await new Promise(resolve => setImmediate(resolve));
  f.workers[1].finish();

  // limit=1: single-slot pool still blocks resident reads when an advisory endpoint waits interactively.
  const s = manualFactory(), single = createCalculatorPool({ limit: 1, workerFactory: s.create, workerData: () => ({}) });
  t.after(() => single.close());
  const sfg = single.createEndpoint(true), sadv = single.createEndpoint(false);
  await Promise.all([once(sfg, 'message'), once(sadv, 'message')]);
  sfg.schedule(() => ({ pickerId: A, interactive: true }), () => sfg.postMessage({ id: 1, pickerId: A, type: 'evaluate' }));
  sadv.schedule(() => ({ pickerId: A, interactive: true }), () => sadv.postMessage({ id: 2, pickerId: A, type: 'predict' }));
  sfg.once('message', () => assert.equal(sfg.tryIdle(A, () => assert.fail('limit=1 advisory waiter must still block')), false));
  s.workers[0].finish();
  s.workers[0].finish();
});
