import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTaskScheduler, RESIDENT_CANCELLED_GRACE_MS } from '../app/tasks/scheduler.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { manualClock } from './helpers/process-lifecycle.mjs';

// Calculator churn regressions from real chunk-click and idle-wake traces.
// Fake pooled calculators answer only what each test tells them to; both the
// deadline and idle clocks are manual, so nothing waits on wall-clock time.
const SUPPORTS = ['evaluate', 'prepare-rules', 'predict', 'roll-pool', 'death-estimates', 'sandbox', 'chunk-planning', 'resident-chunk-planning'];
async function poolFixture(t, { holdReady = false, exitMs = 0, ...options } = {}) {
  const clock = manualClock(), workers = [], retirements = [], sentTimes = new Map();
  const fixture = { holdReady, sentAt: message => sentTimes.get(message) };
  const scheduler = await createTaskScheduler({ eligibilityProofSeeding: false, deadlineClock: clock, idleClock: clock, maxRestarts: 3, maxCalculators: 2,
    calculatorMemoryUsage: worker => worker.bytes, ...options,
    onCalculatorLifecycle: ({ event, reason }) => { if (event === 'retirement') retirements.push(reason); },
    workerFactory() {
      const worker = new EventEmitter();
      worker.messages = []; worker.bytes = 100;
      worker.postMessage = message => { worker.messages.push(message); sentTimes.set(message, clock.now()); };
      // A wedged process takes exitMs to exit after it is terminated.
      worker.terminate = () => new Promise(resolve => {
        const exit = () => { worker.terminated = true; worker.emit('exit', 0); resolve(); };
        if (exitMs) clock.setTimeout(exit, exitMs); else exit();
      });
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

// Main's timing for Tasks behind a disconnected, wedged resident read: the
// read is retired RESIDENT_CANCELLED_GRACE_MS after its cancel, so a Tasks
// request never waits longer than that plus the old process's exit. Arriving
// after the exit, it dispatches at once on a replacement calculator.
const EXIT_MS = 1000;
for (const arrival of [100, 1200]) test(`Tasks arriving ${arrival} ms after a disconnected wedged resident read dispatches no later than on main`, async t => {
  assert.equal(RESIDENT_CANCELLED_GRACE_MS, 25);
  const f = await poolFixture(t, { maxCalculators: 1, exitMs: EXIT_MS });
  const state = synthetic();
  const foreground = await warmForeground(f, state);
  const controller = new AbortController();
  const plan = f.scheduler.evaluate(state, 'actor1', 'chunk-planning', '12342', 'plan', 'tick-1', controller.signal).catch(error => error);
  await until(() => f.sent('chunk-planning').length === 1, () => 'resident planning was not dispatched');
  assert.equal(f.sent('chunk-planning')[0].worker, foreground);
  const cancelledAt = f.clock.now();
  controller.abort(); assert.equal((await plan).name, 'AbortError');
  const step = async ms => { for (let i = 0; i < ms / 25; i++) { await f.clock.advance(25); await settle(); } };
  await step(arrival);
  const list = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'next-list', 'tick-1', undefined, [], 'full');
  await settle();
  for (let i = 0; i < 100 && f.sent('evaluate').length < 2; i++) await step(25);
  const job = f.sent('evaluate')[1];
  assert.ok(job, 'the Tasks request was never dispatched');
  assert.notEqual(job.worker, foreground, 'the wedged calculator was replaced');
  const mainDispatch = Math.max(arrival, RESIDENT_CANCELLED_GRACE_MS + EXIT_MS);
  assert.ok(f.sentAt(job.message) - cancelledAt <= mainDispatch,
    `dispatched ${f.sentAt(job.message) - cancelledAt} ms after the cancel; main dispatches by ${mainDispatch} ms`);
  assert.deepEqual(f.retirements, ['resident-cancelled-grace']);
  job.worker.reply(job.message); await list;
});

// The pool can retire an idle calculator underneath a lane that still reports
// ready. The next list then runs on a freshly compiled calculator with the
// ordinary deadline, exactly as on main: another picker's Tasks queued at 29 s
// waits only until that deadline, never for a longer cold allowance.
test('Tasks queued behind a slow first calculation on a replacement calculator keeps main\'s 30 s timing', async t => {
  // The restart backoff runs on real timers; keep it short.
  const f = await poolFixture(t, { deadlineMs: 30000, firstCalculationDeadlineMs: 120000, backoffMs: 1 });
  const state = synthetic();
  const first = await warmForeground(f, state);
  first.emit('exit', 1);
  await settle();
  assert.equal(f.scheduler.getHealth().status, 'ready', 'the lane did not notice its idle calculator leave');
  const slow = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'after-idle', 'tick-1', undefined, [], 'play-v1');
  let outcome;
  slow.then(value => { outcome = value; }, error => { outcome = error; });
  await until(() => f.sent('evaluate').length === 2, () => 'the list did not reach a replacement calculator');
  const startedAt = f.sentAt(f.sent('evaluate')[1].message);
  await f.clock.advance(29000); await settle();
  // Another picker's Tasks list queues for the same foreground calculator.
  const queued = f.scheduler.evaluate(state, 'actor1', 'evaluate', undefined, 'second-list', 'tick-1', undefined, [], 'full', undefined, 'foreground', false, `p_${'b'.repeat(32)}`);
  await settle();
  assert.equal(f.sent('evaluate').length, 2, 'the second list queues behind the slow first one');
  await f.clock.advance(999); await settle();
  assert.equal(outcome, undefined, 'still inside the ordinary deadline');
  await f.clock.advance(1); await settle();
  assert.ok(outcome instanceof Error && outcome.status === 504, 'the slow first calculation expires at 30 s, as on main');
  assert.equal(f.clock.now() - startedAt, 30000);
  // Main restarts the timed-out calculator and serves the queued list next.
  for (let i = 0; i < 200 && f.sent('evaluate').length < 3; i++) await new Promise(resolve => setTimeout(resolve, 5));
  const next = f.sent('evaluate')[2];
  assert.ok(next, 'the queued list was never served');
  assert.equal(f.sentAt(next.message) - startedAt, 30000, 'served as soon as the restarted calculator is ready');
  next.worker.reply(next.message); await queued;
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

test('cancelling a Preview while its advisory calculator is compiling immediately publishes cleared wake state', async t => {
  const f = await poolFixture(t);
  const state = synthetic();
  await warmForeground(f, state);
  const seen = [];
  t.after(f.scheduler.subscribeClientHealth(() => seen.push(!!f.scheduler.getClientHealth().advisoryWaking)));
  f.holdReady = true;
  const controller = new AbortController();
  const preview = f.scheduler.evaluate(state, 'actor1', 'predict', '12342', 'preview', 'tick-1', controller.signal).catch(error => error);
  await until(() => f.workers.length === 2, () => 'no advisory calculator was started');
  await until(() => seen.includes(true), () => 'subscribers did not hear advisoryWaking=true');
  assert.equal(f.scheduler.getClientHealth().advisoryWaking, true);
  controller.abort();
  assert.equal((await preview).name, 'AbortError');
  await settle();
  assert.equal(f.scheduler.getClientHealth().advisoryWaking, undefined);
  assert.equal(seen.at(-1), false, 'subscribers hear advisoryWaking cleared immediately on cancel');
});
