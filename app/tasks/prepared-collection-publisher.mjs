// Publication runs in a separate, short-lived owned process (see
// prepared-collection-publisher-host.mjs), so HTTP, saves and calculator
// cancellation never wait for collection checksums or disk writes. This module
// performs no work on import.
import { mkdir, mkdtemp, writeFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { createWarmStore, warmStoreAllowed, WARM_COLLECTION_LIMITS } from './warm-store.mjs';
import { validPreparedCollectionEntry, readPreparedCollectionFile } from './prepared-collection.mjs';

// Returns the published reference message, or undefined when the entry is
// invalid, the cache is unavailable or an equal entry already exists unchanged.
export async function publishPreparedCollection({ key, value, reference, directory, persistentDirectory }) {
  let cacheDirectory;
  try {
    if (!warmStoreAllowed() || !validPreparedCollectionEntry(value, key)) return;
    if (persistentDirectory) {
      const store = createWarmStore(path.join(persistentDirectory, 'collections'), WARM_COLLECTION_LIMITS);
      try {
        const existing = validPreparedCollectionEntry(readPreparedCollectionFile(reference, key), key);
        return { reference: existing ? reference : store?.put(key, value.bytes) };
      } finally { store?.close(); }
    }
    await mkdir(directory, { recursive: true });
    cacheDirectory = await mkdtemp(path.join(directory, 'rs3-prepared-'));
    const temporary = path.join(cacheDirectory, `${key}.tmp`), file = path.join(cacheDirectory, `${key}.bin`);
    await writeFile(temporary, value.bytes, { flag: 'wx', mode: 0o600 });
    await rename(temporary, file);
    return { cacheDirectory, reference: { file, key, sha256: value.sha256, bytes: value.bytes.byteLength } };
  } catch (error) {
    if (cacheDirectory && warmStoreAllowed()) await rm(cacheDirectory, { recursive: true, force: true });
    throw error;
  }
}
