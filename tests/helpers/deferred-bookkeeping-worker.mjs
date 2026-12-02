// Calculator worker with an in-process ledger probe on a private port.
import { workerData } from 'node:worker_threads';
const probe = globalThis[Symbol.for('rs3.acceptance.probe')] = {};
workerData.probePort.on('message', () => {
  try { workerData.probePort.postMessage({ ledgers: probe.ownerLedgers() }); }
  catch (error) { workerData.probePort.postMessage({ error: error.message }); }
});
await import('../../app/tasks/worker.mjs');
