import test from 'node:test';
import assert from 'node:assert/strict';
import { createCalculationFeedback, calculationLabel, calculationStage, WAKING_LABEL } from '../app/web/calculation-feedback.mjs';

test('quick operations stay quiet; long operations clear on success or failure', () => {
  const timers = new Map(), shown = [];
  const feedback = createCalculationFeedback({ show: text => shown.push(text), setTimer: (fn, delay) => { assert.equal(delay, 1000); const id = Symbol(); timers.set(id, fn); return id; }, clearTimer: id => timers.delete(id) });
  feedback.begin('Quick')();
  assert.deepEqual(shown, ['']); assert.equal(timers.size, 0);
  const end = feedback.begin('Updating tasks'); [...timers.values()][0]();
  assert.equal(shown.at(-1), 'Updating tasks'); end(); assert.equal(shown.at(-1), '');
});

test('overlapping work keeps the remaining operation visible when another finishes', () => {
  const timers = [], shown = [];
  const feedback = createCalculationFeedback({ show: text => shown.push(text), setTimer: fn => timers.push(fn), clearTimer() {} });
  const first = feedback.begin('Saving chunk'), second = feedback.begin('Updating both players');
  timers.forEach(fn => fn()); first(); assert.equal(shown.at(-1), 'Updating both players');
  second(); assert.equal(shown.at(-1), ''); timers.forEach(fn => fn()); assert.equal(shown.at(-1), '');
});

test('messages name the requested player and distinguish roll, save and task calculations', () => {
  const state = { members: [{ id: 'a', name: 'Player A' }, { id: 'b', name: 'Player B' }] };
  assert.match(calculationLabel('/api/command', { type: 'roll', count: 2, memberId: 'b' }, state, 'a'), /roll choices for Player B/);
  assert.match(calculationLabel('/api/command', { type: 'set-chunk', memberId: 'b' }, state, 'a'), /Player B’s chunk/);
  assert.match(calculationLabel('/api/tasks?memberId=a', undefined, state, 'a', true), /both players/);
  assert.equal(calculationLabel('/api/prediction-intent', {}, state, 'a'), '');
});

test('a long calculation counts seconds and names the waking stage only while the server reports it', () => {
  let time = 0, health = { status: 'ready', ready: true };
  const timers = new Set(), shown = [];
  const feedback = createCalculationFeedback({ show: text => shown.push(text), delay: 300, now: () => time,
    health: () => health,
    setTimer: (fn, ms) => { const timer = { fn, at: time + ms }; timers.add(timer); return timer; }, clearTimer: timer => timers.delete(timer) });
  const advance = ms => { time += ms; for (const timer of [...timers]) if (timer.at <= time) { timers.delete(timer); timer.fn(); } };
  const end = feedback.begin('Calculating chunk tasks for Synth A…');
  advance(299); assert.deepEqual(shown, []);
  advance(1); assert.equal(shown.at(-1), 'Calculating chunk tasks for Synth A…');
  advance(1000); assert.equal(shown.at(-1), 'Calculating chunk tasks for Synth A… 1\u00a0s');
  health = { status: 'waking', ready: false }; feedback.refresh();
  assert.equal(shown.at(-1), `${WAKING_LABEL} 1\u00a0s`);
  advance(1000); assert.equal(shown.at(-1), `${WAKING_LABEL} 2\u00a0s`);
  health = { status: 'ready', ready: true };
  advance(1000); assert.equal(shown.at(-1), 'Calculating chunk tasks for Synth A… 3\u00a0s');
  health = { status: 'waking', ready: false };
  const save = feedback.begin('Saving task progress for Synth A…', { waking: false });
  advance(300); assert.equal(shown.at(-1), 'Saving task progress for Synth A…', 'a save never claims to wait on the calculator');
  save(); assert.equal(shown.at(-1), `${WAKING_LABEL} 3\u00a0s`);
  end(); assert.equal(shown.at(-1), ''); assert.equal(timers.size, 0, 'no ticker outlives the work');
  assert.equal(calculationStage({ status: 'restarting' }), undefined);
  assert.match(calculationLabel('/api/chunk-planning?memberId=a&chunkId=12342', undefined, { members: [{ id: 'a', name: 'Synth A' }] }, 'a'), /^Calculating chunk tasks for Synth A…$/);
});

test('a Preview request with its query string still gets a calculation label', () => {
  const state = { members: [{ id: 'a', name: 'Synth A' }] };
  assert.equal(calculationLabel('/api/predict?memberId=a&chunkId=12342', undefined, state, 'a'), 'Calculating the chunk preview for Synth A…');
  assert.equal(calculationLabel('/api/predict', undefined, state, 'a'), 'Calculating the chunk preview for Synth A…');
  assert.equal(calculationLabel('/api/prediction-intent', {}, state, 'a'), '');
});
