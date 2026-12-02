// Calculator worker with an in-process ledger probe and deterministic check-phase barrier.
import { workerData } from 'node:worker_threads';
const realSetImmediate = globalThis.setImmediate;
let holding = false;
const held = [];
globalThis.setImmediate = (callback, ...args) => {
  if (holding) {
    held.push(() => callback(...args));
    return { unref() {} };
  }
  return realSetImmediate(callback, ...args);
};
const probe = globalThis[Symbol.for('rs3.acceptance.probe')] = {};
workerData.probePort.on('message', message => {
  if (message === 'hold') { holding = true; workerData.probePort.postMessage({ held: held.length }); return; }
  if (message === 'held-count') { workerData.probePort.postMessage({ held: held.length }); return; }
  if (message === 'release') {
    holding = false;
    while (held.length) held.shift()();
    workerData.probePort.postMessage({ held: 0 });
    return;
  }
  try { workerData.probePort.postMessage({ ledgers: probe.ownerLedgers() }); }
  catch (error) { workerData.probePort.postMessage({ error: error.message }); }
});
await import('../../app/tasks/worker.mjs');
