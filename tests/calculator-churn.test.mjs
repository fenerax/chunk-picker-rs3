import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTaskScheduler, COOPERATIVE_CANCELLED_GRACE_MS } from '../app/tasks/scheduler.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { manualClock } from './helpers/process-lifecycle.mjs';

// Calculator churn regressions from real chunk-click and idle-wake traces.
// Fake pooled calculators answer only what each test tells them to; both the
// deadline and idle clocks are manual, so nothing waits on wall-clock time.
const SUPPORTS = ['evaluate', 'predict', 'roll-pool', 'death-estimates', 'sandbox', 'chunk-planning', 'resident-chunk-planning'];
async function poolFixture(t, options = {}) {
  const clock = manualClock(), workers = [], retirements = [];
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
      queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [], supports: SUPPORTS }));
      return worker;
    } });
  t.after(() => scheduler.close(50));
  const sent = type => workers.flatMap(worker => worker.messages.filter(message => message.type === type).map(message => ({ worker, message })));
  return { clock, workers, retirements, scheduler, sent };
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
// (and cold-started for 5-10 s) merely for being mid-segment.
test('a healthy resident read that answers its cancel after a slow segment keeps the foreground calculator', async t => {
  const f = await poolFixture(t);
  const state = synthetic();
  const foreground = await warmForeground(f, state);
  const plan = f.scheduler.evaluate(state, 'actor1', 'chunk-planning', '12342', 'plan', 'tick-1').catch(error => error);
  await until(() => f.sent('chunk-planning').length === 1, () => 'resident planning was not dispatched');
  const read = f.sent('chunk-planning')[0];
  assert.equal(read.worker, foreground); assert.equal(read.message.residentOnly, true);
  // A task list preempts the optional resident read.
  const list = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'next-list', 'tick-1', undefined, [], 'full');
  await until(() => f.sent('cancel').length === 1, () => 'the resident read was not cancelled');
  await f.clock.advance(250);
  assert.equal(foreground.terminated, undefined, 'a calculator still inside its cooperative segment is kept');
  read.worker.emit('message', { id: read.message.id, pickerId: read.message.pickerId, residentPlanningMiss: true, evaluationMs: 250 });
  await until(() => f.sent('evaluate').length === 2, () => 'the list never reached the released calculator');
  const next = f.sent('evaluate')[1];
  assert.equal(next.worker, foreground, 'the list reuses the warm calculator');
  next.worker.reply(next.message); await list;
  assert.deepEqual(f.retirements, []);
  // The preempted read fell back to the advisory lane; finish it there.
  await until(() => f.sent('chunk-planning').length === 2, () => 'the preempted read did not fall back');
  const fallback = f.sent('chunk-planning')[1];
  fallback.worker.reply(fallback.message, { result: { format: 'chunk-planning-v1', rows: [] } });
  assert.equal((await plan).result.format, 'chunk-planning-v1');
});

test('a wedged resident read is still retired after the cooperative grace', async t => {
  const f = await poolFixture(t);
  const state = synthetic();
  const foreground = await warmForeground(f, state);
  const plan = f.scheduler.evaluate(state, 'actor1', 'chunk-planning', '12342', 'plan', 'tick-1').catch(error => error);
  await until(() => f.sent('chunk-planning').length === 1, () => 'resident planning was not dispatched');
  const list = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'next-list', 'tick-1', undefined, [], 'full');
  await until(() => f.sent('cancel').length === 1, () => 'the resident read was not cancelled');
  await f.clock.advance(COOPERATIVE_CANCELLED_GRACE_MS - 1);
  assert.equal(foreground.terminated, undefined);
  await f.clock.advance(1);
  await until(() => foreground.terminated, () => 'a calculator that never answered was not retired');
  assert.deepEqual(f.retirements, ['resident-cancelled-grace']);
  await until(() => f.sent('evaluate').some(value => value.worker !== foreground), () => 'the list never reached a replacement');
  const replacement = f.sent('evaluate').find(value => value.worker !== foreground);
  replacement.worker.reply(replacement.message); await list;
  void plan;
});

test('an abandoned pooled job that answers its cancel after a slow segment keeps its calculator', async t => {
  const f = await poolFixture(t, { maxCalculators: 1 });
  const state = synthetic();
  const controller = new AbortController();
  const sandbox = f.scheduler.evaluate(state, 'actor1', 'sandbox', '12342', 'sandbox', 'tick-1', controller.signal).catch(error => error);
  await until(() => f.sent('sandbox').length === 1, () => 'the sandbox was not dispatched');
  const { worker, message } = f.sent('sandbox')[0];
  controller.abort(); assert.equal((await sandbox).name, 'AbortError');
  const list = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'list', 'tick-1', undefined, [], 'play-v1');
  await settle();
  await f.clock.advance(250);
  assert.equal(worker.terminated, undefined, 'the cooperative calculator is kept');
  worker.reply(message, { result: { cancelled: true } });
  await until(() => f.sent('evaluate').length === 1, () => 'the list never reached the released calculator');
  assert.equal(f.sent('evaluate')[0].worker, worker);
  worker.reply(f.sent('evaluate')[0].message); await list;
  assert.deepEqual(f.retirements, []); assert.equal(f.workers.length, 1);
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
