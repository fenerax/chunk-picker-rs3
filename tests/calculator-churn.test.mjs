import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTaskScheduler, CANCELLED_HANDOFF_MS, RESIDENT_CANCELLED_GRACE_MS } from '../app/tasks/scheduler.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { manualClock } from './helpers/process-lifecycle.mjs';

// Calculator churn regressions from real chunk-click and idle-wake traces.
// Fake pooled calculators answer only what each test tells them to; both the
// deadline and idle clocks are manual, so nothing waits on wall-clock time.
const SUPPORTS = ['evaluate', 'prepare-rules', 'predict', 'roll-pool', 'death-estimates', 'sandbox', 'chunk-planning', 'resident-chunk-planning'];
async function poolFixture(t, { holdReady = false, ...options } = {}) {
  const clock = manualClock(), workers = [], retirements = [];
  const fixture = { holdReady };
  const scheduler = await createTaskScheduler({ eligibilityProofSeeding: false, deadlineClock: clock, idleClock: clock, maxRestarts: 3, maxCalculators: 2,
    calculatorMemoryUsage: worker => worker.bytes, ...options,
    onCalculatorLifecycle: ({ event, reason }) => { if (event === 'retirement') retirements.push(reason); },
    workerFactory() {
      const worker = new EventEmitter();
      worker.messages = []; worker.bytes = 100;
      worker.postMessage = message => worker.messages.push(message);
      worker.terminate = async () => { worker.terminated = true; worker.emit('exit', 0); };
      worker.reply = (message, fields = {}) => worker.emit('message', { id: message.id, pickerId: message.pickerId, result: { tasks: [] }, evaluationMs: 1, ...fields });
      workers.push(worker);
      worker.ready = () => worker.emit('message', { type: 'ready', catalogue: [], supports: SUPPORTS });
      if (!fixture.holdReady) queueMicrotask(worker.ready);
      return worker;
    } });
  t.after(() => scheduler.close(50));
  const sent = type => workers.flatMap(worker => worker.messages.filter(message => message.type === type).map(message => ({ worker, message })));
  return Object.assign(fixture, { clock, workers, retirements, scheduler, sent });
}

async function until(predicate, describe) {
  for (let i = 0; i < 400; i++) {
    if (predicate()) return;
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.fail(describe());
}
const settle = async () => { for (let i = 0; i < 20; i++) await new Promise(resolve => setImmediate(resolve)); };
const synthetic = () => createGroupState([{ id: 'actor1', name: 'Synth 1', unlocked: ['12341'] }]);

async function warmForeground(f, state, key = 'first-list') {
  const list = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, key, 'tick-1', undefined, [], 'play-v1');
  await until(() => f.sent('evaluate').length === 1, () => 'the first list was not dispatched');
  const { worker, message } = f.sent('evaluate')[0];
  worker.reply(message); await list;
  return worker;
}

// A native engine checks its cancel flag between solver segments. One
// segment routinely outlasts 25 ms; a healthy calculator must not be killed
// (and cold-started for 5-10 s) merely for being mid-segment, as long as no
// other work waits for it.
test('a resident read whose requester left keeps its calculator through a slow cooperative segment', async t => {
  const f = await poolFixture(t);
  const state = synthetic();
  const foreground = await warmForeground(f, state);
  const controller = new AbortController();
  const plan = f.scheduler.evaluate(state, 'actor1', 'chunk-planning', '12342', 'plan', 'tick-1', controller.signal).catch(error => error);
  await until(() => f.sent('chunk-planning').length === 1, () => 'resident planning was not dispatched');
  const read = f.sent('chunk-planning')[0];
  assert.equal(read.worker, foreground); assert.equal(read.message.residentOnly, true);
  controller.abort(); assert.equal((await plan).name, 'AbortError');
  await until(() => f.sent('cancel').length === 1, () => 'the resident read was not cancelled');
  await f.clock.advance(250);
  assert.equal(foreground.terminated, undefined, 'a calculator still inside its cooperative segment is kept');
  read.worker.emit('message', { id: read.message.id, pickerId: read.message.pickerId, residentPlanningMiss: true, evaluationMs: 250 });
  await settle();
  const list = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'next-list', 'tick-1', undefined, [], 'full');
  await until(() => f.sent('evaluate').length === 2, () => 'the list never reached the released calculator');
  const next = f.sent('evaluate')[1];
  assert.equal(next.worker, foreground, 'the list reuses the warm calculator');
  next.worker.reply(next.message); await list;
  assert.deepEqual(f.retirements, []);
});

test('an uncontended resident read that never answers is retired after its watchdog', async t => {
  const f = await poolFixture(t);
  const state = synthetic();
  const foreground = await warmForeground(f, state);
  const controller = new AbortController();
  const plan = f.scheduler.evaluate(state, 'actor1', 'chunk-planning', '12342', 'plan', 'tick-1', controller.signal).catch(error => error);
  await until(() => f.sent('chunk-planning').length === 1, () => 'resident planning was not dispatched');
  controller.abort(); await plan;
  await f.clock.advance(RESIDENT_CANCELLED_GRACE_MS - 1);
  assert.equal(foreground.terminated, undefined);
  await f.clock.advance(1);
  await until(() => foreground.terminated, () => 'a calculator that never answered was not retired');
  assert.deepEqual(f.retirements, ['resident-cancelled-grace']);
});

// The watchdog must never become foreground queue time: a list waiting for
// the calculator bounds the cancelled read to the handoff budget, as on main.
for (const answers of [true, false]) test(`a list queued behind a preempted resident read waits at most the handoff budget, ${answers ? 'healthy' : 'wedged'} read`, async t => {
  const f = await poolFixture(t);
  const state = synthetic();
  const foreground = await warmForeground(f, state);
  const plan = f.scheduler.evaluate(state, 'actor1', 'chunk-planning', '12342', 'plan', 'tick-1').catch(error => error);
  await until(() => f.sent('chunk-planning').length === 1, () => 'resident planning was not dispatched');
  const read = f.sent('chunk-planning')[0];
  const list = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'next-list', 'tick-1', undefined, [], 'full');
  await until(() => f.sent('cancel').length === 1, () => 'the resident read was not cancelled');
  await f.clock.advance(CANCELLED_HANDOFF_MS - 1);
  assert.equal(foreground.terminated, undefined, 'inside the handoff budget');
  if (answers) {
    // A healthy reply inside the budget keeps the warm calculator.
    read.worker.emit('message', { id: read.message.id, pickerId: read.message.pickerId, residentPlanningMiss: true, evaluationMs: 20 });
    await until(() => f.sent('evaluate').length === 2, () => 'the list never reached the released calculator');
    assert.equal(f.sent('evaluate')[1].worker, foreground);
    assert.deepEqual(f.retirements, []);
  } else {
    await f.clock.advance(1);
    await until(() => foreground.terminated, () => 'the wedged read kept the calculator past the handoff budget');
    assert.deepEqual(f.retirements, ['resident-cancelled-grace']);
    await until(() => f.sent('evaluate').some(value => value.worker !== foreground), () => 'the list never reached a replacement');
  }
  const next = f.sent('evaluate').at(-1);
  next.worker.reply(next.message); await list;
  // The preempted read falls back to the advisory lane; finish it there.
  await until(() => f.sent('chunk-planning').length === 2, () => 'the preempted read did not fall back');
  const fallback = f.sent('chunk-planning')[1];
  fallback.worker.reply(fallback.message, { result: { format: 'chunk-planning-v1', rows: [] } });
  assert.equal((await plan).result.format, 'chunk-planning-v1');
});

// The pool can retire an idle calculator underneath a lane that still reports
// ready (memory ceiling, capacity eviction, an idle timer or a crash). The next
// job then runs on a freshly compiled calculator, just like a lane wake.
test('the first job on a freshly started pooled calculator gets the first-calculation allowance', async t => {
  const f = await poolFixture(t, { deadlineMs: 30000, firstCalculationDeadlineMs: 120000 });
  const state = synthetic();
  const first = await warmForeground(f, state);
  first.emit('exit', 1);
  await settle();
  assert.equal(f.scheduler.getHealth().status, 'ready', 'the lane did not notice its idle calculator leave');
  const list = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'after-idle', 'tick-1', undefined, [], 'play-v1');
  let outcome;
  list.then(value => { outcome = value; }, error => { outcome = error; });
  await until(() => f.sent('evaluate').length === 2, () => 'the list did not reach a replacement calculator');
  const fresh = f.sent('evaluate')[1];
  assert.notEqual(fresh.worker, first);
  // A cold calculator's first full-game list can take longer than 30 s.
  await f.clock.advance(45000);
  assert.equal(outcome, undefined, 'the first request after the replacement must not fail its deadline');
  fresh.worker.reply(fresh.message);
  await list;
  assert.equal(f.scheduler.getDiagnostics().worker.failures, 0);
});

// Rules preparation can be the first job to acquire a fresh calculator. It
// must not use up the cold-start allowance of the calculation that follows.
for (const wedged of [true, false]) test(`after rules preparation on a fresh calculator, the first calculation gets 120 s and the next warm one 30 s (${wedged ? 'wedged first' : 'warm second'})`, async t => {
  const f = await poolFixture(t, { deadlineMs: 30000, firstCalculationDeadlineMs: 120000 });
  const state = synthetic();
  const first = await warmForeground(f, state);
  first.emit('exit', 1);
  await settle();
  const prepared = f.scheduler.prepareRules({}, state.revision);
  await until(() => f.sent('prepare-rules').length === 1, () => 'rules preparation was not dispatched');
  const preparation = f.sent('prepare-rules')[0];
  assert.notEqual(preparation.worker, first);
  preparation.worker.reply(preparation.message, { result: { prepared: true } }); await prepared;
  const timed = async (key, count, deadlineMs) => {
    const list = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, key, 'tick-1', undefined, [], 'play-v1');
    let outcome;
    list.then(value => { outcome = value; }, error => { outcome = error; });
    await until(() => f.sent('evaluate').length === count, () => `${key} was not dispatched`);
    const job = f.sent('evaluate')[count - 1];
    assert.equal(job.worker, preparation.worker, 'the same physical calculator');
    await f.clock.advance(deadlineMs - 1); await settle();
    assert.equal(outcome, undefined, `${key} is still inside its ${deadlineMs} ms deadline`);
    return { job, list, outcome: () => outcome };
  };
  const cold = await timed('first-after-prepare', 2, 120000);
  if (wedged) {
    await f.clock.advance(1); await settle();
    assert.ok(cold.outcome() instanceof Error, 'a wedged first calculation still expires at 120 s');
    return;
  }
  cold.job.worker.reply(cold.job.message); await cold.list;
  const warm = await timed('warm-second', 3, 30000);
  await f.clock.advance(1); await settle();
  assert.ok(warm.outcome() instanceof Error, 'a warm calculation keeps the ordinary 30 s deadline');
});

// A chunk click asks for a Preview and the chunk's own planning together. When
// the resident read is refused (here: the foreground calculator is still
// filing its last reply), planning queues on the advisory lane behind the
// Preview, as on main. A Tasks list sent before either calculator answers
// must still dispatch at once on the foreground calculator.
test('a list sent while a Preview and refused chunk planning are pending dispatches at once on the foreground calculator', async t => {
  const f = await poolFixture(t);
  const state = synthetic();
  const foreground = await warmForeground(f, state);
  foreground.emit('message', { type: 'bookkeeping-state', pending: true });
  const preview = f.scheduler.evaluate(state, 'actor1', 'predict', '12342', 'preview', 'tick-1').catch(error => error);
  await until(() => f.sent('predict').length === 1, () => 'the Preview was not dispatched');
  const running = f.sent('predict')[0];
  assert.notEqual(running.worker, foreground);
  const plan = f.scheduler.evaluate(state, 'actor1', 'chunk-planning', '12342', 'plan', 'tick-1');
  await settle();
  const list = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'list', 'tick-1', undefined, [], 'play-v1');
  await until(() => f.sent('evaluate').length === 2, () => 'the list waited for the Preview or the planning');
  const job = f.sent('evaluate')[1];
  assert.equal(job.worker, foreground, 'the list runs on the foreground calculator');
  assert.ok(!f.sent('chunk-planning').some(value => value.worker === foreground && !value.message.residentOnly), 'planning never occupies the foreground calculator');
  job.worker.reply(job.message); await list;
  running.worker.reply(running.message, { result: { tasks: [] } });
  await preview;
  await until(() => f.sent('chunk-planning').length >= 1, () => 'planning never ran');
  const planning = f.sent('chunk-planning').at(-1);
  assert.notEqual(planning.worker, foreground);
  planning.worker.reply(planning.message, { result: { format: 'chunk-planning-v1', rows: [] } });
  assert.equal((await plan).result.format, 'chunk-planning-v1');
  assert.deepEqual(f.retirements, []);
});

// The browser shows "Waking up" only from server state. A pooled lane stays
// ready while the pool compiles a replacement calculator for its next job.
test('a picker waiting on a cold pooled calculator is told it is waking, then ready', async t => {
  const f = await poolFixture(t);
  const state = synthetic();
  const first = await warmForeground(f, state);
  first.emit('exit', 1);
  await settle();
  const seen = [];
  t.after(f.scheduler.subscribe(() => seen.push(f.scheduler.getClientHealth().status)));
  assert.equal(f.scheduler.getClientHealth().status, 'ready');
  f.holdReady = true;
  const list = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'after-idle', 'tick-1', undefined, [], 'play-v1');
  await until(() => f.workers.length === 2, () => 'no replacement calculator was started');
  await settle();
  assert.equal(f.scheduler.getClientHealth().status, 'waking');
  assert.ok(seen.includes('waking'), 'subscribers hear about the cold start');
  f.workers[1].ready();
  await until(() => f.sent('evaluate').length === 2, () => 'the list did not reach the replacement');
  await settle();
  assert.equal(f.scheduler.getClientHealth().status, 'ready');
  assert.equal(seen.at(-1), 'ready');
  const job = f.sent('evaluate')[1];
  job.worker.reply(job.message); await list;
});
