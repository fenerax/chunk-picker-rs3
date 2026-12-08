import { createWarmStore, warmStoreAllowed, readWarmFile, releaseWarmStoreLocks, WARM_COLLECTION_LIMITS } from './warm-store.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { serialize, deserialize } from 'node:v8';
import { preparationSourceDigest } from '../preparation-key.mjs';
import { lstatSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PUBLISHER_PROCESS_HEAP_FLAGS, PUBLISHER_WORKER_RESOURCE_LIMITS } from './worker-limits.mjs';

// One immutable entry per scheduler, shared by native lanes. This fixed cap is
// separate from the existing snapshot/result byte ledger. Files contain only
// the definition-derived graph, never a state or dataset game defaults.
export const PREPARED_COLLECTION_LIMIT = 128 * 1024 * 1024;
const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export function preparedCollectionKey(data) {
  try {
    if (typeof data?.datasetDigest !== 'string') return;
    const bytes = data.definitionBytes === undefined ? Buffer.from(JSON.stringify(data.definitions)) : Buffer.from(data.definitionBytes);
    return hash(JSON.stringify([1, data.datasetDigest, preparationSourceDigest(), process.versions.node, process.versions.v8,
      data.datasetOptions ?? {}, data.preparedDatasetStages ?? [], hash(bytes)]));
  } catch { /* An optional preparation miss, including unreadable sources. */ }
}
export function validPreparedCollectionEntry(entry, key) {
  try {
    return preparedCollectionEntryShape(entry, key) && hash(entry.bytes) === entry.sha256;
  } catch { return false; }
}
function preparedCollectionEntryShape(entry, key) {
  try {
    return typeof key === 'string' && entry?.key === key && entry.bytes instanceof Uint8Array
      && entry.bytes.byteLength > 0 && entry.bytes.byteLength <= PREPARED_COLLECTION_LIMIT;
  } catch { return false; }
}
export function encodePreparedCollection(key, value) {
  try {
    if (typeof key !== 'string') return;
    const bytes = serialize(value);
    if (bytes.length > PREPARED_COLLECTION_LIMIT) return;
    // The process transport copies once across IPC, then shares this backing
    // buffer between its relay and calculator thread instead of cloning it.
    const shared = new Uint8Array(new SharedArrayBuffer(bytes.length));
    shared.set(bytes);
    return { key, bytes: shared, sha256: hash(bytes) };
  } catch { /* Rebuild later. No native compressors in a terminable worker. */ }
}
export function decodePreparedCollection(entry, key) {
  try {
    if (!validPreparedCollectionEntry(entry, key)) return;
    const value = deserialize(entry.bytes);
    if (!Array.isArray(value?.channels) || !(value.catalogue instanceof Map) || !(value.completionGroups instanceof Map)) return;
    if (value.channels.some(row => !row || typeof row.kind !== 'string' || typeof row.name !== 'string')) return;
    for (const [id, row] of value.catalogue) if (typeof id !== 'string' || row?.id !== id || !Array.isArray(row.aliases)) return;
    for (const [name, ids] of value.completionGroups) if (typeof name !== 'string' || !Array.isArray(ids) || ids.some(id => !value.catalogue.has(id))) return;
    return value;
  } catch { /* Mismatched, truncated and corrupt entries are ordinary misses. */ }
}
export function readPreparedCollectionFile(reference, key) {
  if (!warmStoreAllowed()) return;
  try {
    if (typeof key !== 'string' || reference?.key !== key || typeof reference.file !== 'string'
      || !Number.isSafeInteger(reference.bytes) || reference.bytes <= 0 || reference.bytes > PREPARED_COLLECTION_LIMIT) return;
    if (reference.warm) {
      const bytes = readWarmFile(reference.file, key, PREPARED_COLLECTION_LIMIT);
      return bytes?.length === reference.bytes ? { key, sha256: reference.sha256, bytes } : undefined;
    }
    const info = lstatSync(reference.file);
    if (!info.isFile() || info.size !== reference.bytes) return;
    return { key, sha256: reference.sha256, bytes: readFileSync(reference.file) };
  } catch { /* Missing, unreadable and corrupt files fall back to compilation. */ }
}
// A startup refusal (the effective V8 heap exceeds the publisher policy) and a
// publication whose allocations reached the ceiling are reported separately.
export const publisherHeapPolicyError = heapSizeLimit => Object.assign(new Error('Collection publisher refused to start: its effective V8 heap limit exceeds the publisher policy.'),
  { code: 'ERR_PUBLISHER_HEAP_POLICY', heapSizeLimit });
const publisherMemoryError = () => Object.assign(new Error('Collection publisher exceeded its memory ceiling.'), { code: 'ERR_WORKER_OUT_OF_MEMORY' });
const publisherHost = fileURLToPath(new URL('./prepared-collection-publisher-host.mjs', import.meta.url));

// Publish one validated entry from a short-lived owned process with an explicit
// heap policy. A thread cannot have one: V8 heap flags are process-wide and the
// server's own --max-old-space-size would override Worker.resourceLimits.
export function runCollectionPublisher({ key, value, reference, directory, persistentDirectory },
  { forkProcess = fork, execArgv = process.execArgv } = {}) {
  return new Promise((resolve, reject) => {
    const ownerId = randomUUID(), lockDirectories = persistentDirectory ? [path.join(persistentDirectory, 'collections')] : [];
    const child = forkProcess(publisherHost, [], {
      execArgv: [...execArgv, ...PUBLISHER_PROCESS_HEAP_FLAGS],
      env: { ...process.env, RS3_WARM_STORE_OWNER_ID: ownerId },
      serialization: 'advanced', stdio: ['pipe', 'ignore', 'inherit', 'ipc'], windowsHide: true,
    });
    let outcome, spawnError;
    child.on('message', message => { outcome ??= message; });
    child.once('error', error => { spawnError ??= error; });
    // A refused or failed publisher can close its input before the body ends.
    child.stdin?.on('error', () => {});
    // 'close' follows the last IPC message; 'exit' can precede it.
    child.once('close', (code, signal) => {
      if (child.pid) for (const lockDirectory of lockDirectories) releaseWarmStoreLocks(lockDirectory, ownerId, 0, child.pid);
      if (outcome?.kind === 'result' && code === 0) resolve(outcome.result);
      else if (outcome?.kind === 'refused') reject(publisherHeapPolicyError(outcome.heapSizeLimit));
      // V8 aborts on a heap-limit failure: SIGABRT on POSIX, exit code 134 on Windows.
      else if (!outcome && (signal === 'SIGABRT' || code === 134)) reject(publisherMemoryError());
      else reject(spawnError ?? Object.assign(new Error('Collection publisher failed.'), { code: outcome?.code }));
    });
    try {
      child.send({ kind: 'publish', key, sha256: value.sha256, bytes: value.bytes.byteLength, reference, directory, persistentDirectory }, () => {});
      // Stream directly from the immutable shared backing memory: no copy.
      child.stdin.end(Buffer.from(value.bytes.buffer, value.bytes.byteOffset, value.bytes.byteLength));
    } catch { /* The close handler reports spawn and channel failures. */ }
  });
}

export function createWorkerPreparation(data, { mode = process.env.RS3_WORKER_PREPARATION_MODE ?? 'file',
  directory = process.env.RS3_WORKER_PREPARATION_DIR ?? tmpdir(), persistentDirectory, publisher } = {}) {
  const fileAllowed = mode !== 'file' || warmStoreAllowed();
  const key = preparedCollectionKey(data);
  const persistent = fileAllowed && mode === 'file' && typeof persistentDirectory === 'string' ? createWarmStore(path.join(persistentDirectory, 'collections'), WARM_COLLECTION_LIMITS) : undefined;
  let entry, reference = key ? persistent?.reference(key) : undefined, cacheDirectory, pending, closed = false;
  let disabled = !fileAllowed || !key || !['file', 'memory'].includes(mode);
  return {
    persistent: !!persistent,
    input() {
      if (disabled || closed || mode === 'file' && !warmStoreAllowed()) return data;
      // The calculator validates the complete file before decoding it. Never
      // read/hash a collection body on the HTTP server's launch path.
      return mode === 'memory' ? { ...data, preparedCollection: entry, collectPreparedCollection: !entry }
        : { ...data, preparedCollectionFile: reference, collectPreparedCollection: !reference };
    },
    accept(message) {
      const value = message.preparedCollection;
      delete message.preparedCollection;
      if (disabled || closed || mode === 'file' && !warmStoreAllowed() || !preparedCollectionEntryShape(value, key)) return;
      if (mode === 'memory') { if (validPreparedCollectionEntry(value, key)) entry = value; return; }
      if (pending || reference && !persistent) return;
      pending = (async () => {
        // Encoded entries use shared backing memory: no large clone, checksum
        // or synchronous publication on the server. Only one write is pending.
        const result = await runCollectionPublisher({ key, value, reference, directory, persistentDirectory: persistent ? persistentDirectory : undefined }, publisher);
        if (result?.cacheDirectory) cacheDirectory = result.cacheDirectory;
        if (!closed && result?.reference) reference = result.reference;
      })().catch(error => {
        disabled = true;
        if (error.code === 'ERR_PUBLISHER_HEAP_POLICY') {
          console.warn(`[tasks] Collection publisher refused to start: effective V8 heap limit ${Math.round(error.heapSizeLimit / 1048576)} MiB exceeds its ${PUBLISHER_WORKER_RESOURCE_LIMITS.maxOldGenerationSizeMb} MiB policy; optional preparation disabled. Calculators will rebuild.`);
        } else if (error.code === 'ERR_WORKER_OUT_OF_MEMORY') console.warn('[tasks] Collection publisher exceeded its memory ceiling; optional preparation disabled. Calculators will rebuild.');
      }).finally(() => { pending = undefined; });
    },
    settled() { return pending ?? Promise.resolve(); },
    async clear() {
      closed = true; entry = undefined; reference = undefined;
      await pending;
      persistent?.close();
      if (cacheDirectory && warmStoreAllowed()) { try { await rm(cacheDirectory, { recursive: true, force: true }); } catch {} }
    },
  };
}
