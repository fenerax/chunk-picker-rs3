import test from 'node:test';
import assert from 'node:assert/strict';
import { createCalculationFeedback, calculationLabel, calculationLane, calculationStage, WAKING_LABEL } from '../app/web/calculation-feedback.mjs';

test('quick operations stay quiet; long operations clear on success or failure', () => {
  const timers = new Map(), shown = [];
  const feedback = createCalculationFeedback({ show: text => shown.push(text), now: () => 0, setTimer: (fn, delay) => { assert.equal(delay, 1000); const id = Symbol(); timers.set(id, fn); return id; }, clearTimer: id => timers.delete(id) });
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

function clockedFeedback(health) {
  let time = 0;
  const timers = new Set(), shown = [];
  const feedback = createCalculationFeedback({ show: text => shown.push(text), delay: 300, now: () => time,
    health: () => health.value,
    setTimer: (fn, ms) => { const timer = { fn, at: time + ms }; timers.add(timer); return timer; }, clearTimer: timer => timers.delete(timer) });
  const advance = ms => {
    const target = time + ms;
    for (let timer; (timer = [...timers].filter(value => value.at <= target).sort((a, b) => a.at - b.at)[0]);) { time = timer.at; timers.delete(timer); timer.fn(); }
    time = target;
  };
  return { feedback, shown, timers, advance };
}

test('a long calculation counts seconds and names the waking stage only while the server reports it', () => {
  const health = { value: { status: 'ready', ready: true } };
  const { feedback, shown, timers, advance } = clockedFeedback(health);
  const end = feedback.begin('Updating tasks for Synth A…', { path: '/api/tasks?memberId=a' });
  advance(299); assert.deepEqual(shown, []);
  advance(1); assert.equal(shown.at(-1), 'Updating tasks for Synth A…');
  advance(1000); assert.equal(shown.at(-1), 'Updating tasks for Synth A… 1\u00a0s');
  health.value = { status: 'waking', ready: false }; feedback.refresh();
  assert.equal(shown.at(-1), `${WAKING_LABEL} 1\u00a0s`);
  advance(1000); assert.equal(shown.at(-1), `${WAKING_LABEL} 2\u00a0s`);
  health.value = { status: 'ready', ready: true }; feedback.refresh();
  assert.equal(shown.at(-1), 'Updating tasks for Synth A… 2\u00a0s', 'compilation ending repaints at once');
  advance(1000); assert.equal(shown.at(-1), 'Updating tasks for Synth A… 3\u00a0s');
  health.value = { status: 'waking', ready: false };
  const save = feedback.begin('Saving task progress for Synth A…', { path: '/api/command' });
  advance(300); assert.equal(shown.at(-1), 'Saving task progress for Synth A…', 'a save never claims to wait on the calculator');
  save(); assert.equal(shown.at(-1), `${WAKING_LABEL} 3\u00a0s`);
  end(); assert.equal(shown.at(-1), ''); assert.equal(timers.size, 0, 'no ticker outlives the work');
  assert.equal(calculationStage({ status: 'restarting' }), undefined);
  assert.match(calculationLabel('/api/chunk-planning?memberId=a&chunkId=12342', undefined, { members: [{ id: 'a', name: 'Synth A' }] }, 'a'), /^Calculating chunk tasks for Synth A…$/);
});

test('the seconds count appears exactly when a whole second has elapsed', () => {
  const { feedback, shown, advance } = clockedFeedback({ value: { status: 'ready', ready: true } });
  const end = feedback.begin('Updating tasks for Synth A…', { path: '/api/tasks?memberId=a' });
  advance(300); assert.equal(shown.at(-1), 'Updating tasks for Synth A…');
  advance(699); assert.equal(shown.at(-1), 'Updating tasks for Synth A…', 'still under one second at 999 ms');
  advance(1); assert.equal(shown.at(-1), 'Updating tasks for Synth A… 1\u00a0s', 'one second at exactly 1000 ms');
  advance(999); assert.equal(shown.at(-1), 'Updating tasks for Synth A… 1\u00a0s');
  advance(1); assert.equal(shown.at(-1), 'Updating tasks for Synth A… 2\u00a0s', 'two seconds at exactly 2000 ms');
  end();
});

test('Previews and Sandbox checks follow the advisory calculator, lists the foreground one', () => {
  assert.equal(calculationLane('/api/predict?memberId=a&chunkId=12342'), 'advisory');
  assert.equal(calculationLane('/api/sandbox/evaluate'), 'advisory');
  assert.equal(calculationLane('/api/tasks?memberId=a'), 'foreground');
  assert.equal(calculationLane('/api/command'), undefined);
  assert.equal(calculationLane(undefined), undefined);
  // A cold Preview calculator: the foreground lane is ready, the advisory one wakes.
  const health = { value: { status: 'ready', ready: true, advisoryWaking: true } };
  const { feedback, shown, advance } = clockedFeedback(health);
  const preview = feedback.begin('Calculating the chunk preview for Synth A…', { path: '/api/predict?memberId=a&chunkId=12342' });
  advance(300); assert.equal(shown.at(-1), WAKING_LABEL);
  const list = feedback.begin('Updating tasks for Synth A…', { path: '/api/tasks?memberId=a' });
  advance(300); assert.equal(shown.at(-1), 'Updating tasks for Synth A…', 'the list is not waiting on the Preview calculator');
  list();
  assert.equal(shown.at(-1), WAKING_LABEL);
  health.value = { status: 'ready', ready: true }; feedback.refresh();
  assert.equal(shown.at(-1), 'Calculating the chunk preview for Synth A…', 'the ready event replaces the wake at once');
  health.value = { status: 'waking', ready: false }; feedback.refresh();
  assert.equal(shown.at(-1), 'Calculating the chunk preview for Synth A…', 'a foreground wake does not delay the Preview');
  preview();
});

// Chunk planning is served by a resident read on a warm foreground calculator
// or by the advisory lane, and the browser cannot tell which. A cold Preview
// or a foreground wake for the same picker must not relabel it.
test('chunk planning never claims a calculator wake, whichever lane wakes', () => {
  assert.equal(calculationLane('/api/chunk-planning?memberId=a&chunkId=12342'), undefined);
  for (const value of [{ status: 'ready', ready: true, advisoryWaking: true }, { status: 'waking', ready: false }]) {
    const { feedback, shown, advance } = clockedFeedback({ value });
    const end = feedback.begin('Calculating chunk tasks for Synth A…', { path: '/api/chunk-planning?memberId=a&chunkId=12342' });
    advance(300); assert.equal(shown.at(-1), 'Calculating chunk tasks for Synth A…');
    advance(700); assert.equal(shown.at(-1), 'Calculating chunk tasks for Synth A… 1\u00a0s');
    end();
  }
});

test('a Preview request with its query string still gets a calculation label', () => {
  const state = { members: [{ id: 'a', name: 'Synth A' }] };
  assert.equal(calculationLabel('/api/predict?memberId=a&chunkId=12342', undefined, state, 'a'), 'Calculating the chunk preview for Synth A…');
  assert.equal(calculationLabel('/api/predict', undefined, state, 'a'), 'Calculating the chunk preview for Synth A…');
  assert.equal(calculationLabel('/api/prediction-intent', {}, state, 'a'), '');
});

test('show receives stage label and elapsed seconds separately so screen readers only announce stage changes', () => {
  let time = 0;
  const timers = new Set(), calls = [];
  const health = { value: { status: 'waking', ready: false } };
  const feedback = createCalculationFeedback({
    show(text, detail) { calls.push({ text, detail }); },
    delay: 300, now: () => time, health: () => health.value,
    setTimer: (fn, ms) => { const timer = { fn, at: time + ms }; timers.add(timer); return timer; },
    clearTimer: timer => timers.delete(timer),
  });
  const advance = ms => {
    const target = time + ms;
    for (let timer; (timer = [...timers].filter(value => value.at <= target).sort((a, b) => a.at - b.at)[0]);) { time = timer.at; timers.delete(timer); timer.fn(); }
    time = target;
  };
  const end = feedback.begin('Updating tasks for Synth A…', { path: '/api/tasks?memberId=a' });
  advance(300);
  assert.deepEqual(calls.at(-1), { text: WAKING_LABEL, detail: { label: WAKING_LABEL, seconds: 0 } });
  advance(700);
  assert.deepEqual(calls.at(-1), { text: `${WAKING_LABEL} 1\u00a0s`, detail: { label: WAKING_LABEL, seconds: 1 } });
  advance(1000);
  assert.deepEqual(calls.at(-1), { text: `${WAKING_LABEL} 2\u00a0s`, detail: { label: WAKING_LABEL, seconds: 2 } });
  // Only the elapsed seconds changed across those two ticks; the live label did not.
  assert.equal(calls.at(-1).detail.label, calls.at(-2).detail.label);
  health.value = { status: 'ready', ready: true }; feedback.refresh();
  assert.deepEqual(calls.at(-1), { text: 'Updating tasks for Synth A… 2\u00a0s', detail: { label: 'Updating tasks for Synth A…', seconds: 2 } });
  end();
  assert.deepEqual(calls.at(-1), { text: '', detail: { label: '', seconds: 0 } });
});
