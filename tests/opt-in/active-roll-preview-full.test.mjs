import test from 'node:test';
import assert from 'node:assert/strict';
import { on } from 'node:events';
import { Worker } from 'node:worker_threads';
import { selectedDataset } from '../../app/dataset-runtime.mjs';
import { loadDatasetInputs } from '../../app/dataset-bootstrap.mjs';
import { prepareServerDefinitions, preparedDefinitionStages } from '../../app/dataset-pipeline.mjs';
import { sharedJSONBytes } from '../../app/tasks/shared-bytes.mjs';
import { buildWorld } from '../../app/data/world.mjs';
import { createGroupState, applyCommand } from '../../app/core/state.mjs';
import { createRuleRegistry } from '../../app/core/rules.mjs';

// Independent of the prediction code. This save has no custom tasks,
// completions or backlog, so resolve the compact sidebar's IDs directly.
function activeIds(play) {
  const presented = new Set(play.presentation.tasks.map(row => row.id));
  return new Set(play.tasks.filter(t => presented.has(t.id) && t.status === 'available'
    && !t.hidden && t.obligation !== false).map(t => t.id));
}
const difference = (a, b) => [...a].filter(id => !b.has(id)).sort();

test('both Varrock previews match the actual personal sidebar after each choice', { timeout: 240000 }, async t => {
  const raw = await loadDatasetInputs(selectedDataset, { loadTaskMap: false });
  const definitions = prepareServerDefinitions(JSON.parse(raw.definitionBytes.toString('utf8')), selectedDataset);
  assert.ok(Object.keys(definitions.chunks).length >= 2500, 'Select the full game dataset');
  const world = buildWorld(definitions, { dataset: selectedDataset }), registry = createRuleRegistry();
  const worker = new Worker(new URL('../../app/tasks/worker.mjs', import.meta.url), { workerData: {
    activeTaskPreviews: true, definitionBytes: sharedJSONBytes(definitions), datasetSelection: selectedDataset.workerSelection(),
    datasetDigest: selectedDataset.digest, datasetOptions: { reviewedOverlays: true },
    preparedDatasetStages: preparedDefinitionStages(definitions), extraRules: [],
    world: { chunks: world.chunks, areas: world.areas, surface: world.surface },
  } });
  t.after(() => worker.terminate());
  const messages = on(worker, 'message', { signal: t.signal, close: ['exit'] });
  async function receive(matches) {
    while (true) {
      const { value, done } = await messages.next();
      assert.ok(!done, 'calculator exited before replying');
      const [message] = value;
      if (message.error) throw Error(message.error.message);
      if (matches(message)) return message;
    }
  }
  await receive(m => m.type === 'ready');
  let sequence = 0;
  async function calculate(state, input, chunkId) {
    const id = ++sequence;
    worker.postMessage({ id, memberId: 'one', state, input, ...(chunkId ? { type: 'predict', chunkId }
      : { type: 'evaluate', resultView: 'play-v1', resultTransport: 'json-shared-v1' }) });
    const reply = await receive(m => m.id === id && (m.playJSON || m.result));
    return chunkId ? reply.result.delta : activeIds(JSON.parse(Buffer.from(reply.playJSON).toString('utf8')));
  }
  const state = createGroupState([{ id: 'one', name: 'One', unlocked: ['12853'] },
    { id: 'two', name: 'Two', unlocked: ['13613'] }]);
  state.rules['content.f2p'] = false;
  state.members[0].pendingRoll = ['12852', '12854'];
  const before = await calculate(state, 'before');
  for (const chunkId of state.members[0].pendingRoll) {
    const delta = await calculate(state, 'before', chunkId);
    const unlocked = applyCommand(state, { type: 'unlock-selection', memberId: 'one', chunkId }, { world, registry });
    const after = await calculate(unlocked, 'after-' + chunkId);
    assert.ok(after.size > before.size);
    assert.deepEqual(delta.activeTasksAdded.map(row => row.id).sort(), difference(after, before), chunkId);
    assert.deepEqual(delta.activeTasksRemoved.map(row => row.id).sort(), difference(before, after), chunkId);
  }
});
