import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createTaskScheduler, CANCELLED_GRACE_MS, EVALUATE_CANCELLED_GRACE_MS } from '../app/tasks/scheduler.mjs';
import { createGroupState } from '../app/core/state.mjs';
import { manualClock } from './helpers/process-lifecycle.mjs';

// Pooled calculators (maxCalculators: 2, as in production) whose fake workers
// answer only what each test tells them to. Retirements come from the opt-in
// lifecycle observer; nothing here waits on wall-clock time.
async function poolFixture(t, options = {}) {
  const clock = manualClock(), workers = [], retirements = [];
  const scheduler = await createTaskScheduler({ eligibilityProofSeeding: false, deadlineClock: clock, maxRestarts: 3, maxCalculators: 2, ...options,
    onCalculatorLifecycle: ({ event, reason }) => { if (event === 'retirement') retirements.push(reason); },
    workerFactory() {
      const worker = new EventEmitter();
      worker.messages = [];
      worker.postMessage = message => worker.messages.push(message);
      worker.terminate = async () => { worker.terminated = true; worker.emit('exit', 0); };
      worker.reply = (message, fields = {}) => worker.emit('message', { id: message.id, result: { tasks: [] }, evaluationMs: 1, ...fields });
      workers.push(worker);
      queueMicrotask(() => worker.emit('message', { type: 'ready', catalogue: [], supports: ['evaluate', 'predict', 'roll-pool', 'death-estimates'] }));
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

function revisions() {
  const before = createGroupState([{ id: 'actor1', name: 'Synth 1', unlocked: ['12341'] }]);
  const after = structuredClone(before); after.revision = before.revision + 1;
  return { before, after };
}

test('every cooperative cancellation grace leaves room for an engine checkpoint', () => {
  for (const graceMs of [CANCELLED_GRACE_MS, EVALUATE_CANCELLED_GRACE_MS]) assert.ok(graceMs >= 1000, 'a cooperative engine checkpoint must be able to answer before the calculator is killed');
});

test('a burst save does not kill the foreground calculator that is finishing a superseded task list', async t => {
  const { clock, workers, retirements, scheduler, sent } = await poolFixture(t);
  const { before, after } = revisions();
  // GET /api/tasks for the previous tick's revision is running on the foreground calculator.
  const stale = scheduler.evaluate(before, 'actor1', 'evaluate', undefined, 'stale-list', 'tick-4', undefined, [], 'play-v1').catch(error => error);
  await until(() => sent('evaluate').length === 1, () => 'the stale list was not dispatched');
  const { worker, message } = sent('evaluate')[0];
  // The next tick commits: its list supersedes the stale GET (the observed 409)...
  scheduler.setRevision(after.revision, 'tick-5');
  assert.equal((await stale).status, 409);
  // ...and its inline task request queues behind the cancelled job.
  const inline = scheduler.evaluate(after, 'actor1', 'evaluate', undefined, 'inline-list', 'tick-5', undefined, [], 'play-v1');
  await until(() => sent('cancel').length === 1, () => 'the stale list was not cancelled');
  // The native engine reaches a cancellation checkpoint after a synchronous
  // segment; that used to be well past the 25 ms that killed the calculator,
  // forcing a multi-second cold start for the inline list and the next roll.
  await clock.advance(1000);
  assert.equal(worker.terminated, undefined, 'the foreground calculator is still waiting for its cooperative reply');
  assert.deepEqual(retirements, []);
  worker.reply(message, { result: { cancelled: true } });
  await until(() => sent('evaluate').length === 2, () => 'the inline list did not reach the released calculator');
  const current = sent('evaluate')[1];
  assert.equal(current.worker, worker, 'the inline list reuses the warm calculator');
  current.worker.reply(current.message);
  const value = await inline;
  assert.deepEqual(value.result.tasks, []);
  assert.equal(workers.length, 1, 'no replacement calculator was started');
  // A roll right after the burst is served by the same warm calculator.
  const roll = scheduler.evaluate(after, 'actor1', 'roll-pool', undefined, 'roll', 'tick-5');
  await until(() => sent('roll-pool').length === 1, () => 'the roll pool was not dispatched');
  assert.equal(sent('roll-pool')[0].worker, worker);
  worker.reply(sent('roll-pool')[0].message, { result: { pool: [] } });
  await roll;
  assert.deepEqual(retirements, []);
});

test('a stuck superseded foreground job is still retired within the bounded evaluate grace', async t => {
  const { clock, retirements, scheduler, sent } = await poolFixture(t);
  const { before, after } = revisions();
  const stale = scheduler.evaluate(before, 'actor1', 'evaluate', undefined, 'stale-list', 'tick-4', undefined, [], 'play-v1').catch(error => error);
  await until(() => sent('evaluate').length === 1, () => 'the stale list was not dispatched');
  const { worker } = sent('evaluate')[0];
  scheduler.setRevision(after.revision, 'tick-5');
  await stale;
  const inline = scheduler.evaluate(after, 'actor1', 'evaluate', undefined, 'inline-list', 'tick-5', undefined, [], 'play-v1');
  await until(() => sent('cancel').length === 1, () => 'the stale list was not cancelled');
  await clock.advance(EVALUATE_CANCELLED_GRACE_MS - 1);
  assert.equal(worker.terminated, undefined);
  await clock.advance(1);
  await until(() => worker.terminated, () => 'the evaluate grace did not retire a calculator that never answered');
  assert.deepEqual(retirements, ['cancelled-grace']);
  await until(() => sent('evaluate').some(value => value.worker !== worker), () => 'the inline list never reached a replacement');
  const replacement = sent('evaluate').find(value => value.worker !== worker);
  replacement.worker.reply(replacement.message);
  await inline;
});

test('an advisory request that cannot use the foreground calculator never asks it to yield', async t => {
  const { clock, workers, retirements, scheduler, sent } = await poolFixture(t);
  const { before, after } = revisions();
  // The advisory share (limit - 1 = one calculator) is busy with a Preview.
  const preview = scheduler.evaluate(before, 'actor1', 'predict', '12342', 'preview', 'tick-4').catch(error => error);
  await until(() => sent('predict').length === 1, () => 'the Preview was not dispatched');
  // The foreground calculator is finishing a list that a save just superseded.
  const stale = scheduler.evaluate(before, 'actor1', 'evaluate', undefined, 'stale-list', 'tick-4', undefined, [], 'play-v1').catch(error => error);
  await until(() => sent('evaluate').length === 1, () => 'the stale list was not dispatched');
  const foreground = sent('evaluate')[0];
  assert.notEqual(foreground.worker, sent('predict')[0].worker);
  scheduler.supersede(after.revision, 'tick-5', 'actor1');
  assert.equal((await stale).status, 409);
  // A death estimate (another advisory lane) now waits for the advisory share.
  // Retiring the foreground calculator cannot make room for it.
  const estimate = scheduler.evaluate(after, 'actor1', 'death-estimates', undefined, 'death', 'tick-5', undefined, ['12342']).catch(error => error);
  for (let i = 0; i < 30; i++) await clock.advance(100);
  assert.equal(foreground.worker.terminated, undefined, 'the foreground calculator was not retired on behalf of advisory work');
  assert.deepEqual(retirements, []);
  // Its cooperative reply releases it for foreground work as usual.
  foreground.worker.reply(foreground.message, { result: { cancelled: true } });
  const inline = scheduler.evaluate(after, 'actor1', 'evaluate', undefined, 'inline-list', 'tick-5', undefined, [], 'play-v1');
  await until(() => sent('evaluate').length === 2, () => 'the current list did not reach the foreground calculator');
  assert.equal(sent('evaluate')[1].worker, foreground.worker);
  foreground.worker.reply(sent('evaluate')[1].message);
  await inline;
  // The save also superseded the Preview; its cooperative reply releases the
  // advisory calculator and the waiting estimate takes it.
  assert.equal((await preview).status, 409);
  const predicted = sent('predict')[0];
  predicted.worker.reply(predicted.message, { result: { cancelled: true } });
  await until(() => sent('death-estimates').length === 1, () => 'the estimate never reached the advisory calculator');
  assert.equal(sent('death-estimates')[0].worker, predicted.worker);
  sent('death-estimates')[0].worker.reply(sent('death-estimates')[0].message, { result: { estimates: [] } });
  await estimate;
  assert.equal(workers.length, 2);
});
