import assert from 'node:assert/strict';
import { runImportJob } from '../../app/import-jobs.mjs';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createWorkerPreparation, preparedCollectionKey, encodePreparedCollection } from '../../app/tasks/prepared-collection.mjs';

await assert.rejects(runImportJob({ kind: 'parse', chunks: [Buffer.from('{}')], headers: { 'content-type': 'application/json' } }),
  error => error.status === 422 && error.message.includes('available memory'));

// Optional publication runs in its own process with explicit heap flags
// appended after the inherited one, so the oversized flag cannot widen it and
// publication still completes within the publisher policy.
const directory = await mkdtemp(path.join(tmpdir(), 'publisher-heap-override-'));
const data = { datasetDigest: 'synthetic', definitions: {} };
const preparation = createWorkerPreparation(data, { directory });
const warnings = [], warn = console.warn;
console.warn = message => { warnings.push(String(message)); };
try {
  preparation.accept({ preparedCollection: encodePreparedCollection(preparedCollectionKey(data), {}) });
  await preparation.settled();
  assert.equal(preparation.input().collectPreparedCollection, false);
  assert.equal((await readdir(directory)).filter(name => name.startsWith('rs3-prepared-')).length, 1);
  assert.deepEqual(warnings, []);
} finally { console.warn = warn; await preparation.clear(); await rm(directory, { recursive: true, force: true }); }
