import path from 'node:path';
import { serialize, deserialize } from 'node:v8';
import { preparationSourceDigest } from '../preparation-key.mjs';
import { createWarmStore, warmStoreAllowed, warmHash, WARM_RESULT_LIMITS } from './warm-store.mjs';
import { createHash } from 'node:crypto';
import { hasResidentIdentities } from '../core/resident-copy.mjs';
import { identityJSONParts } from './identity-dictionary.mjs';
import { PLAY_V2_FIELDS } from '../play-v2-fields.mjs';

// Compact play-v2 twins persist with their catalogue digest tag; HTTP serves
// them only under a matching catalogue, so a stale stored twin is play-v1.
const compactBuffers = Object.values(PLAY_V2_FIELDS);
const buffers = ['resultJSON', 'playJSON', 'duoJSON', 'duoSidebarJSON', ...compactBuffers];
const reuseBuffers = ['playJSON', 'duoJSON', 'duoSidebarJSON', ...compactBuffers];
function convert(value, names, restore, converted = new Map()) {
  const output = { ...value };
  const convertBuffer = source => {
    if (!converted.has(source)) {
      if (restore) {
        if (!(source instanceof Uint8Array)) throw new TypeError('Invalid warm bytes.');
        const shared = new SharedArrayBuffer(source.byteLength);
        Buffer.from(shared).set(source); converted.set(source, shared);
      } else converted.set(source, Buffer.from(source));
    }
    return converted.get(source);
  };
  // One shared buffer (duo and sidebar projections or prefixes) is stored and restored once.
  for (const name of names) if (output[name] !== undefined) output[name] = convertBuffer(output[name]);
  if (output.gzipJSONPrefixes !== undefined) {
    if (!output.gzipJSONPrefixes || typeof output.gzipJSONPrefixes !== 'object' || Array.isArray(output.gzipJSONPrefixes)) {
      throw new TypeError('Invalid warm gzip prefixes.');
    }
    const prefixes = {};
    for (const [key, source] of Object.entries(output.gzipJSONPrefixes)) {
      if (source !== undefined) prefixes[key] = convertBuffer(source);
    }
    output.gzipJSONPrefixes = prefixes;
  }
  return output;
}
function packet(value, restore) {
  const converted = new Map();
  const output = convert(value, buffers, restore, converted);
  for (const name of ['unlockReuse', 'partnerUnlockReuse']) if (output[name]) output[name] = convert(output[name], reuseBuffers, restore, converted);
  return output;
}
export function warmResultNamespace(data, environment) {
  try {
    // Include every semantic worker input, including custom world/extra rules.
    // Operational flags and directory locations do not affect calculator output.
    const { warmStoreDirectory, warmStoreOwnerId, omitReadyCatalogue, collectPreparedCollection, preparedCollection, preparedCollectionFile, publishTaskCatalogue, playV2, ...semantic } = data;
    if (semantic.definitionBytes !== undefined) semantic.definitionBytes = Buffer.from(semantic.definitionBytes);
    return warmHash(serialize([1, environment ?? { source: preparationSourceDigest(), node: process.versions.node, v8: process.versions.v8 }, semantic]));
  } catch { /* Unserializable injected inputs disable optional persistence. */ }
}
export function warmResultKey(namespace, request) {
  try {
    if (!/^[a-f0-9]{64}$/.test(namespace) || !['evaluate', 'predict', 'roll-pool'].includes(request.type)
      || !Number.isSafeInteger(request.state?.revision) || request.state.revision < 0) return;
    // Full hydrated calculation bytes plus revision: inputKey alone is never
    // trusted as proof of save identity, even for direct calculator clients.
    if (!hasResidentIdentities(request.state)) return warmHash(JSON.stringify([1, namespace, request]));
    const hash = createHash('sha256');
    for (const part of identityJSONParts([1, namespace, request])) hash.update(part);
    return hash.digest('hex');
  } catch { /* Optional miss. */ }
}
export function createWarmResults(data, options = {}) {
  if (!warmStoreAllowed() || typeof data.warmStoreDirectory !== 'string') return;
  const namespace = Object.hasOwn(options, 'namespace') ? options.namespace : warmResultNamespace(data);
  const store = createWarmStore(path.join(data.warmStoreDirectory, 'results'), WARM_RESULT_LIMITS);
  if (!namespace || !store) return;
  return {
    key: request => warmResultKey(namespace, request),
    get(key) {
      if (!warmStoreAllowed() || !key) return;
      try {
        const bytes = store.get(key);
        if (!bytes) return;
        const value = deserialize(bytes);
        if (!value || typeof value !== 'object' || !value.result && !value.playJSON || value.error || value.cancelled || value.result?.cancelled) return;
        return packet(value, true);
      } catch { /* Invalid serialization is a miss. */ }
    },
    put(key, value) {
      if (!warmStoreAllowed() || !key || value.error || value.cancelled || value.result?.cancelled) return;
      try { store.put(key, serialize(packet(value, false))); } catch { /* Recompute after a write miss. */ }
    },
  };
}
