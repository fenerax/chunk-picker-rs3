// Owned collection publisher process. Its parent appends the publisher heap
// flags after any inherited ones (V8 uses the last), so a server started with
// a larger --max-old-space-size cannot widen this process. The check below
// still refuses any effective limit above the policy before the body is read.
// The request arrives over IPC; the body streams over stdin from the parent's
// shared backing memory without a synchronous copy on the server thread.
import { getHeapStatistics } from 'node:v8';
import { PUBLISHER_WORKER_RESOURCE_LIMITS, withinWorkerHeapLimit } from './worker-limits.mjs';
import { PREPARED_COLLECTION_LIMIT } from './prepared-collection.mjs';
import { publishPreparedCollection } from './prepared-collection-publisher.mjs';

if (typeof process.send !== 'function') throw new Error('The collection publisher requires an IPC parent.');
const send = message => new Promise(resolve => { process.send(message, () => resolve()); });
const digest = /^[a-f0-9]{64}$/;

function readBody(length) {
  return new Promise((resolve, reject) => {
    const bytes = Buffer.alloc(length);
    let offset = 0;
    process.stdin.on('data', chunk => {
      if (offset + chunk.length > length) { process.stdin.destroy(); reject(new Error('Oversized collection body.')); return; }
      chunk.copy(bytes, offset); offset += chunk.length;
    });
    process.stdin.once('end', () => offset === length ? resolve(bytes) : reject(new Error('Truncated collection body.')));
    process.stdin.once('error', reject);
  });
}

if (!withinWorkerHeapLimit(PUBLISHER_WORKER_RESOURCE_LIMITS)) {
  // A configuration refusal, distinct from an allocation reaching the ceiling.
  await send({ kind: 'refused', heapSizeLimit: getHeapStatistics().heap_size_limit });
  process.exitCode = 1;
  process.disconnect();
} else {
  process.once('message', async request => {
    try {
      const { key, bytes: length } = request ?? {};
      if (request?.kind !== 'publish' || !digest.test(key) || !Number.isSafeInteger(length) || length <= 0 || length > PREPARED_COLLECTION_LIMIT) {
        throw new Error('Invalid collection publication request.');
      }
      const bytes = await readBody(length);
      const result = await publishPreparedCollection({ key, value: { key, sha256: request.sha256, bytes },
        reference: request.reference, directory: request.directory, persistentDirectory: request.persistentDirectory });
      await send({ kind: 'result', result });
    } catch (error) {
      process.exitCode = 1;
      await send({ kind: 'error', code: typeof error?.code === 'string' ? error.code : undefined });
    } finally { process.disconnect(); }
  });
}
