// Maximum-sized synthetic collection publication; no save or server access.
// Run separately under the shared heavy lock, as an unprivileged Linux user.
import path from 'node:path';
import { mkdir } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { PREPARED_COLLECTION_LIMIT, runCollectionPublisher } from '../../app/tasks/prepared-collection.mjs';

if (process.platform !== 'linux' || process.getuid() === 0) throw new Error('Run this probe as an unprivileged Linux user under the shared heavy lock.');
for (const key of Object.keys(process.env)) if (key.startsWith('RS3_') && !key.startsWith('RS3_HEAVY_LOCK_')) delete process.env[key];
const directory = path.resolve(process.argv[2] ?? '.local/publisher-memory-synthetic');
await mkdir(directory, { recursive: false });
const bytes = new Uint8Array(new SharedArrayBuffer(PREPARED_COLLECTION_LIMIT)); bytes.fill(42);
const key = createHash('sha256').update('synthetic collection').digest('hex');
const value = { key, bytes, sha256: createHash('sha256').update(bytes).digest('hex') };
const marks = [];
// The owned publisher process applies its own heap flags after inherited ones,
// so this probe can also run under a larger parent --max-old-space-size.
for (const persistent of [false, true]) {
  const result = await runCollectionPublisher({ key, value, directory, persistentDirectory: persistent ? directory : undefined },
    { execArgv: [...process.execArgv, '--import', new URL('./publisher-memory-probe.mjs', import.meta.url).href] });
  if (!result?.reference || !result.memorySample) throw new Error('Synthetic publication did not complete.');
  marks.push({ stage: persistent ? 'persistent' : 'temporary', ...result.memorySample });
}
console.log(JSON.stringify({ node: process.version, entryMiB: bytes.length / 1048576, marks }, null, 2));
