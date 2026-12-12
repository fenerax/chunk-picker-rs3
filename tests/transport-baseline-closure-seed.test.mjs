// @test solo
// A transport baseline (the transport-off evaluation deriveAutomaticTransport
// reads for every member after each roll, edit and prediction) may reuse the
// processing closure of an earlier baseline with the same non-unlock inputs.
// The reused closure is verified by the same speculative pass ordinary
// evaluations use. Every seeded baseline must publish exactly what a fresh
// engine publishes (rows, order, access, items, training, diagnostics and
// processing), and inputs a seed does not cover (transport facts, custom
// teleports, rules) must not reuse it. JavaScript discovery only; all states
// are synthetic.
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectedDataset } from '../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions } from '../app/dataset-pipeline.mjs';
import { buildWorld } from '../app/data/world.mjs';
import { createTaskEngine } from '../app/tasks/engine.mjs';
import { createGroupState } from '../app/core/state.mjs';

const TRANSPORT_BASELINE = Symbol.for('rs3.transportBaseline');
const baselineOptions = () => Object.defineProperty({ reuseEligibility: false }, TRANSPORT_BASELINE, { value: true });
const baselineState = state => ({ ...state, rules: { ...state.rules, 'travel.automatic': false, 'access.transport': false } });
const published = result => JSON.parse(JSON.stringify(
  { ...result, metrics: undefined, processing: result.processing },
  (_, value) => value instanceof Set ? [...value] : value,
));
const withJs = run => {
  const before = process.env.RS3_WASM_SOLVER;
  process.env.RS3_WASM_SOLVER = '0';
  try { return run(); } finally { if (before === undefined) delete process.env.RS3_WASM_SOLVER; else process.env.RS3_WASM_SOLVER = before; }
};

const native = await (async () => {
  if (!selectedDataset.capabilities?.cacheWalking) return null;
  try {
    const loaded = await loadDatasetInputs(selectedDataset, { loadTaskMap: false });
    const definitions = prepareServerDefinitions(JSON.parse(loaded.definitionBytes), selectedDataset, { reviewedOverlays: true });
    return { definitions, world: buildWorld(definitions, { dataset: selectedDataset, reviewedOverlays: true }) };
  } catch { return null; }
})();
const skip = native ? false : 'needs the native cache-walking dataset';

function region(start, size) {
  const { world } = native, queue = [start], found = new Set();
  while (queue.length && found.size < size) {
    const chunk = queue.shift();
    if (found.has(chunk) || !world.surface.has(chunk)) continue;
    found.add(chunk); queue.push(...[...world.neighbors.get(chunk) ?? []].sort((a, b) => a - b));
  }
  return [...found];
}
// Members content, automatic travel, a custom teleport and finite charges:
// the shape that keeps the closure solver out of scope.
function duo(size) {
  const state = createGroupState([{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }]);
  state.members[0].unlocked = region('12850', size); state.members[1].unlocked = region('12854', 16);
  Object.assign(state.rules, { 'content.f2p': false, 'travel.automatic': true, 'access.transport': true, 'roll.teleports': true });
  state.members[0].teleports = [{ id: 'synthetic-home', label: 'Synthetic home teleport', destination: '12853', available: true, consumable: false }];
  state.members[0].transportFacts = { items: { 'Amulet of glory charge': 2 } };
  state.members[0].taskRules = { 'Multi Step Processing': true };
  return state;
}
const fresh = (state, memberId) => withJs(() =>
  createTaskEngine(native.definitions, { dataset: selectedDataset }).evaluate(baselineState(state), memberId, baselineOptions()));

test('a seeded transport baseline equals a fresh baseline across rolls and edits', { skip }, () => {
  const engine = createTaskEngine(native.definitions, { dataset: selectedDataset });
  const seeded = (state, memberId) => withJs(() => engine.evaluate(baselineState(state), memberId, baselineOptions()));
  const first = duo(20);
  const cold = seeded(first, 'p1');
  assert(cold.metrics.processingPasses > 1, 'the cold baseline runs the full fixpoint');
  assert.deepEqual(published(cold), published(fresh(first, 'p1')));

  // A roll: one more unlocked chunk reuses the earlier closure in one pass.
  const rolled = duo(21);
  const warm = seeded(rolled, 'p1');
  assert.equal(warm.metrics.processingPasses, 1, 'the rolled baseline reuses the verified closure');
  assert.deepEqual(published(warm), published(fresh(rolled, 'p1')));

  // The partner's baseline is keyed separately and equals its fresh result.
  assert.deepEqual(published(seeded(rolled, 'p2')), published(fresh(rolled, 'p2')));

  // Edits outside the unlocked chunks change the seed key; none may reuse it.
  const edits = [
    state => { state.members[0].transportFacts = { items: { 'Amulet of glory charge': 0 } }; },
    state => { state.members[0].teleports[0].available = false; },
    state => { state.members[0].taskRules = { 'Multi Step Processing': false }; },
  ];
  for (const edit of edits) {
    const state = duo(21); edit(state);
    const result = seeded(state, 'p1');
    assert.deepEqual(published(result), published(fresh(state, 'p1')));
  }

  // Shrinking (an undone roll) must still equal a fresh baseline.
  const shrunk = duo(19);
  assert.deepEqual(published(seeded(shrunk, 'p1')), published(fresh(shrunk, 'p1')));
});
